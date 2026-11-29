import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { MatterStore, withoutRestrictedMaterial } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { AuthService } from "../src/core/auth.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { SearchService } from "../src/review-ui/search-service.js";
import { ClientFileService } from "../src/review-ui/client-file-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import type { Actor } from "../src/core/types.js";

/**
 * The tier covered documents, drafts and party names, and CLAUDE.md named
 * what it didn't: "the rest of a matter record (its description and
 * notes)". The description is read and searched by everyone on the
 * matter, so cooperation details had nowhere to go. A matter now has
 * restricted notes, in the tier.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const cleared: Actor = { id: "p1", role: "paralegal" }; // m1, granted the tier
const assigned: Actor = { id: "p2", role: "paralegal" }; // m1, no grant
const NOTES = "CI-14 (J. Delgado) proffered 3 March; reach through Det. Moss only.";

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1", { highSensitivityGranted: true });
  accessControl.assignParalegal("p2", "m1");
  const matters = new MatterStore();
  matters.upsert("m1", {
    title: "State v. Ruiz",
    description: "Possession with intent; suppression motion pending.",
    restrictedNotes: NOTES,
    parties: [{ name: "Maria Ruiz", role: "client", note: undefined, email: undefined, phone: undefined }],
  });
  const service = new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl, auditLog });
  return { auditLog, accessControl, matters, service };
}

describe("the notes on the record", () => {
  it("are kept trimmed, survive a save that doesn't mention them, and only an empty string clears them", () => {
    const matters = new MatterStore();
    expect(matters.upsert("m1", { restrictedNotes: `  ${NOTES}\n` }).restrictedNotes).toBe(NOTES);
    // A client that doesn't know the field can't wipe it.
    expect(matters.upsert("m1", { title: "State v. Ruiz", description: "updated" }).restrictedNotes).toBe(NOTES);
    expect(MatterStore.fromSnapshot(matters.toSnapshot()).get("m1")!.restrictedNotes).toBe(NOTES);
    expect("restrictedNotes" in matters.upsert("m1", { restrictedNotes: "   " })).toBe(false);
    // A record without notes has no such key at all, so an old snapshot reads the same.
    expect("restrictedNotes" in new MatterStore().upsert("m2", { title: "x" })).toBe(false);
  });

  it("are held to the description's length, and must be text", () => {
    const matters = new MatterStore();
    expect(() => matters.upsert("m1", { restrictedNotes: "x".repeat(20_001) })).toThrow(/restricted notes can be at most 20,000 characters/);
    expect(() => matters.upsert("m1", { restrictedNotes: 42 as unknown as string })).toThrow();
  });

  it("are left out for anyone outside the tier, with the restricted parties, and nothing says so", () => {
    const { service } = setup();
    expect(service.get(attorney, "m1").restrictedNotes).toBe(NOTES);
    expect(service.get(cleared, "m1").restrictedNotes).toBe(NOTES);
    const seen = service.get(assigned, "m1");
    expect("restrictedNotes" in seen).toBe(false);
    expect(seen.description).toBe("Possession with intent; suppression motion pending.");
    expect(JSON.stringify(service.list(assigned))).not.toContain("Delgado");
    expect(JSON.stringify(service.list(cleared))).toContain("Delgado");
    expect(withoutRestrictedMaterial({ ...service.get(attorney, "m1") })).not.toHaveProperty("restrictedNotes");
  });

  it("say in the audit log that they changed, never what they say", () => {
    const { service, auditLog } = setup();
    service.upsert(attorney, "m1", { restrictedNotes: `${NOTES} Second proffer set for 9 April.` });
    service.upsert(attorney, "m1", { restrictedNotes: "" });
    const entries = auditLog.read("attorney").filter((e) => e.action === "matter_record_updated");
    const changes = entries.flatMap((e) => e.changes ?? []).filter((c) => c.field === "restrictedNotes");
    expect(changes).toHaveLength(2);
    expect(String(changes[0]!.to)).toMatch(/^\(restricted, 99 characters, [0-9a-f]{8}\)$/);
    expect(changes[1]!.to).toBeUndefined();
    expect(JSON.stringify(auditLog.read("attorney"))).not.toMatch(/Delgado|Moss|proffer/);
  });
});

describe("Search", () => {
  it("finds a matter by its restricted notes only for someone in the tier, and never shows them", () => {
    const s = setup();
    const search = new SearchService({
      accessControl: s.accessControl,
      auditLog: s.auditLog,
      matters: s.matters,
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      research: new ResearchLibrary(),
      billingHours: new BillingHoursStore(),
    });
    expect(search.search(attorney, "Delgado").hits.map((h) => h.id)).toEqual(["m1"]);
    expect(search.search(cleared, "Delgado").hits.map((h) => h.id)).toEqual(["m1"]);
    expect(search.search(assigned, "Delgado").hits).toEqual([]);
    expect(JSON.stringify(search.search(attorney, "Delgado"))).not.toMatch(/Moss|proffered/);
    // The ordinary description is still searched for everyone on the matter.
    expect(search.search(assigned, "suppression").hits.map((h) => h.id)).toEqual(["m1"]);
  });
});

describe("the client-file export", () => {
  it("leaves the restricted notes off the record that goes to the client, and counts them", () => {
    const s = setup();
    const exporter = new ClientFileService({
      accessControl: s.accessControl,
      auditLog: s.auditLog,
      matters: s.matters,
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      research: new ResearchLibrary(),
      billing: new BillingHoursStore(),
      trust: new TrustLedger(),
    });
    const bundle = exporter.export(attorney, "m1");
    expect(bundle.counts.restrictedNotesWithheld).toBe(1);
    expect(bundle.matter!.description).toBe("Possession with intent; suppression motion pending.");
    expect(JSON.stringify(bundle)).not.toMatch(/Delgado|Moss|CI-14/);
    expect(s.matters.get("m1")!.restrictedNotes).toBe(NOTES);
  });
});

describe("the matter form", () => {
  it("has its own box, loaded from the record and sent with every save", () => {
    const html = readFileSync(new URL("../src/review-ui/public/index.html", import.meta.url), "utf8");
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(html).toMatch(/<textarea id="matterRestrictedNotes" maxlength="20000"/);
    expect(js).toMatch(/getElementById\("matterRestrictedNotes"\)\.value = matter\.restrictedNotes \|\| ""/);
    expect(js).toMatch(/restrictedNotes: document\.getElementById\("matterRestrictedNotes"\)\.value\.trim\(\)/);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("serves the notes to the tier, keeps them through a save without them, and clears them on an empty one", async () => {
    const { service } = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "pia", password: "correct-horse", role: "paralegal", actorId: "p1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p2" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { matters: service });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (username: string) =>
      (
        await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!;
    const ada = await cookie("ada");
    const pia = await cookie("pia");
    const pat = await cookie("pat");
    const record = async (c: string) => (await (await fetch(`${base}/api/matters/m1`, { headers: { Cookie: c } })).json()) as { restrictedNotes?: string };
    expect((await record(pia)).restrictedNotes).toBe(NOTES);
    expect(await (await fetch(`${base}/api/matters/m1`, { headers: { Cookie: pat } })).text()).not.toContain("Delgado");

    const put = (c: string, body: object) =>
      fetch(`${base}/api/matters/m1`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: c }, body: JSON.stringify(body) });
    expect((await put(pia, { restrictedNotes: "" })).status).toBe(403); // editing a record is attorney-only
    expect((await put(ada, { title: "State v. Ruiz (2026)" })).status).toBe(200);
    expect((await record(ada)).restrictedNotes).toBe(NOTES);
    expect((await put(ada, { restrictedNotes: "x".repeat(20_001) })).status).toBe(400);
    expect((await put(ada, { restrictedNotes: "" })).status).toBe(200);
    expect((await record(ada)).restrictedNotes).toBeUndefined();
  });
});
