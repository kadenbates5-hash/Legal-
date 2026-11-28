import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { PDFDocument } from "pdf-lib";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { DocumentStore } from "../src/core/document-store.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { MatterStore } from "../src/core/matters.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { ESignatureStore } from "../src/core/esignature.js";
import { AuthService } from "../src/core/auth.js";
import { PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG, ProtectiveOrderError } from "../src/core/protective-order.js";
import { DocumentsService } from "../src/review-ui/documents-service.js";
import { DraftingService } from "../src/review-ui/drafting-service.js";
import { PdfReportService } from "../src/review-ui/pdf-report-service.js";
import { ESignatureService } from "../src/review-ui/esignature-service.js";
import { ClientPortalService } from "../src/review-ui/client-portal-service.js";
import { ClientFileService } from "../src/review-ui/client-file-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import { criminalLawModule, PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG as MODULE_FLAG } from "../src/modules/criminal-law/index.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";

/**
 * Spec §3: "documents carry a metadata tag (e.g. 'protective order — no
 * distribution') that the system checks before any drafting, copying, or
 * sharing action." Drafts had the flag; uploaded files — where discovery
 * actually arrives — had nothing, so a production covered by an order
 * could be shared with the client portal or emailed out for signature.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const client: Actor = { id: "c1", role: "client" };

async function pdfBase64(): Promise<string> {
  const doc = await PDFDocument.create();
  doc.addPage();
  return Buffer.from(await doc.save()).toString("base64");
}

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1");
  accessControl.grantClientAccess("c1", "m1");
  const store = new DocumentStore();
  const workProducts = new WorkProductStore();
  const matters = new MatterStore();
  matters.upsert("m1", { title: "State v. Ruiz" });
  const documents = new DocumentsService({ accessControl, store, auditLog });
  const drafting = new DraftingService({ accessControl, auditLog, module: criminalLawModule, store: workProducts });
  const pdfReports = new PdfReportService({
    documents,
    drafting,
    extractor: { extractText: async () => ({ text: "Witness statement, produced under the protective order.", pageCount: 1 }) },
    condenser: { condense: async (bytes: Buffer) => ({ data: bytes, originalBytes: bytes.length, condensedBytes: bytes.length }) },
  });
  const esignature = new ESignatureService({
    store: new ESignatureStore(),
    accessControl,
    auditLog,
    documents: store,
    workProducts,
    baseUrl: "https://docket.example",
  });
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
  const actions = (p: string) => auditLog.read("attorney").filter((e) => e.action.startsWith(p)).map((e) => e.action);
  return { auditLog, store, documents, pdfReports, esignature, portal, clientFile, workProducts, actions };
}

describe("a document marked as protective-order material", () => {
  it("is one flag, shared by core and the criminal-law module", () => {
    expect(MODULE_FLAG).toBe(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG);
  });

  it("can't be shared with the client, and marking it withdraws sharing already in place", async () => {
    const { documents, portal, actions } = setup();
    const doc = documents.upload(paralegal, "m1", { fileName: "production-001.pdf", contentType: "application/pdf", content: await pdfBase64() });
    documents.setClientVisibility(paralegal, "m1", doc.id, true);
    expect(portal.getMatter(client, "m1").documents).toHaveLength(1);

    const marked = documents.setProtectiveOrder(paralegal, "m1", doc.id, true, "Stipulated PO ¶4 — attorneys' eyes only");
    expect(marked).toMatchObject({ protectiveOrder: true, visibleToClient: false, protectiveOrderNote: "Stipulated PO ¶4 — attorneys' eyes only" });
    expect(portal.getMatter(client, "m1").documents).toHaveLength(0);
    expect(() => portal.getDocument(client, "m1", doc.id)).toThrow(/no document/);
    expect(() => documents.setClientVisibility(attorney, "m1", doc.id, true)).toThrow(ProtectiveOrderError);
    expect(actions("document_")).toEqual(
      expect.arrayContaining(["document_shared_with_client", "document_protective_order_marked", "document_unshared_with_client"]),
    );
  });

  it("can be marked at upload, and only an attorney can take the mark off — with a reason", async () => {
    const { documents, actions } = setup();
    const doc = documents.upload(paralegal, "m1", {
      fileName: "production-002.pdf",
      contentType: "application/pdf",
      content: await pdfBase64(),
      protectiveOrder: true,
    });
    expect(doc.protectiveOrder).toBe(true);
    expect(() => documents.setProtectiveOrder(paralegal, "m1", doc.id, false, "order vacated")).toThrow(AccessDeniedError);
    expect(() => documents.setProtectiveOrder(attorney, "m1", doc.id, false, "  ")).toThrow(/say why/);
    const unmarked = documents.setProtectiveOrder(attorney, "m1", doc.id, false, "Order vacated 2026-11-20");
    expect(unmarked.protectiveOrder).toBe(false);
    expect(unmarked.protectiveOrderNote).toBeUndefined();
    expect(actions("document_protective_order_removed")).toHaveLength(1);
    documents.setClientVisibility(attorney, "m1", doc.id, true); // now allowed
  });

  it("can't be sent out for signature", async () => {
    const { documents, esignature } = setup();
    const doc = documents.upload(paralegal, "m1", {
      fileName: "production-003.pdf",
      contentType: "application/pdf",
      content: await pdfBase64(),
      protectiveOrder: true,
    });
    await expect(
      esignature.send(paralegal, {
        matterId: "m1",
        title: "Acknowledgement",
        sourceKind: "document",
        sourceId: doc.id,
        signers: [{ name: "Opposing Counsel", email: "oc@example.com" }],
      }),
    ).rejects.toThrow(/protective-order material, so it can't be sent out for signature/);
  });

  it("passes its mark to a report drafted from it and to a condensed copy", async () => {
    const { documents, pdfReports } = setup();
    const doc = documents.upload(paralegal, "m1", {
      fileName: "production-004.pdf",
      contentType: "application/pdf",
      content: await pdfBase64(),
      protectiveOrder: true,
      protectiveOrderNote: "PO entered 2026-10-02",
    });
    const report = await pdfReports.draftReportFromDocument(paralegal, "m1", doc.id);
    expect(report.flags).toContain(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG);
    expect(report.content).toContain("protective-order material — no distribution");

    const { condensedDocument } = await pdfReports.condenseDocument(paralegal, "m1", doc.id);
    expect(condensedDocument).toMatchObject({ protectiveOrder: true, protectiveOrderNote: "PO entered 2026-10-02" });

    const plain = documents.upload(paralegal, "m1", { fileName: "letter.pdf", contentType: "application/pdf", content: await pdfBase64() });
    expect((await pdfReports.draftReportFromDocument(paralegal, "m1", plain.id)).flags).not.toContain(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG);
  });

  it("is left out of the client-file export, and so is a draft still carrying the flag", async () => {
    const { documents, clientFile, pdfReports } = setup();
    const doc = documents.upload(paralegal, "m1", {
      fileName: "production-005.pdf",
      contentType: "application/pdf",
      content: await pdfBase64(),
      protectiveOrder: true,
    });
    documents.upload(paralegal, "m1", { fileName: "engagement.pdf", contentType: "application/pdf", content: await pdfBase64() });
    await pdfReports.draftReportFromDocument(paralegal, "m1", doc.id);

    const bundle = clientFile.export(attorney, "m1");
    const exported = bundle.documents.find((d) => d.id === doc.id)!;
    expect(exported.content).toBeNull();
    expect(exported.withheld).toMatch(/protective order/);
    expect(bundle.documents.find((d) => d.fileName === "engagement.pdf")!.content).not.toBeNull();
    expect(bundle.workProducts[0]!.content).toBeNull();
    expect(bundle.counts.withheldForProtectiveOrder).toBe(2);
    expect(bundle.notice).toMatch(/protective-order/);
  });

  it("survives a restart, and a state file can't have a marked file shared", () => {
    const store = new DocumentStore();
    const doc = store.upload({ matterId: "m1", fileName: "p.pdf", contentType: "application/pdf", content: "aGk=", uploadedBy: "p1", protectiveOrder: true });
    const reloaded = DocumentStore.fromSnapshot(JSON.parse(JSON.stringify(store.toSnapshot())));
    expect(reloaded.get(doc.id)).toMatchObject({ protectiveOrder: true, visibleToClient: false });
    const edited = DocumentStore.fromSnapshot([{ ...store.toSnapshot()[0]!, visibleToClient: true }]);
    expect(edited.get(doc.id)!.visibleToClient).toBe(false);
    const older = DocumentStore.fromSnapshot([{ ...store.toSnapshot()[0]!, protectiveOrder: undefined as never }]);
    expect(older.get(doc.id)!.protectiveOrder).toBe(false);
  });

  it("keeps its note to one line of at most 500 characters", () => {
    const store = new DocumentStore();
    expect(() =>
      store.upload({ matterId: "m1", fileName: "p.pdf", contentType: "application/pdf", content: "aGk=", uploadedBy: "p1", protectiveOrder: true, protectiveOrderNote: "x".repeat(501) }),
    ).toThrow(/at most 500/);
    const doc = store.upload({ matterId: "m1", fileName: "p.pdf", contentType: "application/pdf", content: "aGk=", uploadedBy: "p1", protectiveOrder: true, protectiveOrderNote: " PO\n¶4 " });
    expect(doc.protectiveOrderNote).toBe("PO ¶4");
  });
});

describe("over HTTP", () => {
  let server: Server;
  let baseUrl: string;
  const cookies: Record<string, string> = {};

  beforeEach(async () => {
    const auth = new AuthService();
    auth.createUser({ username: "attorney1", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "paralegal1", password: "correct-horse", role: "paralegal", actorId: "p1" });
    const built = setup();
    server = createReviewServer(new ReviewGateService(built.workProducts), auth, { documents: built.documents, auditLog: built.auditLog });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const username of ["attorney1", "paralegal1"]) {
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

  it("marks at upload, refuses sharing as a conflict, and takes the mark off only for an attorney", async () => {
    const uploaded = await (
      await send("POST", "/api/documents/matters/m1", "paralegal1", {
        fileName: "production.pdf",
        contentType: "application/pdf",
        content: await pdfBase64(),
        protectiveOrder: true,
        protectiveOrderNote: "Stipulated PO",
      })
    ).json();
    expect(uploaded).toMatchObject({ protectiveOrder: true, protectiveOrderNote: "Stipulated PO" });

    const share = await send("POST", `/api/documents/matters/m1/${uploaded.id}/client-visibility`, "paralegal1", { visible: true });
    expect(share.status).toBe(409);
    expect((await share.json()).error).toMatch(/can't be shared with the client/);

    expect((await send("POST", `/api/documents/matters/m1/${uploaded.id}/protective-order`, "paralegal1", { marked: false, note: "vacated" })).status).toBe(403);
    expect((await send("POST", `/api/documents/matters/m1/${uploaded.id}/protective-order`, "attorney1", { marked: "no" })).status).toBe(400);
    const removed = await send("POST", `/api/documents/matters/m1/${uploaded.id}/protective-order`, "attorney1", { marked: false, note: "Order vacated" });
    expect(removed.status).toBe(200);
    expect((await removed.json()).protectiveOrder).toBe(false);
    const listed = await (await send("GET", "/api/documents/matters/m1", "paralegal1")).json();
    expect(listed[0].protectiveOrder).toBe(false);
  });
});
