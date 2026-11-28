import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PDFDocument } from "pdf-lib";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { DocumentStore } from "../src/core/document-store.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { WorkProduct } from "../src/core/review-gate.js";
import { MatterStore } from "../src/core/matters.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { ESignatureStore } from "../src/core/esignature.js";
import { AuthService } from "../src/core/auth.js";
import { HighSensitivityError } from "../src/core/high-sensitivity.js";
import { DocumentsService } from "../src/review-ui/documents-service.js";
import { DraftingService } from "../src/review-ui/drafting-service.js";
import { CasesService } from "../src/review-ui/cases-service.js";
import { SearchService } from "../src/review-ui/search-service.js";
import { MatterTimelineService } from "../src/review-ui/matter-timeline-service.js";
import { PdfReportService } from "../src/review-ui/pdf-report-service.js";
import { ESignatureService } from "../src/review-ui/esignature-service.js";
import { ClientPortalService } from "../src/review-ui/client-portal-service.js";
import { ClientFileService } from "../src/review-ui/client-file-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";

/**
 * Spec §3: a "high-sensitivity data tier for cooperating-witness/informant
 * information — access-restricted beyond standard matter-scoping."
 * AccessControl had the category and a per-assignment grant, but nothing
 * could be put in the tier, so every paralegal assigned to a matter read
 * all of it.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const cleared: Actor = { id: "p1", role: "paralegal" }; // granted the tier on m1
const assigned: Actor = { id: "p2", role: "paralegal" }; // assigned to m1, no grant
const client: Actor = { id: "c1", role: "client" };

async function pdfBase64(): Promise<string> {
  const doc = await PDFDocument.create();
  doc.addPage();
  return Buffer.from(await doc.save()).toString("base64");
}

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1", { highSensitivityGranted: true });
  accessControl.assignParalegal("p2", "m1");
  accessControl.grantClientAccess("c1", "m1");
  const store = new DocumentStore();
  const workProducts = new WorkProductStore();
  const matters = new MatterStore();
  matters.upsert("m1", { title: "State v. Ruiz" });
  const documents = new DocumentsService({ accessControl, store, auditLog });
  const drafting = new DraftingService({ accessControl, auditLog, module: criminalLawModule, store: workProducts });
  const cases = new CasesService({ accessControl, workProductStore: workProducts, documentStore: store });
  const search = new SearchService({
    accessControl,
    auditLog,
    matters,
    workProducts,
    documents: store,
    research: new ResearchLibrary(),
    billingHours: new BillingHoursStore(),
  });
  const timeline = new MatterTimelineService({ accessControl, workProducts, documents: store, matters });
  const pdfReports = new PdfReportService({
    documents,
    drafting,
    extractor: { extractText: async () => ({ text: "Debrief of CI-14, the cooperating witness.", pageCount: 1 }) },
    condenser: { condense: async (bytes: Buffer) => ({ data: bytes, originalBytes: bytes.length, condensedBytes: bytes.length }) },
  });
  const esignature = new ESignatureService({ store: new ESignatureStore(), accessControl, auditLog, documents: store, workProducts, baseUrl: "https://docket.example" });
  const portal = new ClientPortalService({ accessControl, matters, documents: store, auditLog });
  const clientFile = new ClientFileService({
    accessControl,
    auditLog,
    matters,
    workProducts,
    documents: store,
    research: new ResearchLibrary(),
    billing: new BillingHoursStore(),
    trust: new TrustLedger(),
  });
  const actions = (prefix: string) => auditLog.read("attorney").filter((e) => e.action.startsWith(prefix));
  return { auditLog, store, workProducts, documents, drafting, cases, search, timeline, pdfReports, esignature, portal, clientFile, actions };
}

async function withDebrief() {
  const built = setup();
  const debrief = built.documents.upload(cleared, "m1", {
    fileName: "CI-14 debrief.pdf",
    contentType: "application/pdf",
    content: await pdfBase64(),
    highSensitivity: true,
  });
  const ordinary = built.documents.upload(cleared, "m1", { fileName: "police report.pdf", contentType: "application/pdf", content: await pdfBase64() });
  return { ...built, debrief, ordinary };
}

describe("a document in the high-sensitivity tier", () => {
  it("is listed only to someone in the tier, and counted the same way", async () => {
    const { documents, cases, debrief } = await withDebrief();
    expect(documents.listMatterDocuments(attorney, "m1").map((d) => d.id)).toContain(debrief.id);
    expect(documents.listMatterDocuments(cleared, "m1").map((d) => d.id)).toContain(debrief.id);
    expect(documents.listMatterDocuments(assigned, "m1").map((d) => d.fileName)).toEqual(["police report.pdf"]);
    expect(cases.getCase(assigned, "m1")).toMatchObject({ documentCount: 1 });
    expect(cases.getCase(assigned, "m1").documents).toHaveLength(1);
    expect(cases.listCases(assigned)[0]).toMatchObject({ documentCount: 1 });
    expect(cases.getCase(cleared, "m1").documentCount).toBe(2);
  });

  it("refuses a direct request from outside the tier, on the record", async () => {
    const { documents, actions, debrief } = await withDebrief();
    expect(() => documents.getWithContent(assigned, "m1", debrief.id)).toThrow(AccessDeniedError);
    expect(() => documents.delete(assigned, "m1", debrief.id)).toThrow(AccessDeniedError);
    const denial = actions("access_denied").find((e) => e.detail?.includes("category=high_sensitivity"));
    expect(denial?.actor.id).toBe("p2");
    expect(documents.getWithContent(cleared, "m1", debrief.id).content).toBeTruthy();
  });

  it("isn't found by search or shown on the matter timeline outside the tier", async () => {
    const { search, timeline } = await withDebrief();
    expect(search.search(assigned, "debrief").hits).toHaveLength(0);
    expect(search.search(cleared, "debrief").hits.map((h) => h.title)).toEqual(["CI-14 debrief.pdf"]);
    const titles = (who: Actor) => timeline.timeline(who, "m1").items.map((i) => i.title).join(" | ");
    expect(titles(assigned)).not.toContain("CI-14");
    expect(titles(cleared)).toContain("CI-14");
  });

  it("never reaches the client, a signer or the client-file export", async () => {
    const { documents, portal, esignature, clientFile, debrief } = await withDebrief();
    expect(() => documents.setClientVisibility(attorney, "m1", debrief.id, true)).toThrow(HighSensitivityError);
    expect(portal.getMatter(client, "m1").documents).toHaveLength(0);
    await expect(
      esignature.send(attorney, {
        matterId: "m1",
        title: "Acknowledgement",
        sourceKind: "document",
        sourceId: debrief.id,
        signers: [{ name: "Someone Outside", email: "out@example.com" }],
      }),
    ).rejects.toThrow(/high sensitivity/);
    const bundle = clientFile.export(attorney, "m1");
    expect(bundle.documents.find((d) => d.id === debrief.id)!.content).toBeNull();
    expect(bundle.counts.withheldForHighSensitivity).toBe(1);
  });

  it("withdraws client sharing when marked, and only an attorney can unmark it — with a reason", async () => {
    const { documents, portal, actions, ordinary } = await withDebrief();
    documents.setClientVisibility(assigned, "m1", ordinary.id, true);
    expect(portal.getMatter(client, "m1").documents).toHaveLength(1);
    // Anyone on the matter may mark, even if it puts the file out of their own reach.
    expect(documents.setHighSensitivity(assigned, "m1", ordinary.id, true)).toMatchObject({ highSensitivity: true, visibleToClient: false });
    expect(portal.getMatter(client, "m1").documents).toHaveLength(0);
    expect(documents.listMatterDocuments(assigned, "m1")).toHaveLength(0);
    expect(() => documents.setHighSensitivity(cleared, "m1", ordinary.id, false, "not informant material")).toThrow(AccessDeniedError);
    expect(() => documents.setHighSensitivity(attorney, "m1", ordinary.id, false, " ")).toThrow(/say why/);
    expect(documents.setHighSensitivity(attorney, "m1", ordinary.id, false, "Marked by mistake").highSensitivity).toBe(false);
    expect(actions("document_high_sensitivity_").map((e) => e.action)).toEqual([
      "document_high_sensitivity_marked",
      "document_high_sensitivity_removed",
    ]);
  });

  it("passes the tier to a report drafted from it and to a condensed copy", async () => {
    const { pdfReports, drafting, debrief } = await withDebrief();
    const report = await pdfReports.draftReportFromDocument(cleared, "m1", debrief.id);
    expect(report.highSensitivity).toBe(true);
    const { condensedDocument } = await pdfReports.condenseDocument(cleared, "m1", debrief.id);
    expect(condensedDocument.highSensitivity).toBe(true);
    // Outside the tier, the source can't even be opened to draft from.
    await expect(pdfReports.draftReportFromDocument(assigned, "m1", debrief.id)).rejects.toThrow(AccessDeniedError);
    expect(drafting.listMatterWorkProduct(assigned, "m1")).toHaveLength(0);
  });
});

describe("a draft in the high-sensitivity tier", () => {
  it("is hidden from a paralegal outside it, everywhere drafts are read", () => {
    const { drafting, cases, search, timeline } = setup();
    const memo = drafting.draftFromTemplate(cleared, "m1", { templateId: "motion_to_suppress", content: "Proffer by the cooperating witness…", highSensitivity: true });
    expect(memo.highSensitivity).toBe(true);
    expect(drafting.listMatterWorkProduct(assigned, "m1")).toHaveLength(0);
    expect(() => drafting.get(assigned, "m1", memo.id)).toThrow(AccessDeniedError);
    expect(() => drafting.reviseDraft(assigned, "m1", memo.id, "rewritten")).toThrow(AccessDeniedError);
    expect(cases.getCase(assigned, "m1").workProductCount).toBe(0);
    expect(search.search(assigned, "proffer").hits).toHaveLength(0);
    expect(search.search(attorney, "proffer").hits).toHaveLength(1);
    expect(timeline.timeline(assigned, "m1").items.filter((i) => i.kind === "work_product")).toHaveLength(0);
    expect(drafting.get(cleared, "m1", memo.id).content).toContain("Proffer");
  });

  it("can be marked after drafting, one way, and is kept through a restart", () => {
    const { drafting, auditLog } = setup();
    const memo = drafting.draftFromTemplate(assigned, "m1", { templateId: "motion_to_suppress", content: "…" });
    expect(drafting.markHighSensitivity(assigned, "m1", memo.id).highSensitivity).toBe(true);
    expect(drafting.listMatterWorkProduct(assigned, "m1")).toHaveLength(0);
    const wp = new WorkProduct({ id: "wp-x", matterId: "m1", kind: "k", content: "…" }, auditLog);
    wp.markHighSensitivity(attorney, "test");
    expect(WorkProduct.fromSnapshot(JSON.parse(JSON.stringify(wp.toSnapshot())), auditLog).highSensitivity).toBe(true);
    const plain = new WorkProduct({ id: "wp-y", matterId: "m1", kind: "k", content: "…" }, auditLog);
    expect(plain.toSnapshot()).not.toHaveProperty("highSensitivity");
  });

  it("can't be sent for signature even once released", async () => {
    const { workProducts, esignature, auditLog } = setup();
    const wp = new WorkProduct({ id: "wp-r", matterId: "m1", kind: "engagement_letter", content: "…" }, auditLog);
    wp.markHighSensitivity(attorney, "test");
    wp.submitForReview(cleared);
    wp.approve(attorney);
    wp.release(attorney);
    workProducts.register(wp);
    await expect(
      esignature.send(attorney, { matterId: "m1", title: "Letter", sourceKind: "work_product", sourceId: "wp-r", signers: [{ name: "A B", email: "ab@example.com" }] }),
    ).rejects.toThrow(/high sensitivity/);
  });
});

describe("the tier on a state file", () => {
  it("keeps a marked file unshared and reads an older record as unmarked", () => {
    const store = new DocumentStore();
    const doc = store.upload({ matterId: "m1", fileName: "d.pdf", contentType: "application/pdf", content: "aGk=", uploadedBy: "p1", highSensitivity: true });
    const edited = DocumentStore.fromSnapshot([{ ...store.toSnapshot()[0]!, visibleToClient: true }]);
    expect(edited.get(doc.id)).toMatchObject({ highSensitivity: true, visibleToClient: false });
    const older = DocumentStore.fromSnapshot([{ ...store.toSnapshot()[0]!, highSensitivity: undefined as never }]);
    expect(older.get(doc.id)!.highSensitivity).toBe(false);
  });
});

describe("over HTTP", () => {
  let server: Server;
  let baseUrl: string;
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    const auth = new AuthService();
    auth.createUser({ username: "attorney1", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "cleared1", password: "correct-horse", role: "paralegal", actorId: "p1" });
    auth.createUser({ username: "assigned1", password: "correct-horse", role: "paralegal", actorId: "p2" });
    const built = setup();
    server = createReviewServer(new ReviewGateService(built.workProducts), auth, {
      documents: built.documents,
      drafting: built.drafting,
      auditLog: built.auditLog,
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const username of ["attorney1", "cleared1", "assigned1"]) {
      const res = await fetch(`${baseUrl}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "correct-horse" }),
      });
      cookies[username] = res.headers.get("set-cookie")!.split(";")[0]!;
    }
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const send = (method: string, path: string, who: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { "Content-Type": "application/json", cookie: cookies[who]! },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("restricts uploads and drafts, refuses sharing as a conflict, and takes the mark off only for an attorney", async () => {
    const uploaded = await (
      await send("POST", "/api/documents/matters/m1", "cleared1", { fileName: "CI-14.pdf", contentType: "application/pdf", content: await pdfBase64(), highSensitivity: true })
    ).json();
    expect(uploaded.highSensitivity).toBe(true);
    expect(await (await send("GET", "/api/documents/matters/m1", "assigned1")).json()).toEqual([]);
    expect((await send("GET", `/api/documents/matters/m1/${uploaded.id}`, "assigned1")).status).toBe(403);
    expect((await send("POST", `/api/documents/matters/m1/${uploaded.id}/client-visibility`, "attorney1", { visible: true })).status).toBe(409);
    expect((await send("POST", `/api/documents/matters/m1/${uploaded.id}/high-sensitivity`, "cleared1", { marked: false, reason: "x" })).status).toBe(403);
    expect((await send("POST", `/api/documents/matters/m1/${uploaded.id}/high-sensitivity`, "attorney1", { marked: false, reason: "Not informant material" })).status).toBe(200);
    expect(await (await send("GET", "/api/documents/matters/m1", "assigned1")).json()).toHaveLength(1);

    const draft = await (
      await send("POST", "/api/drafting/matters/m1/draft-template", "cleared1", { templateId: "motion_to_suppress", content: "Proffer…", highSensitivity: true })
    ).json();
    expect(draft.highSensitivity).toBe(true);
    expect(await (await send("GET", "/api/drafting/matters/m1", "assigned1")).json()).toEqual([]);
    const plain = await (await send("POST", "/api/drafting/matters/m1/draft-template", "assigned1", { templateId: "motion_to_suppress", content: "…" })).json();
    expect((await send("POST", `/api/drafting/matters/m1/work-products/${plain.id}/mark-high-sensitivity`, "assigned1", {})).status).toBe(200);
    expect(await (await send("GET", "/api/drafting/matters/m1", "assigned1")).json()).toEqual([]);
  });
});
