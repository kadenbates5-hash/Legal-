import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { assertListLength, assertTextLength, LIST_LIMITS, TEXT_LIMITS, TextTooLongError } from "../src/core/text-limits.js";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuthService } from "../src/core/auth.js";
import { MatterStore } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { WorkProduct } from "../src/core/review-gate.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { InvoiceStore } from "../src/core/invoicing.js";
import { TimeClock } from "../src/core/time-clock.js";
import { PayrollStore } from "../src/core/payroll.js";
import { MessagingStore } from "../src/core/messaging.js";
import { DeadlineTracker } from "../src/core/deadline.js";
import { UtilizationTracker } from "../src/core/utilization.js";
import { renderRiskMemo } from "../src/core/risk-assessment.js";
import { ParalegalDraftingSession } from "../src/paralegal/drafting.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import type { Actor } from "../src/core/types.js";

/**
 * Everything Docket keeps is one state document every save rewrites, and
 * most boxes a person types into had no limit: a live probe stored a
 * 60,000-character rejection note, trust description, invoice line, matter
 * title and twenty more — six of them copied into the audit log, which is
 * never shortened — and two 6,000,000-character drafts.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const over = (max: number) => "x".repeat(max + 1);

describe("the check", () => {
  it("names the box and both lengths, and is a 400 kind of error", () => {
    expect(() => assertTextLength("abcd", "a note", 3)).toThrow("A note can be at most 3 characters (this one is 4).");
    expect(() => assertTextLength("x".repeat(25_000), "a memo", 20_000)).toThrow(/20,000 characters \(this one is 25,000\)/);
    expect(() => assertListLength([1, 2, 3], "a list", 2)).toThrow("A list can have at most 2 entries (this has 3).");
    try {
      assertTextLength("abcd", "a note", 3);
    } catch (err) {
      expect(err).toBeInstanceOf(TextTooLongError);
      expect((err as TextTooLongError).kind).toBe("invalid");
    }
  });

  it("lets through text at the limit, and leaves other types to their own checks", () => {
    expect(() => assertTextLength("x".repeat(300), "a name", TEXT_LIMITS.name)).not.toThrow();
    expect(() => assertTextLength(undefined, "a name", 1)).not.toThrow();
    expect(() => assertTextLength(42, "a name", 1)).not.toThrow();
  });
});

describe("the matter record", () => {
  it("refuses an over-long caption, description, party or key date, and writes nothing", () => {
    const store = new MatterStore();
    store.upsert("m1", { title: "State v. Ruiz" });
    const cases: [object, RegExp][] = [
      [{ title: over(TEXT_LIMITS.name) }, /A matter's title/],
      [{ description: over(TEXT_LIMITS.memo) }, /A matter's description/],
      [{ court: over(TEXT_LIMITS.name) }, /The court/],
      [{ caseNumber: over(TEXT_LIMITS.reference) }, /The court case number/],
      [{ opposingCounsel: over(TEXT_LIMITS.reason) }, /Opposing counsel/],
      [{ parties: [{ name: over(TEXT_LIMITS.name), role: "client" }] }, /A party's name/],
      [{ parties: [{ name: "Dana Cole", role: "related", note: over(TEXT_LIMITS.line) }] }, /The note on Dana Cole/],
      [{ keyDates: [{ label: over(TEXT_LIMITS.label), date: "2026-12-01" }] }, /A key date's label/],
      [{ parties: Array.from({ length: LIST_LIMITS.parties + 1 }, (_, i) => ({ name: `P${i}`, role: "related" })) }, /party list can have at most 1,000/],
    ];
    for (const [input, message] of cases) expect(() => store.upsert("m1", input as never)).toThrow(message);
    expect(store.get("m1")).toMatchObject({ title: "State v. Ruiz", parties: [] });
  });

  it("still loads a record saved before the limits, and keeps it until someone changes that field", () => {
    const old = new MatterStore();
    old.upsert("m1", { title: "short" });
    const snapshot = old.toSnapshot().map((m) => ({ ...m, description: over(TEXT_LIMITS.memo) }));
    const store = MatterStore.fromSnapshot(snapshot);
    expect(store.get("m1")!.description).toHaveLength(TEXT_LIMITS.memo + 1);
    // An edit that leaves the description alone goes through.
    expect(store.upsert("m1", { title: "State v. Ruiz" }).title).toBe("State v. Ruiz");
  });

  it("caps a conflicts check before it's audited, so the names can't swell the log", () => {
    const auditLog = new AuditLog();
    const matters = new MatterStore();
    const service = new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl: new AccessControl(auditLog), auditLog });
    expect(() => service.checkConflicts(attorney, { names: [over(TEXT_LIMITS.name)] })).toThrow(/A name to check/);
    expect(() => service.checkConflicts(attorney, { names: Array.from({ length: LIST_LIMITS.conflictNames + 1 }, (_, i) => `P${i}`) })).toThrow(/at most 100 entries/);
    expect(auditLog.read("attorney").filter((e) => e.action === "conflict_check_run")).toEqual([]);
    expect(() => service.reopen(attorney, "m1", over(TEXT_LIMITS.reason))).toThrow(/A reason for reopening/);
  });
});

describe("drafts and review", () => {
  function session() {
    const auditLog = new AuditLog();
    const accessControl = new AccessControl(auditLog);
    accessControl.assignParalegal("p1", "m1");
    const store = new WorkProductStore();
    const utilization = new UtilizationTracker();
    const drafting = new ParalegalDraftingSession({ actor: paralegal, matterId: "m1", accessControl, auditLog, module: criminalLawModule, store, utilization });
    return { auditLog, store, utilization, drafting };
  }

  it("refuses an over-long draft before anything is created", () => {
    const { store, utilization, drafting } = session();
    const templateId = criminalLawModule.templates[0]!.id;
    expect(() => drafting.draftFromTemplate({ templateId, content: over(TEXT_LIMITS.draft) })).toThrow(/A draft can be at most 5,000,000/);
    expect(store.listByMatter("m1")).toEqual([]);
    expect(utilization.all()).toEqual([]);
    expect(() =>
      drafting.draftResearchSummary({ content: "ok", citations: Array.from({ length: LIST_LIMITS.citations + 1 }, (_, i) => `Case ${i}`) }),
    ).toThrow(/at most 200 entries/);
    expect(() => drafting.draftResearchSummary({ content: "ok", citations: [over(TEXT_LIMITS.line)] })).toThrow(/A citation/);
  });

  it("refuses an over-long revision, rejection or revision note, and leaves the draft where it was", () => {
    const auditLog = new AuditLog();
    const wp = new WorkProduct({ id: "wp1", matterId: "m1", kind: "motion", content: "draft" }, auditLog);
    expect(() => wp.reviseDraft(paralegal, over(TEXT_LIMITS.draft))).toThrow(/A draft/);
    expect(wp.content).toBe("draft");
    wp.submitForReview(paralegal);
    expect(() => wp.reject(attorney, over(TEXT_LIMITS.note))).toThrow(/A reason for rejecting/);
    expect(() => wp.requestRevision(attorney, over(TEXT_LIMITS.note))).toThrow(/A revision note/);
    expect(wp.status).toBe("pending_review");
    wp.reject(attorney, "x".repeat(TEXT_LIMITS.note));
    expect(wp.status).toBe("rejected");
  });

  it("checks each box of a risk memo", () => {
    const base = { description: "d", background: "b", severity: 3, likelihood: 3, severityRationale: "s", likelihoodRationale: "l", recommendedApproach: "r" };
    expect(() => renderRiskMemo({ ...base, background: over(TEXT_LIMITS.memo) })).toThrow(/The background/);
    expect(() => renderRiskMemo({ ...base, nextSteps: [over(TEXT_LIMITS.line)] })).toThrow(/An item in the next steps/);
    expect(() => renderRiskMemo({ ...base, contributingFactors: Array.from({ length: 101 }, () => "f") })).toThrow(/at most 100 entries/);
    expect(renderRiskMemo(base).risk.score).toBe(9);
  });
});

describe("money and time", () => {
  it("refuses over-long descriptions and reasons on the trust ledger, bills, timesheets and payroll", () => {
    const ledger = new TrustLedger();
    expect(() => ledger.record({ matterId: "m1", type: "deposit", amountCents: 100, description: over(TEXT_LIMITS.line), recordedBy: "a1" })).toThrow(
      /A trust entry's description/,
    );
    const deposit = ledger.record({ matterId: "m1", type: "deposit", amountCents: 100, description: "Retainer", recordedBy: "a1" });
    expect(() => ledger.reverse(deposit.id, "a1", over(TEXT_LIMITS.reason))).toThrow(/A reason for reversing/);
    expect(ledger.balanceForMatter("m1")).toBe(100);

    const hours = new BillingHoursStore();
    expect(() => hours.log({ matterId: "m1", actorId: "a1", date: "2026-11-29", hours: 1, description: over(TEXT_LIMITS.line) })).toThrow(/A time entry's description/);

    const invoices = new InvoiceStore();
    const draft = invoices.createDraft({ matterId: "m1", issuedBy: "a1", dueDate: "2026-12-31" });
    expect(() => invoices.addLineItem(draft.id, { description: over(TEXT_LIMITS.line), source: "flat", quantityMilli: 1_000, unitAmountCents: 100 })).toThrow(
      /A line item's description/,
    );
    invoices.addLineItem(draft.id, { description: "Fee", source: "flat", quantityMilli: 1_000, unitAmountCents: 100 });
    invoices.send(draft.id);
    expect(() => invoices.void(draft.id, over(TEXT_LIMITS.reason))).toThrow(/A reason for voiding/);
    expect(invoices.get(draft.id)!.status).toBe("sent");

    const clock = new TimeClock();
    expect(() => clock.clockIn("a1", over(TEXT_LIMITS.reason))).toThrow(/A clock-in note/);
    expect(clock.openShift("a1")).toBeUndefined();

    const payroll = new PayrollStore();
    expect(() => payroll.setRate({ actorId: "a1", hourlyCents: 5_000, effectiveFrom: "2026-11-01", setBy: "a1", note: over(TEXT_LIMITS.reason) })).toThrow(/A note on a pay rate/);
    expect(() => payroll.recordHours({ actorId: "a1", date: "2026-11-29", hoursMilli: 1_000, description: over(TEXT_LIMITS.line), recordedBy: "a1" })).toThrow(
      /A description of worked hours/,
    );
  });

  it("refuses an over-long group name or deadline note", () => {
    expect(() => new MessagingStore().createGroup(over(TEXT_LIMITS.name), "a1", ["p1"])).toThrow(/A group conversation's name/);
    expect(() => new DeadlineTracker().record({ matterId: "m1", type: "arraignment", date: "2026-12-10", source: "human", recordedBy: "a1", note: over(TEXT_LIMITS.reason) })).toThrow(
      /A deadline's note/,
    );
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("answers 400 with the box and both lengths, and the session carries on", async () => {
    const auditLog = new AuditLog();
    const matters = new MatterStore();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, {
      matters: new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl: new AccessControl(auditLog), auditLog }),
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "ada", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const put = (body: object) => fetch(`${base}/api/matters/m1`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    const refused = await put({ title: "x".repeat(60_000) });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "A matter's title can be at most 300 characters (this one is 60,000)." });
    expect((await put({ title: "State v. Ruiz" })).status).toBe(200);
  });
});
