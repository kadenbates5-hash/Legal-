import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { UrgentCallAlerter, renderUrgentCallAlert } from "../src/integrations/urgent-call-alerts.js";
import type { EmailMessage, EmailResult, EmailSender } from "../src/integrations/email-sender.js";
import type { SmsMessage, SmsResult, SmsSender } from "../src/integrations/sms-sender.js";
import { CallFollowUpStore, type CallFollowUp, type CallFollowUpInput } from "../src/core/call-follow-ups.js";
import { VoiceCallSessions } from "../src/receptionist/voice-call-sessions.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { AccessDeniedError } from "../src/core/types.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";
import { CallFollowUpService } from "../src/review-ui/call-follow-up-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * "Calls to return" waits until someone opens Home. For an emergency at
 * two in the morning that isn't good enough, so an urgent call also pages
 * the people the firm names — with just enough to act, and never the
 * caller's account of what happened.
 */
class FakeEmail implements EmailSender {
  readonly name = "fake";
  readonly fromAddress = "docket@firm.example";
  sent: EmailMessage[] = [];
  constructor(
    readonly canSend = true,
    private readonly fail?: string,
  ) {}
  async send(message: EmailMessage): Promise<EmailResult> {
    if (this.fail && message.to === this.fail) throw new Error("mailbox unavailable");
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

const URGENT: CallFollowUpInput = {
  callId: "CA1",
  callerNumber: "+15551230000",
  reason: "emergency",
  summary: "Emergency escalation",
  triggers: ["in_custody"],
  message: "my son's name is Danny and he was picked up for the fight at the bar",
  answers: [{ question: "What are you being charged with, if known?", answer: "assault" }],
  transfer: "not_configured",
};

function setup(opts: { email?: FakeEmail; sms?: FakeSms } = {}) {
  const store = new CallFollowUpStore();
  const auditLog = new AuditLog();
  const email = opts.email ?? new FakeEmail();
  const sms = opts.sms ?? new FakeSms();
  let saves = 0;
  const alerter = new UrgentCallAlerter({
    store,
    auditLog,
    email,
    emailTo: ["ada@firm.example", "oncall@firm.example"],
    sms,
    smsTo: ["+15550001111"],
    firmName: "Reyes & Okafor",
    timeZone: "America/New_York",
    dashboardUrl: "https://docket.example.com",
    onRecorded: () => {
      saves += 1;
    },
  });
  return { store, auditLog, email, sms, alerter, saves: () => saves };
}

describe("what a page says", () => {
  const call = { ...URGENT, receivedAt: "2026-11-29T07:53:00Z" };

  it("says what's needed to act, in the firm's time, and points at Home", () => {
    const page = renderUrgentCallAlert(call, { firmName: "Reyes & Okafor", timeZone: "America/New_York", dashboardUrl: "https://docket.example.com" });
    expect(page.subject).toBe("Reyes & Okafor: URGENT call to return: emergency (in custody)");
    expect(page.text).toContain("From: +15551230000");
    expect(page.text).toMatch(/Received: Sun, Nov 29, 2:53\sAM EST/);
    expect(page.text).toContain("https://docket.example.com/");
    expect(page.sms).toMatch(/^Reyes & Okafor: URGENT call to return: emergency \(in custody\) from \+15551230000/);
    expect(page.sms.length).toBeLessThan(200);
  });

  it("never carries the caller's message or answers", () => {
    const page = renderUrgentCallAlert(call);
    for (const words of ["Danny", "bar", "assault"]) {
      expect(page.text).not.toContain(words);
      expect(page.sms).not.toContain(words);
    }
  });

  it("doesn't say a crisis is a crisis twice", () => {
    expect(renderUrgentCallAlert({ ...call, reason: "crisis", triggers: ["crisis_risk"] }).subject).toBe("URGENT call to return: crisis");
    expect(renderUrgentCallAlert({ ...call, reason: "crisis", triggers: ["crisis_risk", "in_custody"] }).subject).toBe(
      "URGENT call to return: crisis (in custody)",
    );
  });

  it("says when the number was withheld", () => {
    const page = renderUrgentCallAlert({ ...call, callerNumber: undefined });
    expect(page.text).toContain("From: a withheld number");
    expect(page.text).toMatch(/withheld; they were asked to call back/);
  });
});

describe("paging", () => {
  it("pages every recipient about an urgent call, and writes each page onto the call", async () => {
    const { store, auditLog, email, sms, alerter, saves } = setup();
    const call = store.record(URGENT);
    await alerter.alert(call);
    expect(email.sent.map((m) => m.to)).toEqual(["ada@firm.example", "oncall@firm.example"]);
    expect(sms.sent.map((m) => m.to)).toEqual(["+15550001111"]);
    expect(store.get(call.id)!.alerts.map((a) => [a.channel, a.to, a.ok])).toEqual([
      ["email", "ada@firm.example", true],
      ["email", "oncall@firm.example", true],
      ["sms", "+15550001111", true],
    ]);
    expect(auditLog.read("attorney").at(-1)).toMatchObject({ action: "call_follow_up_alerted", matterId: "call_CA1", detail: `${call.id}: email to 2, text to 1` });
    expect(saves()).toBe(1);
  });

  it("doesn't page about a call that isn't urgent", async () => {
    const { store, email, sms, alerter } = setup();
    await alerter.alert(store.record({ ...URGENT, reason: "message", triggers: [] }));
    expect(email.sent).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("keeps a failed page, says why, and still sends the rest", async () => {
    const { store, auditLog, sms, alerter } = setup({ email: new FakeEmail(true, "ada@firm.example") });
    const call = store.record(URGENT);
    await alerter.alert(call);
    const failed = store.get(call.id)!.alerts.find((a) => !a.ok)!;
    expect(failed).toMatchObject({ channel: "email", to: "ada@firm.example", detail: "mailbox unavailable" });
    expect(sms.sent).toHaveLength(1);
    expect(auditLog.read("attorney").at(-1)!.detail).toMatch(/email to 1, text to 1; 1 failed/);
  });

  it("is off when no channel can send", async () => {
    const store = new CallFollowUpStore();
    const alerter = new UrgentCallAlerter({ store, auditLog: new AuditLog(), email: new FakeEmail(false), emailTo: ["a@firm.example"] });
    expect(alerter.configured).toBe(false);
    const call = store.record(URGENT);
    await alerter.alert(call);
    expect(store.get(call.id)!.alerts).toEqual([]);
  });

  it("pages from a real call without holding up the caller's answer", async () => {
    const store = new CallFollowUpStore();
    const auditLog = new AuditLog();
    let paged: CallFollowUp | undefined;
    const calls = new VoiceCallSessions({
      accessControl: new AccessControl(auditLog),
      auditLog,
      module: criminalLawModule,
      stt: { transcribe: async (audio) => ({ text: String(audio) }) },
      tts: { synthesize: async (text) => Buffer.from(text) },
      followUps: store,
      onFollowUp: (followUp) => {
        paged = followUp;
        // A page still in flight, or one that blows up, never reaches the caller.
        throw new Error("mail server on fire");
      },
    });
    await calls.start("CA1", { number: "+15551230000" });
    const reply = await calls.handleTurn("CA1", "my brother is in jail right now");
    expect(reply.next).toBe("hangup");
    expect(paged).toMatchObject({ urgent: true, callerNumber: "+15551230000" });
  });

  it("reads a call written before paging existed", () => {
    const old = { ...URGENT, id: "fu_old", receivedAt: "2026-11-01T00:00:00Z", urgent: true, status: "open", resolvedAt: undefined, resolvedBy: undefined, note: undefined };
    const store = CallFollowUpStore.fromSnapshot([old as unknown as CallFollowUp]);
    expect(store.get("fu_old")!.alerts).toEqual([]);
  });
});

describe("retrying a failed page, and escalating a call nobody returned", () => {
  /** A store, an alerter and a clock the test moves by hand. */
  function clocked(opts: { email?: FakeEmail; sms?: FakeSms; escalation?: { afterMinutes: number; emailTo?: string[]; smsTo?: string[] } } = {}) {
    let now = new Date("2026-11-29T07:00:00Z");
    const clock = () => now;
    const store = new CallFollowUpStore({ now: clock });
    const auditLog = new AuditLog();
    const email = opts.email ?? new FakeEmail();
    const sms = opts.sms ?? new FakeSms();
    let saves = 0;
    const alerter = new UrgentCallAlerter({
      store,
      auditLog,
      email,
      emailTo: ["ada@firm.example", "oncall@firm.example"],
      sms,
      smsTo: ["+15550001111"],
      ...(opts.escalation ? { escalation: opts.escalation } : {}),
      now: clock,
      onRecorded: () => {
        saves += 1;
      },
    });
    const later = (minutes: number) => {
      now = new Date(now.getTime() + minutes * 60_000);
    };
    return { store, auditLog, email, sms, alerter, later, saves: () => saves };
  }
  const ESCALATE = { afterMinutes: 15, emailTo: ["partner@firm.example"], smsTo: ["+15550002222"] };

  it("tries a failed page once more, two minutes on, to just the people it failed for", async () => {
    const { store, auditLog, email, sms, alerter, later } = clocked({ email: new FakeEmail(true, "ada@firm.example") });
    const call = store.record(URGENT);
    await alerter.alert(call);
    expect(email.sent.map((m) => m.to)).toEqual(["oncall@firm.example"]);

    later(1);
    expect(await alerter.sweep()).toEqual({ retried: 0, escalated: 0 });
    later(1);
    expect(await alerter.sweep()).toEqual({ retried: 1, escalated: 0 });
    const retries = store.get(call.id)!.alerts.filter((a) => a.round === "retry");
    expect(retries.map((a) => [a.channel, a.to, a.ok])).toEqual([["email", "ada@firm.example", false]]);
    expect(sms.sent).toHaveLength(1); // the text got through the first time, so it isn't sent again
    expect(store.get(call.id)!.retriedAt).toBe("2026-11-29T07:02:00.000Z");
    expect(auditLog.read("attorney").at(-1)).toMatchObject({ action: "call_follow_up_alert_retried", detail: `${call.id}: email to 0, text to 0; 1 failed` });

    later(5);
    expect(await alerter.sweep()).toEqual({ retried: 0, escalated: 0 });
  });

  it("escalates a call nobody has marked called back, once, to the escalation list", async () => {
    const { store, auditLog, email, sms, alerter, later, saves } = clocked({ escalation: ESCALATE });
    const call = store.record(URGENT);
    await alerter.alert(call);
    later(14);
    expect((await alerter.sweep()).escalated).toBe(0);
    later(1);
    expect((await alerter.sweep()).escalated).toBe(1);

    const page = email.sent.at(-1)!;
    expect(page.to).toBe("partner@firm.example");
    expect(page.subject).toBe("STILL WAITING — URGENT call to return: emergency (in custody)");
    expect(page.text).toMatch(/Nobody has marked it called back in 15 minutes/);
    expect(sms.sent.at(-1)!).toMatchObject({ to: "+15550002222" });
    expect(sms.sent.at(-1)!.text).toMatch(/STILL WAITING .* Nobody has marked it called back in 15 minutes\./);
    for (const words of ["Danny", "bar", "assault"]) expect(page.text + sms.sent.at(-1)!.text).not.toContain(words);

    expect(store.get(call.id)!.alerts.filter((a) => a.round === "escalation").map((a) => a.to)).toEqual(["partner@firm.example", "+15550002222"]);
    expect(store.get(call.id)!.escalatedAt).toBe("2026-11-29T07:15:00.000Z");
    expect(auditLog.read("attorney").at(-1)).toMatchObject({
      action: "call_follow_up_escalated",
      detail: `${call.id}: not marked called back after 15 minutes; email to 1, text to 1`,
    });
    expect(saves()).toBe(2);

    later(30);
    expect((await alerter.sweep()).escalated).toBe(0);
  });

  it("doesn't escalate a call someone has called back", async () => {
    const { store, email, alerter, later } = clocked({ escalation: ESCALATE });
    const call = store.record(URGENT);
    await alerter.alert(call);
    store.resolve(call.id, "r1", "spoke to the mother");
    later(60);
    expect(await alerter.sweep()).toEqual({ retried: 0, escalated: 0 });
    expect(email.sent.map((m) => m.to)).not.toContain("partner@firm.example");
  });

  it("escalates straight away when even the retry reached nobody", async () => {
    const failing: EmailSender & { sent: EmailMessage[] } = {
      name: "down",
      fromAddress: "docket@firm.example",
      canSend: true,
      sent: [],
      async send(message) {
        if (message.to !== "partner@firm.example") throw new Error("connection refused");
        this.sent.push(message);
        return { messageId: "x" };
      },
    };
    // Mail is down but the text gets through: someone was reached, so this
    // waits for the 30 minutes like any other call.
    const { store, alerter, later } = clocked({ email: failing as unknown as FakeEmail, escalation: { afterMinutes: 30, emailTo: ["partner@firm.example"] } });
    const call = store.record(URGENT);
    await alerter.alert(call);
    const reached = store.get(call.id)!.alerts.filter((a) => a.ok).length;
    expect(reached).toBe(1);
    later(2);
    expect(await alerter.sweep()).toEqual({ retried: 1, escalated: 0 });

    // With every channel failing, the retry's failure escalates at once.
    const { store: s2, alerter: a2, later: l2, sms: sms2 } = clocked({ email: failing as unknown as FakeEmail, sms: new FakeSms(), escalation: { afterMinutes: 30, emailTo: ["partner@firm.example"] } });
    sms2.send = async () => {
      throw new Error("carrier rejected");
    };
    const lost = s2.record(URGENT);
    await a2.alert(lost);
    expect(s2.get(lost.id)!.alerts.every((a) => !a.ok)).toBe(true);
    l2(2);
    expect(await a2.sweep()).toEqual({ retried: 1, escalated: 1 });
    expect(failing.sent.at(-1)!.text).toMatch(/None of the pages about it reached anyone/);
  });

  it("pages the same people again when there's no escalation list", async () => {
    const { store, email, sms, alerter, later } = clocked({ escalation: { afterMinutes: 10 } });
    const call = store.record(URGENT);
    await alerter.alert(call);
    later(10);
    await alerter.sweep();
    expect(email.sent.map((m) => [m.to, m.subject.startsWith("STILL WAITING")])).toEqual([
      ["ada@firm.example", false],
      ["oncall@firm.example", false],
      ["ada@firm.example", true],
      ["oncall@firm.example", true],
    ]);
    expect(sms.sent).toHaveLength(2);
    expect(alerter.summary.escalation).toEqual({ afterMinutes: 10, email: 2, sms: 1, samePeople: true });
  });

  it("leaves alone calls that aren't urgent, and calls from more than a day ago", async () => {
    const { store, email, alerter, later } = clocked({ escalation: ESCALATE });
    store.record({ ...URGENT, reason: "message", triggers: [] });
    store.record(URGENT); // never paged: written before alerts were set up
    later(25 * 60);
    expect(await alerter.sweep()).toEqual({ retried: 0, escalated: 0 });
    expect(email.sent).toEqual([]);
  });

  it("doesn't page twice when a slow sweep is still running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = new FakeEmail();
    const original = slow.send.bind(slow);
    slow.send = async (m) => {
      if (m.to === "partner@firm.example") await gate;
      return original(m);
    };
    const { store, alerter, later } = clocked({ email: slow, escalation: { afterMinutes: 15, emailTo: ["partner@firm.example"] } });
    await alerter.alert(store.record(URGENT));
    later(15);
    const first = alerter.sweep();
    expect(await alerter.sweep()).toEqual({ retried: 0, escalated: 0 });
    release();
    expect(await first).toEqual({ retried: 0, escalated: 1 });
    expect(slow.sent.filter((m) => m.to === "partner@firm.example")).toHaveLength(1);
  });

  it("escalates a call when only the escalation list is set, without a first page", async () => {
    const store = new CallFollowUpStore({ now: () => new Date("2026-11-29T07:00:00Z") });
    const email = new FakeEmail();
    let now = new Date("2026-11-29T07:00:00Z");
    const alerter = new UrgentCallAlerter({ store, auditLog: new AuditLog(), email, escalation: { afterMinutes: 5, emailTo: ["partner@firm.example"] }, now: () => now });
    expect(alerter.configured).toBe(true);
    const call = store.record(URGENT);
    await alerter.alert(call);
    expect(email.sent).toEqual([]);
    now = new Date("2026-11-29T07:05:00Z");
    expect((await alerter.sweep()).escalated).toBe(1);
    expect(email.sent.map((m) => m.to)).toEqual(["partner@firm.example"]);
  });

  it("keeps when a call was retried and escalated across a restart", async () => {
    const { store, alerter, later } = clocked({ email: new FakeEmail(true, "ada@firm.example"), escalation: ESCALATE });
    const call = store.record(URGENT);
    await alerter.alert(call);
    later(15);
    await alerter.sweep();
    const restored = CallFollowUpStore.fromSnapshot(JSON.parse(JSON.stringify(store.toSnapshot())));
    expect(restored.get(call.id)).toMatchObject({ retriedAt: "2026-11-29T07:15:00.000Z", escalatedAt: "2026-11-29T07:15:00.000Z" });
    expect(restored.get(call.id)!.alerts.map((a) => a.round)).toEqual(["first", "first", "first", "retry", "escalation", "escalation"]);
  });
});

describe("the test page", () => {
  it("is attorney-only, says it's a test, and is audited", async () => {
    const { store, auditLog, email, sms, alerter } = setup();
    const service = new CallFollowUpService({ store, auditLog, alerter });
    expect(service.alerting({ id: "r1", role: "receptionist" })).toEqual({ configured: true, email: 2, sms: 1 });
    await expect(service.testAlert({ id: "r1", role: "receptionist" })).rejects.toBeInstanceOf(AccessDeniedError);

    const result = await service.testAlert({ id: "a1", role: "attorney" });
    expect(result).toMatchObject({ sent: 3, failed: 0 });
    expect(email.sent[0]!.subject).toMatch(/^TEST — /);
    expect(email.sent[0]!.text).toMatch(/test page, sent from Docket by a1\. No call was received/);
    expect(sms.sent[0]!.text).toMatch(/^TEST page from Docket \(no call received\)/);
    expect(store.list("all")).toEqual([]);
    expect(auditLog.read("attorney").at(-1)).toMatchObject({ action: "call_alert_test_sent", actor: { id: "a1" } });
  });

  it("tests the escalation list too, when it's its own people", async () => {
    const store = new CallFollowUpStore();
    const email = new FakeEmail();
    const alerter = new UrgentCallAlerter({
      store,
      auditLog: new AuditLog(),
      email,
      emailTo: ["ada@firm.example"],
      escalation: { afterMinutes: 15, emailTo: ["partner@firm.example"] },
    });
    const service = new CallFollowUpService({ store, auditLog: new AuditLog(), alerter });
    expect(service.alerting({ id: "r1", role: "receptionist" })).toEqual({
      configured: true,
      email: 1,
      sms: 0,
      escalation: { afterMinutes: 15, email: 1, sms: 0, samePeople: false },
    });
    const result = await service.testAlert({ id: "a1", role: "attorney" });
    expect(result.results.map((r) => [r.channel, r.round, r.ok])).toEqual([
      ["email", "first", true],
      ["email", "escalation", true],
    ]);
    expect(email.sent.map((m) => m.subject.split(" — ")[0])).toEqual(["TEST", "TEST (escalation)"]);
    expect(email.sent[1]!.subject).toMatch(/STILL WAITING/);
  });

  it("says plainly when paging isn't set up", async () => {
    const service = new CallFollowUpService({ store: new CallFollowUpStore(), auditLog: new AuditLog() });
    expect(service.alerting({ id: "a1", role: "attorney" })).toEqual({ configured: false, email: 0, sms: 0 });
    await expect(service.testAlert({ id: "a1", role: "attorney" })).rejects.toThrow(/aren't set up/);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("reports paging in counts and sends a test page only for an attorney", async () => {
    const { store, auditLog, alerter, email } = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "rita", password: "correct-horse", role: "receptionist", actorId: "r1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, {
      callFollowUps: new CallFollowUpService({ store, auditLog, alerter }),
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (username: string) =>
      (
        await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!;
    const rita = await cookie("rita");
    const ada = await cookie("ada");

    const paging = await (await fetch(`${base}/api/call-follow-ups/alerting`, { headers: { Cookie: rita } })).json();
    expect(paging).toEqual({ configured: true, email: 2, sms: 1 });
    expect(JSON.stringify(paging)).not.toContain("@");

    const post = (c: string) => fetch(`${base}/api/call-follow-ups/test-alert`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: c }, body: "{}" });
    expect((await post(rita)).status).toBe(403);
    expect(email.sent).toEqual([]);
    const sent = await post(ada);
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ sent: 3, failed: 0 });
  });
});
