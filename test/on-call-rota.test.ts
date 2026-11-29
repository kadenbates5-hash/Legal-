import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { OnCallError, OnCallRota } from "../src/core/on-call.js";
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
