import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { BillingHoursError, BillingHoursStore, billsRestrictedTime } from "../src/core/billing-hours.js";
import { InvoiceStore } from "../src/core/invoicing.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { MatterStore } from "../src/core/matters.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { AuthService } from "../src/core/auth.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";
import { ManualPaymentProcessor } from "../src/integrations/payment-processor.js";
import { BillingHoursService } from "../src/review-ui/billing-hours-service.js";
import { InvoicingService } from "../src/review-ui/invoicing-service.js";
import { SearchService } from "../src/review-ui/search-service.js";
import { ClientFileService } from "../src/review-ui/client-file-service.js";
import { MatterTimelineService } from "../src/review-ui/matter-timeline-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * Logged time was the last part of a matter CLAUDE.md said couldn't be put
 * in the high-sensitivity tier, and its description is often where the
 * cooperation work is written down: read by every paralegal on the matter,
 * found by Search, and copied onto invoice lines.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const cleared: Actor = { id: "p1", role: "paralegal" }; // m1, granted the tier
const assigned: Actor = { id: "p2", role: "paralegal" }; // m1, no grant

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1", { highSensitivityGranted: true });
  accessControl.assignParalegal("p2", "m1");
  const store = new BillingHoursStore();
  const invoices = new InvoiceStore();
  const hours = new BillingHoursService({ accessControl, store, auditLog, invoices });
  const invoicing = new InvoicingService({
    store: invoices,
    accessControl,
    auditLog,
    trust: new TrustLedger(),
    billingHours: store,
    processor: new ManualPaymentProcessor(),
  });
  const ordinary = hours.logHours(assigned, "m1", { date: "2026-11-20", hours: 1.5, description: "Reviewed discovery index" });
  const proffer = hours.logHours(cleared, "m1", { date: "2026-11-21", hours: 2, description: "Proffer prep with CI-14 (J. Delgado)", highSensitivity: true });
  return { auditLog, accessControl, store, hours, invoices, invoicing, ordinary, proffer };
}

describe("a time entry in the tier", () => {
  it("is kept with its mark, can be marked later, and the mark can't come off", () => {
    const s = setup();
    expect(s.proffer.highSensitivity).toBe(true);
    expect("highSensitivity" in s.ordinary).toBe(false);
    expect(BillingHoursStore.fromSnapshot(s.store.toSnapshot()).get(s.proffer.id)?.highSensitivity).toBe(true);
    // A paralegal outside the tier can mark it, even though it then leaves their reach.
    expect(s.hours.markHighSensitivity(assigned, "m1", s.ordinary.id).highSensitivity).toBe(true);
    expect(s.hours.listMatterHours(assigned, "m1")).toEqual([]);
    const marks = s.auditLog.read("attorney").filter((e) => e.action === "billing_hours_marked_high_sensitivity");
    expect(marks).toHaveLength(2);
    expect(JSON.stringify(marks)).not.toMatch(/Delgado|CI-14|discovery/);
    expect(() => s.hours.markHighSensitivity(assigned, "m2", s.proffer.id)).toThrow();
  });

  it("is left out for anyone outside the tier: the matter's list, their own hours, and deleting it by id", () => {
    const s = setup();
    const ids = (a: Actor) => s.hours.listMatterHours(a, "m1").map((e) => e.id);
    expect(ids(attorney)).toEqual([s.ordinary.id, s.proffer.id]);
    expect(ids(cleared)).toEqual([s.ordinary.id, s.proffer.id]);
    expect(ids(assigned)).toEqual([s.ordinary.id]);
    expect(s.hours.listMyHours(cleared).map((e) => e.id)).toEqual([s.proffer.id]);
    // p2 logs one, then marks it out of their own reach.
    const own = s.hours.logHours(assigned, "m1", { date: "2026-11-22", hours: 1, description: "Debrief notes", highSensitivity: true });
    expect(s.hours.listMyHours(assigned).map((e) => e.id)).toEqual([s.ordinary.id]);
    expect(() => s.hours.deleteEntry(assigned, "m1", own.id)).toThrow(AccessDeniedError);
    const refused = s.auditLog.read("attorney").filter((e) => e.action === "access_denied" && e.actor.id === "p2");
    expect(refused.length).toBeGreaterThan(0);
    s.hours.deleteEntry(cleared, "m1", own.id);
    expect(s.store.get(own.id)).toBeUndefined();
  });
});

describe("invoices", () => {
  it("bill restricted time only for someone in the tier", () => {
    const s = setup();
    const draft = s.invoicing.createDraft(assigned, "m1", {});
    const billed = s.invoicing.addTimeFromBillingHours(assigned, "m1", draft.id, 25000);
    expect(billed.lineItems.map((l) => l.description)).toEqual(["Reviewed discovery index"]);
    // Everything visible to p2 is now billed; the restricted entry isn't counted for them.
    expect(() => s.invoicing.addTimeFromBillingHours(assigned, "m1", draft.id, 25000)).toThrow(/already on an invoice/);
    const second = s.invoicing.createDraft(cleared, "m1", {});
    expect(s.invoicing.addTimeFromBillingHours(cleared, "m1", second.id, 25000).lineItems.map((l) => l.sourceEntryId)).toEqual([s.proffer.id]);
    expect(billsRestrictedTime(s.invoices.get(second.id)!.lineItems, s.store)).toBe(true);
  });

  it("are left out, and refused by id, for anyone outside the tier once they bill restricted time — read live from the entry", () => {
    const s = setup();
    const ordinaryBill = s.invoicing.createDraft(attorney, "m1", {});
    s.invoicing.addTimeFromBillingHours(assigned, "m1", ordinaryBill.id, 25000);
    const profferBill = s.invoicing.createDraft(attorney, "m1", {});
    s.invoicing.addTimeFromBillingHours(attorney, "m1", profferBill.id, 25000);
    const listed = (a: Actor) => s.invoicing.listForMatter(a, "m1").map((i) => i.id);
    expect(listed(attorney)).toEqual([ordinaryBill.id, profferBill.id]);
    expect(listed(cleared)).toEqual([ordinaryBill.id, profferBill.id]);
    expect(listed(assigned)).toEqual([ordinaryBill.id]);
    expect(() => s.invoicing.get(assigned, "m1", profferBill.id)).toThrow(AccessDeniedError);
    expect(() => s.invoicing.preview(assigned, "m1", profferBill.id)).toThrow(AccessDeniedError);
    expect(() => s.invoicing.removeLineItem(assigned, "m1", profferBill.id, "line_1")).toThrow(AccessDeniedError);
    expect(s.invoicing.preview(cleared, "m1", profferBill.id).text).toContain("Proffer prep");

    // Marking time already on a bill takes the bill into the tier.
    s.hours.markHighSensitivity(attorney, "m1", s.ordinary.id);
    expect(listed(assigned)).toEqual([]);
    expect(() => s.invoicing.get(assigned, "m1", ordinaryBill.id)).toThrow(AccessDeniedError);
  });

  it("leave a sent bill with restricted time off the receivables list outside the tier", () => {
    const s = setup();
    const bill = s.invoicing.createDraft(attorney, "m1", { dueDate: "2026-12-01" });
    s.invoicing.addTimeFromBillingHours(attorney, "m1", bill.id, 25000);
    s.invoicing.send(attorney, "m1", bill.id);
    expect(s.invoicing.listOutstanding(cleared).map((r) => r.id)).toEqual([bill.id]);
    expect(s.invoicing.listOutstanding(assigned)).toEqual([]);
  });
});

describe("a bill after its time entry is gone", () => {
  it("stays in the tier: a line made from restricted time carries the mark itself", () => {
    const s = setup();
    const bill = s.invoicing.createDraft(attorney, "m1", {});
    const lines = s.invoicing.addTimeFromBillingHours(attorney, "m1", bill.id, 25000).lineItems;
    expect(lines.find((l) => l.sourceEntryId === s.proffer.id)?.highSensitivity).toBe(true);
    expect("highSensitivity" in lines.find((l) => l.sourceEntryId === s.ordinary.id)!).toBe(false);
    // Void it, which frees the time, and delete the restricted entry.
    s.invoicing.void(attorney, "m1", bill.id, "Reissuing");
    s.hours.deleteEntry(cleared, "m1", s.proffer.id);
    expect(s.store.get(s.proffer.id)).toBeUndefined();
    // The void bill still says "Proffer prep with CI-14", so it's still out of reach.
    expect(s.invoicing.listForMatter(assigned, "m1")).toEqual([]);
    expect(() => s.invoicing.get(assigned, "m1", bill.id)).toThrow(AccessDeniedError);
    const timeline = new MatterTimelineService({ accessControl: s.accessControl, workProducts: new WorkProductStore(), documents: new DocumentStore(), invoices: s.invoices });
    expect(timeline.timeline(assigned, "m1").items.filter((i) => i.kind === "invoice")).toEqual([]);
    expect(s.invoicing.listForMatter(cleared, "m1").map((i) => i.id)).toEqual([bill.id]);
    // And the mark is kept when the state is saved and loaded.
    const reloaded = InvoiceStore.fromSnapshot(JSON.parse(JSON.stringify(s.invoices.toSnapshot())));
    expect(billsRestrictedTime(reloaded.get(bill.id)!.lineItems)).toBe(true);
  });

  it("stays in the tier when the time was marked after it was billed", () => {
    const s = setup();
    const bill = s.invoicing.createDraft(assigned, "m1", {});
    s.invoicing.addTimeFromBillingHours(assigned, "m1", bill.id, 25000); // only the ordinary entry, for p2
    s.invoicing.send(attorney, "m1", bill.id);
    s.hours.markHighSensitivity(assigned, "m1", s.ordinary.id);
    // Marking stamps the sent bill's line without changing what it says.
    const line = s.invoices.get(bill.id)!.lineItems[0]!;
    expect(line).toMatchObject({ highSensitivity: true, description: "Reviewed discovery index", amountCents: 37500 });
    s.invoicing.void(attorney, "m1", bill.id, "Sent to the wrong address");
    s.hours.deleteEntry(attorney, "m1", s.ordinary.id);
    expect(s.invoicing.listForMatter(assigned, "m1")).toEqual([]);
  });

  it("an entry marked before lines were stamped gives its mark to them when it's deleted", () => {
    const s = setup();
    const bill = s.invoicing.createDraft(attorney, "m1", {});
    s.invoices.addLineItem(bill.id, { description: "Proffer prep with CI-14 (J. Delgado)", source: "time", quantityMilli: 2000, unitAmountCents: 25000, sourceEntryId: s.proffer.id });
    s.invoicing.void(attorney, "m1", bill.id, "Reissuing");
    expect("highSensitivity" in s.invoices.get(bill.id)!.lineItems[0]!).toBe(false);
    s.hours.deleteEntry(attorney, "m1", s.proffer.id);
    expect(s.invoices.get(bill.id)!.lineItems[0]!.highSensitivity).toBe(true);
    expect(s.invoicing.listForMatter(assigned, "m1")).toEqual([]);
  });

  it("isn't something the client's copy mentions", () => {
    const s = setup();
    s.accessControl.grantClientAccess("c1", "m1");
    const bill = s.invoicing.createDraft(attorney, "m1", {});
    s.invoicing.addTimeFromBillingHours(attorney, "m1", bill.id, 25000);
    s.invoicing.send(attorney, "m1", bill.id);
    const copy = s.invoicing.listForClient({ id: "c1", role: "client" }, "m1");
    expect(copy[0]!.lineItems.map((l) => l.description)).toContain("Proffer prep with CI-14 (J. Delgado)");
    expect(JSON.stringify(copy)).not.toContain("highSensitivity");
  });
});

describe("time a live bill rests on", () => {
  it("can't be deleted until its line is off the draft, or the invoice is void", () => {
    const s = setup();
    const draft = s.invoicing.createDraft(attorney, "m1", {});
    const billed = s.invoicing.addTimeFromBillingHours(attorney, "m1", draft.id, 25000);
    let refusal: unknown;
    try {
      s.hours.deleteEntry(attorney, "m1", s.ordinary.id);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toBeInstanceOf(BillingHoursError);
    expect((refusal as BillingHoursError).kind).toBe("conflict");
    expect((refusal as Error).message).toMatch(new RegExp(`billed on invoice ${draft.number}`));
    expect(s.store.get(s.ordinary.id)).toBeDefined();
    // Off the draft, it can go.
    s.invoicing.removeLineItem(attorney, "m1", draft.id, billed.lineItems.find((l) => l.sourceEntryId === s.ordinary.id)!.id);
    s.hours.deleteEntry(attorney, "m1", s.ordinary.id);
    expect(s.store.get(s.ordinary.id)).toBeUndefined();

    // On a sent bill it stays until the bill is voided.
    s.invoicing.send(attorney, "m1", draft.id);
    expect(() => s.hours.deleteEntry(attorney, "m1", s.proffer.id)).toThrow(/billed on invoice/);
    s.invoicing.void(attorney, "m1", draft.id, "Reissuing");
    s.hours.deleteEntry(attorney, "m1", s.proffer.id);
    expect(s.store.get(s.proffer.id)).toBeUndefined();
  });

  it("is unchanged without invoicing: a service built without invoices deletes as before", () => {
    const auditLog = new AuditLog();
    const store = new BillingHoursStore();
    const hours = new BillingHoursService({ accessControl: new AccessControl(auditLog), store, auditLog });
    const entry = hours.logHours(attorney, "m1", { date: "2026-11-20", hours: 1, description: "Call with client" });
    hours.deleteEntry(attorney, "m1", entry.id);
    expect(store.get(entry.id)).toBeUndefined();
    expect(() => hours.deleteEntry(attorney, "m1", entry.id)).toThrow(BillingHoursError);
  });
});

describe("everywhere else the description goes", () => {
  it("Search doesn't find it outside the tier", () => {
    const s = setup();
    const search = new SearchService({
      accessControl: s.accessControl,
      auditLog: s.auditLog,
      matters: new MatterStore(),
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      research: new ResearchLibrary(),
      billingHours: s.store,
    });
    expect(search.search(cleared, "proffer").hits.map((h) => h.id)).toEqual([s.proffer.id]);
    expect(search.search(assigned, "proffer").hits).toEqual([]);
    expect(search.search(assigned, "discovery").hits.map((h) => h.id)).toEqual([s.ordinary.id]);
  });

  it("the client-file export keeps the date and hours, not what the work was", () => {
    const s = setup();
    const matters = new MatterStore();
    matters.upsert("m1", { title: "State v. Ruiz" });
    const exporter = new ClientFileService({
      accessControl: s.accessControl,
      auditLog: s.auditLog,
      matters,
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      research: new ResearchLibrary(),
      billing: s.store,
      trust: new TrustLedger(),
    });
    const bundle = exporter.export(attorney, "m1");
    const row = bundle.billingHours.find((e) => e.id === s.proffer.id)!;
    expect(row).toMatchObject({ date: "2026-11-21", hours: 2, description: null });
    expect(row.withheld).toMatch(/high sensitivity/);
    expect(bundle.counts.timeEntriesWithheldForHighSensitivity).toBe(1);
    expect(bundle.notice).toMatch(/logged time in that tier/);
    expect(JSON.stringify(bundle)).not.toMatch(/Delgado|CI-14/);
    expect(s.store.get(s.proffer.id)?.description).toMatch(/Proffer prep/);
  });

  it("the matter timeline leaves out an invoice billing it, for anyone outside the tier", () => {
    const s = setup();
    const bill = s.invoicing.createDraft(attorney, "m1", {});
    s.invoicing.addTimeFromBillingHours(attorney, "m1", bill.id, 25000);
    const timeline = new MatterTimelineService({
      accessControl: s.accessControl,
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      invoices: s.invoices,
      billingHours: s.store,
    });
    const invoiceItems = (a: Actor) => timeline.timeline(a, "m1").items.filter((i) => i.kind === "invoice").length;
    expect(invoiceItems(cleared)).toBe(1);
    expect(invoiceItems(assigned)).toBe(0);
  });

  it("the Billing panel offers the checkbox and the button", () => {
    const html = readFileSync(new URL("../src/review-ui/public/index.html", import.meta.url), "utf8");
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(html).toContain('id="billingHighSensitivity"');
    expect(js).toMatch(/JSON\.stringify\(\{ date, hours, description, highSensitivity \}\)/);
    expect(js).toMatch(/\/high-sensitivity`, \{\s*method: "POST"/);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("logs with the mark, marks later, and leaves restricted time out for a paralegal outside the tier", async () => {
    const s = setup();
    const auth = new AuthService();
    auth.createUser({ username: "pia", password: "correct-horse", role: "paralegal", actorId: "p1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p2" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { billingHours: s.hours, invoicing: s.invoicing });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (username: string) =>
      (
        await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!;
    const pia = await cookie("pia");
    const pat = await cookie("pat");
    const call = (c: string, method: string, path: string, body?: object) =>
      fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: c }, ...(body ? { body: JSON.stringify(body) } : {}) });

    const logged = await (await call(pia, "POST", "/api/billing-hours/matters/m1", { date: "2026-11-23", hours: 1, description: "Debrief with agent", highSensitivity: true })).json();
    expect(logged.highSensitivity).toBe(true);
    const patList = await (await call(pat, "GET", "/api/billing-hours/matters/m1")).text();
    expect(patList).toContain("Reviewed discovery index");
    expect(patList).not.toMatch(/Debrief|Proffer/);
    const marked = await call(pat, "POST", `/api/billing-hours/matters/m1/${s.ordinary.id}/high-sensitivity`, {});
    expect(marked.status).toBe(200);
    expect(await (await call(pat, "GET", "/api/billing-hours/matters/m1")).json()).toEqual([]);
    expect((await (await call(pia, "GET", "/api/billing-hours/matters/m1")).json()).length).toBe(3);
  });

  it("refuses deleting billed time as a conflict, and an unknown entry as not found", async () => {
    const s = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { billingHours: s.hours, invoicing: s.invoicing });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ada = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "ada", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const draft = s.invoicing.createDraft(attorney, "m1", {});
    s.invoicing.addTimeFromBillingHours(attorney, "m1", draft.id, 25000);
    const refused = await fetch(`${base}/api/billing-hours/matters/m1/${s.ordinary.id}`, { method: "DELETE", headers: { Cookie: ada } });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/billed on invoice/);
    expect((await fetch(`${base}/api/billing-hours/matters/m1/hrs_999`, { method: "DELETE", headers: { Cookie: ada } })).status).toBe(404);
  });
});
