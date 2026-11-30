import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { MatterStore } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { InvoiceStore } from "../src/core/invoicing.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { SchedulingService } from "../src/core/scheduling.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { ManualPaymentProcessor } from "../src/integrations/payment-processor.js";
import { CasesService } from "../src/review-ui/cases-service.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { InvoicingService } from "../src/review-ui/invoicing-service.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";

/**
 * Listings filtered their rows with `authorize()`, which writes an entry
 * per call. Measured on a running server with 42 matters, 30 sent
 * invoices and 30 appointments: one look at five lists added about 160
 * entries for an attorney and 170 for a paralegal, into a log that is
 * hash-chained and never shortened.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const receptionist: Actor = { id: "r1", role: "receptionist" };
const MATTERS = 40;

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  const matters = new MatterStore();
  const invoices = new InvoiceStore();
  const scheduling = new SchedulingService({ accessControl });
  for (let i = 0; i < MATTERS; i++) {
    const id = `m${i}`;
    matters.upsert(id, { title: `Matter ${i}`, status: "open", parties: [{ name: `Client ${i}`, role: "client", note: undefined }] });
    const draft = invoices.createDraft({ matterId: id, issuedBy: "a1", dueDate: "2026-12-20" });
    invoices.addLineItem(draft.id, { description: "Fee", source: "flat", quantityMilli: 1000, unitAmountCents: 10_000 });
    invoices.send(draft.id);
    scheduling.scheduleConsultation(attorney, { matterId: id, startTime: new Date(Date.UTC(2026, 11, 1, 0, 0) + i * 3_600_000), attorneyId: "a1" });
  }
  accessControl.assignParalegal("p1", "m7");
  const invoicing = new InvoicingService({
    store: invoices,
    accessControl,
    auditLog,
    trust: new TrustLedger(),
    billingHours: new BillingHoursStore(),
    processor: new ManualPaymentProcessor(),
  });
  const cases = new CasesService({ accessControl, workProductStore: new WorkProductStore(), documentStore: new DocumentStore(), matters });
  const mattersService = new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl, auditLog });
  return { auditLog, accessControl, invoicing, cases, mattersService, scheduling };
}

/** How many entries `fn` adds to the log. */
function entriesAdded(log: AuditLog, fn: () => unknown): number {
  const before = log.read("attorney").length;
  fn();
  return log.read("attorney").length - before;
}

describe("a listing writes nothing per row", () => {
  it("for the paralegal, who still sees only their own matter", () => {
    const s = setup();
    let rows: { matterId: string }[] = [];
    expect(entriesAdded(s.auditLog, () => (rows = s.cases.listCases(paralegal)))).toBe(0);
    expect(rows.map((r) => r.matterId)).toEqual(["m7"]);
    expect(entriesAdded(s.auditLog, () => (rows = s.mattersService.list(paralegal)))).toBe(0);
    expect(rows.map((r) => r.matterId)).toEqual(["m7"]);
    expect(entriesAdded(s.auditLog, () => (rows = s.invoicing.listOutstanding(paralegal)))).toBe(0);
    expect(rows.map((r) => r.matterId)).toEqual(["m7"]);
    expect(entriesAdded(s.auditLog, () => s.invoicing.listUnappliedReceipts(paralegal))).toBe(0);
  });

  it("for the attorney, who sees every row", () => {
    const s = setup();
    let rows: unknown[] = [];
    expect(entriesAdded(s.auditLog, () => (rows = s.mattersService.list(attorney)))).toBe(0);
    expect(rows).toHaveLength(MATTERS);
    expect(entriesAdded(s.auditLog, () => (rows = s.invoicing.listOutstanding(attorney)))).toBe(0);
    expect(rows).toHaveLength(MATTERS);
    expect(entriesAdded(s.auditLog, () => (rows = s.scheduling.listAll(attorney)))).toBe(0);
    expect(rows).toHaveLength(MATTERS);
    expect(entriesAdded(s.auditLog, () => s.scheduling.listByAttorney(attorney, "a1"))).toBe(0);
  });

  it("for appointments and due reminders, scoped as before", () => {
    const s = setup();
    expect(entriesAdded(s.auditLog, () => s.scheduling.listAll(receptionist))).toBe(0);
    expect(s.scheduling.listAll(receptionist)).toHaveLength(MATTERS); // scheduling is the receptionist's category
    expect(s.scheduling.listAll(paralegal).map((a) => a.matterId)).toEqual(["m7"]);
    const later = new Date(Date.UTC(2026, 11, 5));
    let due: unknown[] = [];
    expect(entriesAdded(s.auditLog, () => (due = s.scheduling.getDueReminders(attorney, later)))).toBe(0);
    expect(due.length).toBeGreaterThan(0);
  });
});

describe("opening one record is still on the record", () => {
  it("a grant, and a refusal, for a specific matter", () => {
    const s = setup();
    expect(entriesAdded(s.auditLog, () => s.cases.getCase(paralegal, "m7"))).toBe(1);
    expect(() => s.cases.getCase(paralegal, "m8")).toThrow(AccessDeniedError);
    const last = s.auditLog.read("attorney").at(-1)!;
    expect(last).toMatchObject({ action: "access_denied", matterId: "m8", actor: paralegal });
  });
});

describe("permits()", () => {
  it("never permits a malformed matter ID, even for an attorney, so listings still leave old ones out", () => {
    const accessControl = new AccessControl(new AuditLog());
    expect(accessControl.permits(attorney, "m1", "case_file")).toBe(true);
    expect(accessControl.permits(attorney, "line\nbreak", "case_file")).toBe(false);
    expect(accessControl.permits(attorney, "x".repeat(201), "case_file")).toBe(false);
    expect(accessControl.permits(attorney, "   ", "case_file")).toBe(false);
  });
});
