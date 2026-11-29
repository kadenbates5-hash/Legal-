import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { ESignatureService, SIGNATURE_ON_HOLD_MESSAGE } from "../src/review-ui/esignature-service.js";
import { ESignatureStore, EsignatureError, envelopeSourceMarks } from "../src/core/esignature.js";
import { DocumentStore } from "../src/core/document-store.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { WorkProduct } from "../src/core/review-gate.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";
import { MatterTimelineService } from "../src/review-ui/matter-timeline-service.js";
import { DocumentsService } from "../src/review-ui/documents-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const tierParalegal: Actor = { id: "p2", role: "paralegal" };

const PDF = await (async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  return Buffer.from(await doc.save()).toString("base64");
})();

function env() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1");
  accessControl.assignParalegal("p2", "m1", { highSensitivityGranted: true });
  const documents = new DocumentStore();
  const workProducts = new WorkProductStore();
  const store = new ESignatureStore();
  const esignature = new ESignatureService({ store, accessControl, auditLog, documents, workProducts, baseUrl: "https://docket.example.com" });
  return { auditLog, accessControl, documents, workProducts, store, esignature };
}

async function sendFile(e: ReturnType<typeof env>, fileName = "Proffer — J. Ruiz.pdf") {
  const doc = e.documents.upload({ matterId: "m1", fileName, contentType: "application/pdf", content: PDF, uploadedBy: "p1" });
  const sent = await e.esignature.send(paralegal, {
    matterId: "m1",
    title: "",
    sourceKind: "document",
    sourceId: doc.id,
    signers: [
      { name: "Jane Doe", email: "jane@example.com" },
      { name: "Sam Roe", email: "sam@example.com" },
    ],
  });
  const tokens = Object.values(sent.signingUrls).map((u) => new URL(u).searchParams.get("token")!);
  return { doc, envelope: sent.envelope, tokens };
}

const refusals = (log: AuditLog) => log.read("attorney").filter((e) => e.action === "esignature_on_hold_refused");

describe("a request whose file is marked after it was sent", () => {
  it("is held: the signer can't open or sign it, isn't told why, and every attempt is on the record", async () => {
    const e = env();
    const { doc, tokens } = await sendFile(e);
    e.documents.setProtectiveOrder(doc.id, true, "Stipulated PO, attorneys' eyes only");

    const status = e.esignature.getForSigner(tokens[0]!);
    expect(status).toMatchObject({ onHold: true, title: "Signature request", signerName: "Jane Doe" });
    expect(() => e.esignature.getDocumentForSigner(tokens[0]!)).toThrow(SIGNATURE_ON_HOLD_MESSAGE);
    await expect(e.esignature.sign(tokens[0]!, { signatureText: "Jane Doe" })).rejects.toThrow(EsignatureError);
    expect(SIGNATURE_ON_HOLD_MESSAGE).not.toMatch(/protective|sensitiv|restricted/i);

    const refused = refusals(e.auditLog);
    expect(refused).toHaveLength(2);
    expect(refused[0]!.detail).toMatch(/tried to open the document; held because the source is marked protective order/);
    expect(refused[1]!.detail).toMatch(/tried to sign/);

    // Still pending: nothing was signed.
    expect(e.esignature.listByMatter(attorney, "m1")[0]).toMatchObject({ status: "sent", onHold: ["protective_order"] });
  });

  it("can still be declined while held", async () => {
    const e = env();
    const { doc, tokens } = await sendFile(e);
    e.documents.setHighSensitivity(doc.id, true);
    e.esignature.decline(tokens[1]!, "not mine to sign");
    expect(e.esignature.listByMatter(attorney, "m1")[0]!.status).toBe("declined");
  });

  it("goes on once an attorney removes the mark", async () => {
    const e = env();
    const { doc, tokens } = await sendFile(e);
    e.documents.setProtectiveOrder(doc.id, true);
    expect(e.esignature.getForSigner(tokens[0]!).onHold).toBe(true);
    e.documents.setProtectiveOrder(doc.id, false);
    expect(e.esignature.getForSigner(tokens[0]!).onHold).toBeUndefined();
    expect(e.esignature.getDocumentForSigner(tokens[0]!).length).toBeGreaterThan(0);
    await e.esignature.sign(tokens[0]!, { signatureText: "Jane Doe" });
    expect(e.esignature.listByMatter(attorney, "m1")[0]!.onHold).toBeUndefined();
  });

  it("holds a request made from a released draft that is marked high sensitivity afterwards", async () => {
    const e = env();
    const wp = new WorkProduct({ id: "wp_1", matterId: "m1", kind: "engagement_letter", content: "Dear client" }, e.auditLog);
    wp.submitForReview(paralegal);
    wp.approve(attorney);
    wp.release(attorney);
    e.workProducts.register(wp);
    const sent = await e.esignature.send(attorney, { matterId: "m1", title: "Engagement", sourceKind: "work_product", sourceId: "wp_1", signers: [{ name: "Jane", email: "jane@example.com" }] });
    const token = new URL(Object.values(sent.signingUrls)[0]!).searchParams.get("token")!;
    wp.markHighSensitivity(attorney, "the client is cooperating");
    expect(envelopeSourceMarks(sent.envelope, { documents: e.documents, workProducts: e.workProducts })).toEqual({ highSensitivity: true, protectiveOrder: false });
    expect(() => e.esignature.getDocumentForSigner(token)).toThrow(SIGNATURE_ON_HOLD_MESSAGE);
  });

  it("isn't held once it's no longer pending", async () => {
    const e = env();
    const { doc, tokens } = await sendFile(e);
    for (const t of tokens) await e.esignature.sign(t, { signatureText: "Signed" });
    e.documents.setProtectiveOrder(doc.id, true);
    expect(e.esignature.listByMatter(attorney, "m1")[0]).toMatchObject({ status: "completed" });
    expect(e.esignature.listByMatter(attorney, "m1")[0]!.onHold).toBeUndefined();
  });
});

describe("the high-sensitivity tier reaches signature requests", () => {
  it("leaves the request out for a paralegal outside the tier, refuses it by id (audited), and keeps the signed copy from them", async () => {
    const e = env();
    const { doc, envelope, tokens } = await sendFile(e);
    for (const t of tokens) await e.esignature.sign(t, { signatureText: "Signed" });
    e.documents.setHighSensitivity(doc.id, true);

    expect(e.esignature.listByMatter(paralegal, "m1")).toEqual([]);
    expect(() => e.esignature.get(paralegal, "m1", envelope.id)).toThrow(AccessDeniedError);
    await expect(e.esignature.downloadFinal(paralegal, "m1", envelope.id)).rejects.toThrow(AccessDeniedError);
    expect(
      e.auditLog.read("attorney").some((x) => x.action === "access_denied" && x.actor.id === "p1" && x.detail.includes("high_sensitivity")),
    ).toBe(true);

    // In the tier, and attorneys, see it as before.
    expect(e.esignature.listByMatter(tierParalegal, "m1").map((x) => x.id)).toEqual([envelope.id]);
    expect((await e.esignature.downloadFinal(attorney, "m1", envelope.id)).data.length).toBeGreaterThan(0);
  });

  it("is left off the matter timeline for someone outside the tier", async () => {
    const e = env();
    const { doc } = await sendFile(e, "Debrief notes.pdf");
    e.documents.setHighSensitivity(doc.id, true);
    const timeline = new MatterTimelineService({ accessControl: e.accessControl, workProducts: e.workProducts, documents: e.documents, signatures: e.store });
    const titles = (actor: Actor) => timeline.timeline(actor, "m1").items.map((i) => i.title).join("\n");
    expect(titles(paralegal)).not.toContain("Debrief");
    expect(titles(tierParalegal)).toContain("Sent for signature: Debrief notes.pdf");
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("says how many requests a mark put on hold, and the signer's link answers 409", async () => {
    const e = env();
    const auth = new AuthService();
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, {
      esignature: e.esignature,
      documents: new DocumentsService({ accessControl: e.accessControl, store: e.documents, auditLog: e.auditLog }),
      auditLog: e.auditLog,
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "pat", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const { doc, tokens } = await sendFile(e);

    const marked = await fetch(`${base}/api/documents/matters/m1/${doc.id}/protective-order`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ marked: true }),
    });
    expect(marked.status).toBe(200);
    expect(await marked.json()).toMatchObject({ id: doc.id, protectiveOrder: true, signatureRequestsOnHold: 1 });

    const status = await fetch(`${base}/api/sign/${tokens[0]}`);
    expect(await status.json()).toMatchObject({ onHold: true, title: "Signature request" });
    const pdf = await fetch(`${base}/api/sign/${tokens[0]}/document`);
    expect(pdf.status).toBe(409);
    expect((await pdf.json()).error).toBe(SIGNATURE_ON_HOLD_MESSAGE);
    const sign = await fetch(`${base}/api/sign/${tokens[0]}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signatureText: "Jane Doe" }) });
    expect(sign.status).toBe(409);
  });
});

/**
 * A hold only showed on the Signatures panel, opened one matter at a
 * time, so a request stuck on hold waited until someone happened to look,
 * with the signer outside the firm holding a link that wouldn't open.
 * Home's "Needs your attention" lists them, from one list across matters
 * that leaves out what the viewer can't reach.
 */
describe("the list of requests on hold, across matters", () => {
  async function onTwoMatters() {
    const e = env();
    e.accessControl.assignParalegal("p3", "m2");
    const first = await sendFile(e, "Plea offer.pdf");
    const second = await sendFile(e, "Proffer — J. Ruiz.pdf");
    const third = await sendFile(e, "Engagement letter.pdf"); // stays pending, never marked
    const other = e.documents.upload({ matterId: "m2", fileName: "Discovery index.pdf", contentType: "application/pdf", content: PDF, uploadedBy: "a1" });
    const otherSent = await e.esignature.send(attorney, {
      matterId: "m2",
      title: "",
      sourceKind: "document",
      sourceId: other.id,
      signers: [{ name: "Lee Park", email: "lee@example.com" }],
    });
    e.documents.setProtectiveOrder(first.doc.id, true);
    e.documents.setHighSensitivity(second.doc.id, true);
    e.documents.setProtectiveOrder(other.id, true);
    return { e, first, second, third, otherSent };
  }

  it("lists only pending requests that are held, oldest first, and only on matters the caller can reach", async () => {
    const { e, first, second, otherSent } = await onTwoMatters();
    const ids = (a: Actor) => e.esignature.listOnHold(a).map((x) => x.id);
    expect(ids(attorney)).toEqual([first.envelope.id, second.envelope.id, otherSent.envelope.id]);
    expect(e.esignature.listOnHold(attorney)[1]!.onHold).toEqual(["high_sensitivity"]);
    // The paralegal on m1 without the tier: the protective-order hold only.
    expect(ids(paralegal)).toEqual([first.envelope.id]);
    expect(ids(tierParalegal)).toEqual([first.envelope.id, second.envelope.id]);
    expect(ids({ id: "p3", role: "paralegal" })).toEqual([otherSent.envelope.id]);
    // Reading the list writes no denials, though most rows were out of reach.
    const before = e.auditLog.read("attorney").length;
    e.esignature.listOnHold(paralegal);
    expect(e.auditLog.read("attorney")).toHaveLength(before);
    expect(() => e.esignature.listOnHold({ id: "r1", role: "receptionist" })).toThrow(AccessDeniedError);
    expect(() => e.esignature.listOnHold({ id: "c1", role: "client" })).toThrow(AccessDeniedError);
  });

  it("drops a request once it's voided, or once the mark comes off", async () => {
    const { e, first, second } = await onTwoMatters();
    e.esignature.void(attorney, "m1", first.envelope.id, "file is under a protective order");
    e.documents.setHighSensitivity(second.doc.id, false);
    expect(e.esignature.listOnHold(attorney).map((x) => x.matterId)).toEqual(["m2"]);
  });

  it("is served at /api/esignature/on-hold, and Home reads it only where e-signature is set up", async () => {
    const { e, first } = await onTwoMatters();
    const auth = new AuthService();
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    auth.createUser({ username: "rita", password: "correct-horse", role: "receptionist", actorId: "r1" });
    const server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { esignature: e.esignature, auditLog: e.auditLog });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const cookie = async (username: string) =>
        (await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })).headers
          .get("set-cookie")!
          .split(";")[0]!;
      const held = await fetch(`${base}/api/esignature/on-hold`, { headers: { Cookie: await cookie("pat") } });
      expect(held.status).toBe(200);
      expect(((await held.json()) as { id: string }[]).map((x) => x.id)).toEqual([first.envelope.id]);
      expect((await fetch(`${base}/api/esignature/on-hold`, { headers: { Cookie: await cookie("rita") } })).status).toBe(403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(js).toMatch(/capabilities\?\.esignature === false \? null : tryApi\("\/api\/esignature\/on-hold"\)/);
    expect(js).toMatch(/openMatterIn\("signatures", e\.matterId\)/);
  });
});
