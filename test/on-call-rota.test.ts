import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { MAX_ON_CALL_REPEAT_WEEKS, OnCallError, OnCallRota } from "../src/core/on-call.js";
import { addLocalDays } from "../src/core/calendar-date.js";
import { OnCallService, textablePhone, type OnCallPerson } from "../src/review-ui/on-call-service.js";
import { UrgentCallAlerter } from "../src/integrations/urgent-call-alerts.js";
import type { EmailMessage, EmailResult, EmailSender } from "../src/integrations/email-sender.js";
import type { SmsMessage, SmsResult, SmsSender } from "../src/integrations/sms-sender.js";
import { CallFollowUpStore, type CallFollowUpInput } from "../src/core/call-follow-ups.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * Pages went to fixed lists, so the same people were woken by every 2am
 * arrest call whoever was covering. The rota pages whoever is on call.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const NOW = new Date("2026-11-29T23:00:00Z");
const at = (iso: string) => new Date(iso);

class FakeEmail implements EmailSender {
  readonly name = "fake";
  readonly fromAddress = "docket@firm.example";
  readonly canSend = true;
  sent: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<EmailResult> {
    this.sent.push(message);
    return { messageId: `m${this.sent.length}` };
  }
}
class FakeSms implements SmsSender {
  readonly name = "fake";
  readonly canSend = true;
  sent: SmsMessage[] = [];
  async send(message: SmsMessage): Promise<SmsResult> {
    this.sent.push(message);
    return { messageId: undefined };
  }
}

const PEOPLE: Record<string, OnCallPerson> = {
  a1: { actorId: "a1", displayName: "Ada Brooks", role: "attorney", disabled: false, email: "ada@firm.example", phone: "+1 (555) 123-4567" },
  a2: { actorId: "a2", displayName: "Ben Okafor", role: "attorney", disabled: false, email: "ben@firm.example" },
  p1: { actorId: "p1", displayName: "Pat Lee", role: "paralegal", disabled: false, phone: "555-0101" },
  gone: { actorId: "gone", displayName: "Gil Former", role: "attorney", disabled: true, email: "gil@firm.example" },
  c1: { actorId: "c1", displayName: "Cara Client", role: "client", disabled: false, email: "cara@example.com" },
  nobody: { actorId: "nobody", displayName: "Nia Noreach", role: "receptionist", disabled: false },
};

function service(opts: { channels?: { email: boolean; sms: boolean }; now?: () => Date } = {}) {
  const rota = new OnCallRota();
  const auditLog = new AuditLog();
  const svc = new OnCallService({
    rota,
    auditLog,
    person: (id) => PEOPLE[id],
    channels: opts.channels ?? { email: true, sms: true },
    now: opts.now ?? (() => NOW),
  });
  return { rota, auditLog, svc };
}

describe("the rota", () => {
  it("refuses a shift that ends before it starts, runs past two weeks, or has already ended", () => {
    const rota = new OnCallRota();
    const add = (s: string, e: string) => rota.add({ actorId: "a1", startsAt: at(s), endsAt: at(e), createdBy: "a1" }, NOW);
    expect(() => add("2026-11-30T08:00:00Z", "2026-11-29T23:30:00Z")).toThrow("end after it starts");
    expect(() => add("2026-11-29T22:00:00Z", "2026-12-20T08:00:00Z")).toThrow("at most 14 days");
    expect(() => add("2026-11-28T22:00:00Z", "2026-11-29T08:00:00Z")).toThrow("already ended");
    expect(() => rota.add({ actorId: "a1", startsAt: NOW, endsAt: at("2026-11-30T08:00:00Z"), note: "x".repeat(2001), createdBy: "a1" }, NOW)).toThrow(
      /at most 2,000 characters/,
    );
    // Starting in the past is fine: covering from now.
    expect(add("2026-11-29T22:00:00Z", "2026-11-30T08:00:00Z").actorId).toBe("a1");
  });

  it("finds everyone whose shift covers a moment, overlaps included, and keeps an ended shift as a record", () => {
    const rota = new OnCallRota();
    const night = rota.add({ actorId: "a1", startsAt: at("2026-11-29T22:00:00Z"), endsAt: at("2026-11-30T08:00:00Z"), createdBy: "a1" }, NOW);
    rota.add({ actorId: "a2", startsAt: at("2026-11-30T02:00:00Z"), endsAt: at("2026-11-30T06:00:00Z"), createdBy: "a1" }, NOW);
    expect(rota.onCallAt(at("2026-11-29T23:30:00Z")).map((s) => s.actorId)).toEqual(["a1"]);
    expect(rota.onCallAt(at("2026-11-30T03:00:00Z")).map((s) => s.actorId)).toEqual(["a1", "a2"]);
    // The end is exclusive: at 8am sharp the night shift is over.
    expect(rota.onCallAt(at("2026-11-30T08:00:00Z"))).toEqual([]);

    const err = (() => {
      try {
        rota.remove(night.id, at("2026-11-30T09:00:00Z"));
      } catch (e) {
        return e as OnCallError;
      }
    })();
    expect(err?.kind).toBe("conflict");
    expect(OnCallRota.fromSnapshot(rota.toSnapshot()).onCallAt(at("2026-11-30T03:00:00Z"))).toHaveLength(2);
  });
});

describe("the service", () => {
  it("lets anyone on staff read the rota, and only an attorney change it", () => {
    const { svc } = service();
    expect(svc.list(paralegal).shifts).toEqual([]);
    expect(() => svc.list({ id: "c1", role: "client" })).toThrow(AccessDeniedError);
    expect(() => svc.list({ id: "calendar-integration", role: "system" })).toThrow(AccessDeniedError);
    expect(() => svc.add(paralegal, { actorId: "p1", startsAt: "2026-11-29T22:00:00Z", endsAt: "2026-11-30T08:00:00Z" })).toThrow(AccessDeniedError);
  });

  it("puts only an enabled staff account on call, at times with their zone, and audits it", () => {
    const { svc, auditLog } = service();
    const shift = (actorId: string, startsAt = "2026-11-29T18:00:00-05:00", endsAt = "2026-11-30T08:00:00-05:00") =>
      svc.add(attorney, { actorId, startsAt, endsAt });
    expect(() => shift("someone")).toThrow("no staff account 'someone'");
    expect(() => shift("c1")).toThrow("a client account can't be on call");
    expect(() => shift("gone")).toThrow("Gil Former's account is disabled");
    expect(() => shift("a1", "2026-11-29T18:00", "2026-11-30T08:00:00-05:00")).toThrow("startsAt must be a date and time with its zone");

    const added = shift("a1");
    expect(added).toMatchObject({ name: "Ada Brooks", current: true, startsAt: "2026-11-29T23:00:00.000Z", pageable: { email: true, sms: true } });
    svc.remove(attorney, added.id);
    const actions = auditLog.read("attorney").map((e) => e.action);
    expect(actions).toEqual(["on_call_shift_added", "on_call_shift_removed"]);
  });

  it("says plainly when someone on the rota can't be paged, and why", () => {
    const { svc } = service({ channels: { email: true, sms: false } });
    const add = (actorId: string) => svc.add(attorney, { actorId, startsAt: "2026-11-30T00:00:00Z", endsAt: "2026-11-30T08:00:00Z" });
    expect(add("nobody").unreachableBecause).toBe("there's no email or phone on this account; add one in Accounts");
    expect(add("p1").unreachableBecause).toMatch(/isn't in international form, like \+15551234567; there's no email on this account/);
    expect(add("a2")).toMatchObject({ pageable: { email: true, sms: false } });
    expect(add("a2").unreachableBecause).toBeUndefined();
  });

  it("gives the pager each on-call address once, with phones in the form a text goes to, and skips a disabled account", () => {
    const { svc, rota } = service();
    svc.add(attorney, { actorId: "a1", startsAt: "2026-11-29T22:00:00Z", endsAt: "2026-11-30T08:00:00Z" });
    svc.add(attorney, { actorId: "a1", startsAt: "2026-11-30T00:00:00Z", endsAt: "2026-11-30T04:00:00Z" });
    svc.add(attorney, { actorId: "p1", startsAt: "2026-11-30T00:00:00Z", endsAt: "2026-11-30T04:00:00Z" });
    rota.add({ actorId: "gone", startsAt: at("2026-11-30T00:00:00Z"), endsAt: at("2026-11-30T04:00:00Z"), createdBy: "a1" }, NOW);
    expect(svc.recipientsAt(at("2026-11-30T01:00:00Z"))).toEqual({ emails: ["ada@firm.example"], phones: ["+15551234567"] });
    expect(textablePhone("555-0101")).toBeUndefined();
    expect(textablePhone("+44 20 7946 0958")).toBe("+442079460958");
  });
});

const URGENT: CallFollowUpInput = {
  callId: "CA1",
  callerNumber: "+15551230000",
  reason: "emergency",
  summary: "Emergency escalation",
  triggers: ["in_custody"],
  answers: [],
  transfer: "not_configured",
};

describe("paging whoever is on call", () => {
  function pager(opts: { emailTo?: string[]; escalation?: { afterMinutes: number; emailTo?: string[] }; onCall?: (at: Date) => { emails: string[]; phones: string[] }; clock?: () => Date } = {}) {
    const clock = opts.clock ?? (() => at("2026-11-30T03:00:00Z"));
    const store = new CallFollowUpStore({ now: clock });
    const auditLog = new AuditLog();
    const email = new FakeEmail();
    const sms = new FakeSms();
    const alerter = new UrgentCallAlerter({
      store,
      auditLog,
      email,
      emailTo: opts.emailTo ?? [],
      sms,
      smsTo: [],
      ...(opts.escalation ? { escalation: opts.escalation } : {}),
      ...(opts.onCall ? { onCall: opts.onCall } : {}),
      now: clock,
    });
    return { store, auditLog, email, sms, alerter };
  }

  it("pages the people on call when the call came in, as well as the fixed list, each address once", async () => {
    const seen: string[] = [];
    const { store, email, sms, alerter } = pager({
      emailTo: ["desk@firm.example", "ada@firm.example"],
      onCall: (when) => {
        seen.push(when.toISOString());
        return { emails: ["ada@firm.example"], phones: ["+15551234567"] };
      },
    });
    const call = store.record(URGENT);
    await alerter.alert(call);
    expect(seen).toEqual([call.receivedAt]);
    expect(email.sent.map((m) => m.to).sort()).toEqual(["ada@firm.example", "desk@firm.example"]);
    expect(sms.sent.map((m) => m.to)).toEqual(["+15551234567"]);
  });

  it("works with a rota alone, and records a night nobody was on call", async () => {
    let onCall = { emails: [] as string[], phones: [] as string[] };
    const { store, auditLog, email, alerter } = pager({ onCall: () => onCall });
    expect(alerter.configured).toBe(true);
    expect(alerter.summary).toMatchObject({ email: 0, sms: 0, onCall: { email: 0, sms: 0 } });

    await alerter.alert(store.record(URGENT));
    expect(email.sent).toEqual([]);
    expect(auditLog.read("attorney").map((e) => e.action)).toContain("call_follow_up_not_paged");

    onCall = { emails: ["ben@firm.example"], phones: [] };
    expect(alerter.summary.onCall).toEqual({ email: 1, sms: 0 });
    await alerter.alert(store.record({ ...URGENT, callId: "CA2" }));
    expect(email.sent.map((m) => m.to)).toEqual(["ben@firm.example"]);
  });

  it("escalates to whoever is on call by then, unless the escalation has its own list", async () => {
    let clockAt = at("2026-11-30T07:50:00Z");
    const clock = () => clockAt;
    const rota = (when: Date) => ({ emails: [when.getUTCHours() >= 8 ? "day@firm.example" : "night@firm.example"], phones: [] });

    const same = pager({ escalation: { afterMinutes: 15 }, onCall: rota, clock });
    await same.alerter.alert(same.store.record(URGENT));
    clockAt = at("2026-11-30T08:10:00Z");
    await same.alerter.sweep();
    expect(same.email.sent.map((m) => m.to)).toEqual(["night@firm.example", "day@firm.example"]);

    clockAt = at("2026-11-30T07:50:00Z");
    const own = pager({ escalation: { afterMinutes: 15, emailTo: ["partner@firm.example"] }, onCall: rota, clock });
    await own.alerter.alert(own.store.record(URGENT));
    clockAt = at("2026-11-30T08:10:00Z");
    await own.alerter.sweep();
    expect(own.email.sent.map((m) => m.to)).toEqual(["night@firm.example", "partner@firm.example"]);
  });

  it("still pages the fixed list if the rota can't be read", async () => {
    const { store, email, alerter } = pager({
      emailTo: ["desk@firm.example"],
      onCall: () => {
        throw new Error("rota unavailable");
      },
    });
    await alerter.alert(store.record(URGENT));
    expect(email.sent.map((m) => m.to)).toEqual(["desk@firm.example"]);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("lists for staff, adds and removes for an attorney, and answers a mistake with its status", async () => {
    const { svc } = service({ now: () => new Date() });
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { onCall: svc });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (username: string) =>
      (
        await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!;
    const ada = await cookie("ada");
    const pat = await cookie("pat");
    const call = (c: string, method: string, path: string, body?: object) =>
      fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: c }, ...(body ? { body: JSON.stringify(body) } : {}) });

    const soon = new Date(Date.now() + 60 * 60_000).toISOString();
    const later = new Date(Date.now() + 10 * 60 * 60_000).toISOString();
    expect((await call(pat, "POST", "/api/on-call", { actorId: "a1", startsAt: soon, endsAt: later })).status).toBe(403);
    expect((await call(ada, "POST", "/api/on-call", { actorId: "a1", startsAt: later, endsAt: soon })).status).toBe(400);
    const added = await call(ada, "POST", "/api/on-call", { actorId: "a1", startsAt: soon, endsAt: later, note: "weekend" });
    expect(added.status).toBe(200);
    const shift = await added.json();
    const listed = await (await call(pat, "GET", "/api/on-call")).json();
    expect(listed.shifts.map((s: { id: string }) => s.id)).toEqual([shift.id]);
    expect((await call(pat, "DELETE", `/api/on-call/${shift.id}`)).status).toBe(403);
    expect((await call(ada, "DELETE", "/api/on-call/oncall_missing")).status).toBe(404);
    expect((await call(ada, "DELETE", `/api/on-call/${shift.id}`)).status).toBe(200);
  });
});

/**
 * Firms share nights and weekends on a pattern, and adding the same shift
 * by hand every week is how a week gets missed. A shift can repeat weekly,
 * at the firm's wall-clock time.
 */
describe("weekly repeats", () => {
  const NY = "America/New_York";

  it("keeps the wall clock across a daylight-saving change, both ways and in the southern hemisphere", () => {
    // Clocks go forward 8 March 2026 and back 1 November 2026 in New York.
    expect(addLocalDays(at("2026-03-06T23:00:00Z"), 7, NY).toISOString()).toBe("2026-03-13T22:00:00.000Z"); // 6pm EST → 6pm EDT
    expect(addLocalDays(at("2026-10-30T22:00:00Z"), 7, NY).toISOString()).toBe("2026-11-06T23:00:00.000Z"); // 6pm EDT → 6pm EST
    // A time the change skips comes out an hour later; one it repeats, as the first.
    expect(addLocalDays(at("2026-03-01T07:30:00Z"), 7, NY).toISOString()).toBe("2026-03-08T07:30:00.000Z"); // 2:30 → 3:30 EDT
    expect(addLocalDays(at("2026-10-25T05:30:00Z"), 7, NY).toISOString()).toBe("2026-11-01T05:30:00.000Z"); // 1:30 EDT
    // Sydney goes forward 4 October 2026.
    expect(addLocalDays(at("2026-10-02T08:00:00Z"), 7, "Australia/Sydney").toISOString()).toBe("2026-10-09T07:00:00.000Z");
    // No change in between: exactly a week.
    expect(addLocalDays(at("2026-12-04T23:00:00Z"), 14, NY).toISOString()).toBe("2026-12-18T23:00:00.000Z");
    // Without a zone, this machine's clock.
    const noon = new Date(2026, 5, 5, 12, 15);
    const later = addLocalDays(noon, 7);
    expect([later.getDate(), later.getHours(), later.getMinutes()]).toEqual([12, 12, 15]);
  });

  it("adds every week as a shift of its own, sharing a series, and refuses the whole pattern if any week is wrong", () => {
    const rota = new OnCallRota();
    // Friday 6pm to Monday 8am in New York, four weekends, across the March change.
    const weeks = rota.addWeekly(
      { actorId: "a1", startsAt: at("2026-02-27T23:00:00Z"), endsAt: at("2026-03-02T13:00:00Z"), note: "weekends", createdBy: "a1" },
      { weeks: 4, timeZone: NY },
      at("2026-02-20T12:00:00Z"),
    );
    expect(weeks.map((w) => [w.startsAt, w.endsAt])).toEqual([
      ["2026-02-27T23:00:00.000Z", "2026-03-02T13:00:00.000Z"],
      ["2026-03-06T23:00:00.000Z", "2026-03-09T12:00:00.000Z"], // Monday 8am is now EDT
      ["2026-03-13T22:00:00.000Z", "2026-03-16T12:00:00.000Z"],
      ["2026-03-20T22:00:00.000Z", "2026-03-23T12:00:00.000Z"],
    ]);
    expect(new Set(weeks.map((w) => w.seriesId)).size).toBe(1);
    expect(weeks[0]!.seriesId).toMatch(/^oncall_series_/);
    expect(weeks.every((w) => w.note === "weekends")).toBe(true);
    // The pager reads each week like any other shift.
    expect(rota.onCallAt(at("2026-03-14T03:00:00Z")).map((s) => s.id)).toEqual([weeks[2]!.id]);
    expect(rota.onCallAt(at("2026-03-11T03:00:00Z"))).toEqual([]);

    // Once is an ordinary shift, with no series.
    const once = rota.addWeekly({ actorId: "a2", startsAt: NOW, endsAt: at("2026-11-30T08:00:00Z"), createdBy: "a1" }, { weeks: 1 }, NOW);
    expect(once).toHaveLength(1);
    expect(once[0]!.seriesId).toBeUndefined();

    const before = rota.toSnapshot().length;
    const base = { actorId: "a1", startsAt: at("2026-12-01T00:00:00Z"), endsAt: at("2026-12-01T08:00:00Z"), createdBy: "a1" };
    expect(() => rota.addWeekly(base, { weeks: 0 }, NOW)).toThrow(`1 to ${MAX_ON_CALL_REPEAT_WEEKS} weeks`);
    expect(() => rota.addWeekly(base, { weeks: MAX_ON_CALL_REPEAT_WEEKS + 1 }, NOW)).toThrow(OnCallError);
    expect(() => rota.addWeekly(base, { weeks: 2.5 }, NOW)).toThrow(OnCallError);
    expect(() => rota.addWeekly(base, { weeks: Number.NaN }, NOW)).toThrow(OnCallError);
    // Longer than a week would overlap its own next week.
    expect(() => rota.addWeekly({ ...base, endsAt: at("2026-12-09T00:00:00Z") }, { weeks: 2 }, NOW)).toThrow("at most a week long");
    // A bad note fails on the first week, and nothing is added.
    expect(() => rota.addWeekly({ ...base, note: "x".repeat(2001) }, { weeks: 3 }, NOW)).toThrow(/2,000 characters/);
    expect(rota.toSnapshot()).toHaveLength(before);
    // The series survives a restart.
    expect(OnCallRota.fromSnapshot(rota.toSnapshot()).get(weeks[3]!.id)?.seriesId).toBe(weeks[0]!.seriesId);
  });

  it("removes a week and the later weeks of its pattern, but never an ended one or another pattern's", () => {
    const rota = new OnCallRota();
    const created = at("2026-11-01T12:00:00Z");
    const mine = rota.addWeekly({ actorId: "a1", startsAt: at("2026-11-06T23:00:00Z"), endsAt: at("2026-11-07T13:00:00Z"), createdBy: "a1" }, { weeks: 4, timeZone: NY }, created);
    const theirs = rota.addWeekly({ actorId: "a2", startsAt: at("2026-11-06T23:00:00Z"), endsAt: at("2026-11-07T13:00:00Z"), createdBy: "a1" }, { weeks: 4, timeZone: NY }, created);
    // A week into the pattern: take Ada off from week two.
    const now = at("2026-11-10T12:00:00Z");
    const removed = rota.removeFollowing(mine[1]!.id, now);
    expect(removed.map((s) => s.id)).toEqual([mine[1]!.id, mine[2]!.id, mine[3]!.id]);
    expect(rota.get(mine[0]!.id)).toBeDefined(); // ended: the record of who was on call
    expect(theirs.every((s) => rota.get(s.id))).toBe(true);
    // From an ended week, nothing is removed.
    expect(() => rota.removeFollowing(theirs[0]!.id, now)).toThrow("already ended");
    expect(theirs.every((s) => rota.get(s.id))).toBe(true);
    // A shift on its own is removed on its own.
    const single = rota.add({ actorId: "a1", startsAt: at("2026-11-20T00:00:00Z"), endsAt: at("2026-11-20T08:00:00Z"), createdBy: "a1" }, now);
    expect(rota.removeFollowing(single.id, now).map((s) => s.id)).toEqual([single.id]);
    expect(() => rota.removeFollowing("oncall_missing", now)).toThrow(OnCallError);
  });

  it("through the service: in the firm's zone, one audit entry per week, attorney-only both ways", () => {
    const now = at("2026-02-20T12:00:00Z");
    const rota = new OnCallRota();
    const auditLog = new AuditLog();
    const svc = new OnCallService({ rota, auditLog, person: (id) => PEOPLE[id], channels: { email: true, sms: true }, timeZone: NY, now: () => now });
    const input = { actorId: "a2", startsAt: "2026-02-27T18:00:00-05:00", endsAt: "2026-03-02T08:00:00-05:00", repeatWeeks: 3 };
    expect(() => svc.add(paralegal, input)).toThrow(AccessDeniedError);
    expect(() => svc.add(attorney, { ...input, repeatWeeks: "lots" })).toThrow(OnCallError);
    expect(() => svc.add(attorney, { ...input, repeatWeeks: 27 })).toThrow(OnCallError);
    const added = svc.add(attorney, input);
    expect(added.weeksAdded).toBe(3);
    expect(added.lastEndsAt).toBe("2026-03-16T12:00:00.000Z");
    const listed = svc.list(paralegal);
    expect(listed.timeZone).toBe(NY);
    expect(listed.maxRepeatWeeks).toBe(MAX_ON_CALL_REPEAT_WEEKS);
    expect(listed.shifts.map((s) => s.seriesId)).toEqual([added.seriesId, added.seriesId, added.seriesId]);
    // Whoever is on call in week three is paged.
    expect(svc.recipientsAt(at("2026-03-14T03:00:00Z")).emails).toEqual(["ben@firm.example"]);
    const entries = () => auditLog.read("attorney").filter((e) => e.action.startsWith("on_call_shift"));
    expect(entries().map((e) => e.detail?.match(/week=\d\/\d/)?.[0])).toEqual(["week=1/3", "week=2/3", "week=3/3"]);

    expect(() => svc.removeFollowing(paralegal, added.id)).toThrow(AccessDeniedError);
    expect(svc.removeFollowing(attorney, added.id).removed).toHaveLength(3);
    expect(entries().filter((e) => e.action === "on_call_shift_removed")).toHaveLength(3);
    expect(svc.list(attorney).shifts).toEqual([]);
    // Without a repeat, the answer still says how many were added.
    expect(svc.add(attorney, { ...input, repeatWeeks: undefined }).weeksAdded).toBe(1);
  });

  it("over HTTP: repeatWeeks on add, ?following=true on remove", async () => {
    const { svc } = service({ now: () => new Date() });
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    const server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { onCall: svc });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cookie = async (username: string) =>
        (await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })).headers
          .get("set-cookie")!
          .split(";")[0]!;
      const ada = await cookie("ada");
      const pat = await cookie("pat");
      const call = (c: string, method: string, path: string, body?: object) =>
        fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: c }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const soon = new Date(Date.now() + 60 * 60_000).toISOString();
      const later = new Date(Date.now() + 10 * 60 * 60_000).toISOString();
      expect((await call(ada, "POST", "/api/on-call", { actorId: "a1", startsAt: soon, endsAt: later, repeatWeeks: 99 })).status).toBe(400);
      const added = await (await call(ada, "POST", "/api/on-call", { actorId: "a1", startsAt: soon, endsAt: later, repeatWeeks: 3 })).json();
      expect(added.weeksAdded).toBe(3);
      expect((await (await call(pat, "GET", "/api/on-call")).json()).shifts).toHaveLength(3);
      expect((await call(pat, "DELETE", `/api/on-call/${added.id}?following=true`)).status).toBe(403);
      const removed = await call(ada, "DELETE", `/api/on-call/${added.id}?following=true`);
      expect(removed.status).toBe(200);
      expect((await removed.json()).removed).toHaveLength(3);
      expect((await (await call(pat, "GET", "/api/on-call")).json()).shifts).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/**
 * A pattern per person, set up by hand, is how one week ends up with two
 * people on it and the next with nobody. A rotation shares the weeks out
 * in turn, and a week can be handed to someone else.
 */
describe("rotations", () => {
  const NY = "America/New_York";
  const friday = { startsAt: at("2026-12-04T23:00:00Z"), endsAt: at("2026-12-07T13:00:00Z"), createdBy: "a1" }; // Fri 6pm – Mon 8am, New York

  it("gives the weeks out in turn, round again, as one pattern", () => {
    const rota = new OnCallRota();
    const weeks = rota.addRotation({ ...friday, actorIds: ["a1", "a2", "p1"] }, { weeks: 7, timeZone: NY }, NOW);
    expect(weeks.map((s) => s.actorId)).toEqual(["a1", "a2", "p1", "a1", "a2", "p1", "a1"]);
    expect(new Set(weeks.map((s) => s.seriesId)).size).toBe(1);
    // Still the firm's 6pm each Friday, the pager reads whoever's turn it is.
    expect(rota.onCallAt(at("2026-12-12T03:00:00Z")).map((s) => s.actorId)).toEqual(["a2"]);
    expect(rota.onCallAt(at("2026-12-26T03:00:00Z")).map((s) => s.actorId)).toEqual(["a1"]);
    // addWeekly is a rotation of one.
    expect(new Set(rota.addWeekly({ ...friday, actorId: "a2" }, { weeks: 3 }, NOW).map((s) => s.actorId))).toEqual(new Set(["a2"]));
  });

  it("refuses a rotation where someone would get no turn, is listed twice, or the list is too long — adding nothing", () => {
    const rota = new OnCallRota();
    expect(() => rota.addRotation({ ...friday, actorIds: ["a1", "a2", "p1"] }, { weeks: 2 }, NOW)).toThrow("at least 3 weeks");
    expect(() => rota.addRotation({ ...friday, actorIds: ["a1", "a2", "a1"] }, { weeks: 6 }, NOW)).toThrow("listed twice");
    expect(() => rota.addRotation({ ...friday, actorIds: [] }, { weeks: 2 }, NOW)).toThrow("say who");
    const many = Array.from({ length: 13 }, (_, i) => `x${i}`);
    expect(() => rota.addRotation({ ...friday, actorIds: many }, { weeks: 26 }, NOW)).toThrow("at most 12 people");
    expect(rota.toSnapshot()).toEqual([]);
  });

  it("hands a week over before it starts, keeping its place in the pattern", () => {
    const rota = new OnCallRota();
    const weeks = rota.addRotation({ ...friday, actorIds: ["a1", "a2"] }, { weeks: 4, timeZone: NY }, NOW);
    const swapped = rota.handOver(weeks[1]!.id, "p1", "a1", NOW);
    expect(swapped).toMatchObject({ id: weeks[1]!.id, actorId: "p1", handedOverFrom: "a2", seriesId: weeks[0]!.seriesId, startsAt: weeks[1]!.startsAt });
    expect(rota.onCallAt(at("2026-12-12T03:00:00Z")).map((s) => s.actorId)).toEqual(["p1"]);
    expect(() => rota.handOver(weeks[1]!.id, "p1", "a1", NOW)).toThrow("already their shift");
    expect(() => rota.handOver("oncall_missing", "p1", "a1", NOW)).toThrow(OnCallError);
  });

  it("hands a shift over partway through: the first person's ends now and stays as the record", () => {
    const rota = new OnCallRota();
    const night = rota.add({ actorId: "a1", startsAt: at("2026-11-29T22:00:00Z"), endsAt: at("2026-11-30T08:00:00Z"), note: "weekend cover", createdBy: "a1" }, NOW);
    const midway = at("2026-11-30T02:00:00Z");
    const taken = rota.handOver(night.id, "a2", "a1", midway);
    expect(taken).toMatchObject({ actorId: "a2", startsAt: midway.toISOString(), endsAt: night.endsAt, handedOverFrom: "a1", note: "weekend cover" });
    expect(taken.id).not.toBe(night.id);
    expect(rota.get(night.id)).toMatchObject({ actorId: "a1", endsAt: midway.toISOString() });
    // Who was on call when: Ada before 2am, Ben after.
    expect(rota.onCallAt(at("2026-11-30T01:00:00Z")).map((s) => s.actorId)).toEqual(["a1"]);
    expect(rota.onCallAt(at("2026-11-30T03:00:00Z")).map((s) => s.actorId)).toEqual(["a2"]);
    // An ended shift can't be handed over.
    expect(() => rota.handOver(night.id, "p1", "a1", at("2026-11-30T03:00:00Z"))).toThrow("already ended");
  });

  it("ends a shift under way rather than removing it, and removes one that hasn't started", () => {
    const rota = new OnCallRota();
    const night = rota.add({ actorId: "a1", startsAt: at("2026-11-29T22:00:00Z"), endsAt: at("2026-11-30T08:00:00Z"), createdBy: "a1" }, NOW);
    const later = rota.add({ actorId: "a2", startsAt: at("2026-12-01T22:00:00Z"), endsAt: at("2026-12-02T08:00:00Z"), createdBy: "a1" }, NOW);
    expect(rota.remove(night.id, NOW).endsAt).toBe(NOW.toISOString());
    expect(rota.get(night.id)?.endsAt).toBe(NOW.toISOString());
    expect(rota.onCallAt(NOW)).toEqual([]);
    expect(rota.listFrom(NOW).map((s) => s.id)).toEqual([later.id]);
    rota.remove(later.id, NOW);
    expect(rota.get(later.id)).toBeUndefined();
  });

  it("through the service: turns by actor id, hand-over checked and audited, attorney-only", () => {
    const { svc, auditLog, rota } = service();
    const input = { actorIds: ["a1", "a2"], startsAt: "2026-12-04T18:00:00-05:00", endsAt: "2026-12-07T08:00:00-05:00", repeatWeeks: 4 };
    expect(() => svc.add(paralegal, input)).toThrow(AccessDeniedError);
    expect(() => svc.add(attorney, { ...input, actorIds: ["a1", "c1"] })).toThrow("a client account can't be on call");
    expect(() => svc.add(attorney, { ...input, actorIds: ["a1", "gone"] })).toThrow("disabled");
    expect(() => svc.add(attorney, { ...input, actorIds: "a1,a2" })).toThrow("list of the people");
    expect(rota.toSnapshot()).toEqual([]);
    const added = svc.add(attorney, input);
    expect(added).toMatchObject({ weeksAdded: 4, peopleTakingTurns: 2, actorId: "a1" });
    expect(svc.list(paralegal).shifts.map((s) => s.name)).toEqual(["Ada Brooks", "Ben Okafor", "Ada Brooks", "Ben Okafor"]);
    expect(svc.list(paralegal).maxRotation).toBe(12);
    const added_ = auditLog.read("attorney").filter((e) => e.action === "on_call_shift_added");
    expect(added_.map((e) => e.detail?.match(/person=(\w+)/)?.[1])).toEqual(["a1", "a2", "a1", "a2"]);
    expect(added_[0]!.detail).toContain("turns=a1,a2");

    const second = svc.list(attorney).shifts[1]!;
    expect(() => svc.handOver(paralegal, second.id, { actorId: "p1" })).toThrow(AccessDeniedError);
    expect(() => svc.handOver(attorney, second.id, { actorId: "c1" })).toThrow("client");
    const handed = svc.handOver(attorney, second.id, { actorId: "p1" });
    expect(handed).toMatchObject({ name: "Pat Lee", handedOverFromName: "Ben Okafor" });
    const entry = auditLog.read("attorney").find((e) => e.action === "on_call_shift_handed_over")!;
    expect(entry.detail).toMatch(/from=a2 to=p1 before it started/);
  });

  it("through the service: taking off a shift under way is audited as ended, and says so", () => {
    const { svc, auditLog } = service();
    const night = svc.add(attorney, { actorId: "a1", startsAt: "2026-11-29T22:00:00Z", endsAt: "2026-11-30T08:00:00Z" });
    const result = svc.remove(attorney, night.id);
    expect(result.endedEarly).toBe(true);
    expect(result.endsAt).toBe(NOW.toISOString());
    expect(auditLog.read("attorney").map((e) => e.action)).toContain("on_call_shift_ended_early");
    const soon = svc.add(attorney, { actorId: "a1", startsAt: "2026-11-30T22:00:00Z", endsAt: "2026-12-01T08:00:00Z" });
    expect(svc.remove(attorney, soon.id).endedEarly).toBe(false);
  });

  it("over HTTP: actorIds on add, hand-over by its route", async () => {
    const { svc } = service({ now: () => new Date() });
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    const server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { onCall: svc });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cookie = async (username: string) =>
        (await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })).headers
          .get("set-cookie")!
          .split(";")[0]!;
      const ada = await cookie("ada");
      const pat = await cookie("pat");
      const call = (c: string, method: string, path: string, body?: object) =>
        fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: c }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const soon = new Date(Date.now() + 60 * 60_000).toISOString();
      const later = new Date(Date.now() + 10 * 60 * 60_000).toISOString();
      expect((await call(ada, "POST", "/api/on-call", { actorIds: ["a1", "a2", "p1"], startsAt: soon, endsAt: later, repeatWeeks: 2 })).status).toBe(400);
      const added = await (await call(ada, "POST", "/api/on-call", { actorIds: ["a1", "a2"], startsAt: soon, endsAt: later, repeatWeeks: 2 })).json();
      expect(added.peopleTakingTurns).toBe(2);
      expect((await call(pat, "POST", `/api/on-call/${added.id}/hand-over`, { actorId: "p1" })).status).toBe(403);
      expect((await call(ada, "POST", `/api/on-call/oncall_missing/hand-over`, { actorId: "p1" })).status).toBe(404);
      const handed = await call(ada, "POST", `/api/on-call/${added.id}/hand-over`, { actorId: "p1" });
      expect(handed.status).toBe(200);
      expect((await handed.json()).actorId).toBe("p1");
      const shifts = (await (await call(pat, "GET", "/api/on-call")).json()).shifts;
      expect(shifts.map((s: { actorId: string }) => s.actorId)).toEqual(["p1", "a2"]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("the Schedule panel has the turns list and sends actorIds in turn order", () => {
    const html = readFileSync(new URL("../src/review-ui/public/index.html", import.meta.url), "utf8");
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(html).toContain('id="onCallTurnsField"');
    expect(js).toMatch(/\{ actorIds: \[who, \.\.\.onCallTurnOrder\] \}/);
    expect(js).toMatch(/\/hand-over`, \{ method: "POST"/);
  });
});
