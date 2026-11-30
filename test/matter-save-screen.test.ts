import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { MatterStore, type MatterParty } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { AuthService } from "../src/core/auth.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import type { Actor } from "../src/core/types.js";
import { MattersService, partiesNewToRecord } from "../src/review-ui/matters-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * A party added to a matter after it was opened was screened by nobody
 * until the firm-wide audit next ran — the way a firm ends up on both
 * sides of someone. A save now screens whoever is new to the record.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const party = (name: string, role: MatterParty["role"], extra: Partial<MatterParty> = {}): MatterParty => ({
  name,
  role,
  note: undefined,
  email: undefined,
  phone: undefined,
  ...extra,
});

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  const matters = new MatterStore();
  matters.upsert("m1", { title: "State v. Ruiz", status: "open", parties: [party("Maria Ruiz", "client"), party("Acme Corp", "adverse")] });
  matters.upsert("m0", { title: "Okafor estate", status: "closed", parties: [party("Ben Okafor", "client")] });
  const service = new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl, auditLog });
  return { auditLog, matters, service };
}
const screens = (log: AuditLog) => log.read("attorney").filter((e) => e.action === "matter_new_parties_screened");

describe("which parties are new to a record", () => {
  it("counts a new name or a changed side, not the same person written another way, and never a related party", () => {
    const before = [party("Maria Ruiz", "client"), party("Dana Lee", "related")];
    expect(partiesNewToRecord(before, before)).toEqual([]);
    // Written as "Surname, First" this time: the same person.
    expect(partiesNewToRecord(before, [party("RUIZ, Maria", "client")])).toEqual([]);
    // A related party moved to the other side is new on that side.
    expect(partiesNewToRecord(before, [party("Dana Lee", "adverse")]).map((p) => p.name)).toEqual(["Dana Lee"]);
    expect(partiesNewToRecord(before, [party("Witness Wu", "related")])).toEqual([]);
    // Every party of a brand-new record, each once.
    expect(partiesNewToRecord(undefined, [party("Ann Fox", "client"), party("Ann Fox", "client"), party("Bo Diaz", "adverse")]).map((p) => p.name)).toEqual([
      "Ann Fox",
      "Bo Diaz",
    ]);
  });
});

describe("saving a matter record", () => {
  it("screens a newly added adverse party against every other matter, and says so without blocking the save", () => {
    const s = setup();
    const saved = s.service.upsert(attorney, "m2", { title: "Acme v. Ruiz", parties: [party("Acme Corp", "client"), party("Maria Ruiz", "adverse")] });
    expect(s.matters.get("m2")?.parties).toHaveLength(2); // saved regardless
    const screen = saved.newPartyScreen!;
    expect(screen.screened).toBe(2);
    expect(screen.requiresAttorneyReview).toBe(true);
    expect(screen.hits.every((h) => h.matterId !== "m2")).toBe(true); // never its own matter
    expect(screen.hits.find((h) => h.searchedName === "Maria Ruiz")).toMatchObject({ matterId: "m1", severity: "direct" });
    const entries = screens(s.auditLog);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.detail).toMatch(/^parties=2 hits=\d+ direct=[1-9]\d* formerClient=0 requiresAttorneyReview=true$/);
    // The names are in the save's own diff, not repeated in this entry.
    expect(entries[0]!.detail).not.toMatch(/Ruiz|Acme/);
  });

  it("screens only who is new: re-saving the same parties, or fixing a title, screens nobody", () => {
    const s = setup();
    s.service.upsert(attorney, "m2", { title: "Lee matter", parties: [party("Dana Lee", "client")] });
    expect(screens(s.auditLog)).toHaveLength(1);
    expect("newPartyScreen" in s.service.upsert(attorney, "m2", { title: "Lee matter (2026)" })).toBe(false);
    expect("newPartyScreen" in s.service.upsert(attorney, "m2", { parties: [party("Lee, Dana", "client")] })).toBe(false);
    expect(screens(s.auditLog)).toHaveLength(1);
    // Adding one more screens just that one, and a clean result says so.
    const next = s.service.upsert(attorney, "m2", { parties: [party("Dana Lee", "client"), party("Quinn Harlow", "adverse")] });
    expect(next.newPartyScreen).toEqual({ screened: 1, hits: [], requiresAttorneyReview: false });
  });

  it("reports a former client on the other side for an attorney to judge", () => {
    const s = setup();
    const saved = s.service.upsert(attorney, "m3", { title: "State v. Diaz", parties: [party("Bo Diaz", "client"), party("Ben Okafor", "adverse")] });
    expect(saved.newPartyScreen?.hits.find((h) => h.matterId === "m0")?.severity).toBe("former_client");
    expect(saved.newPartyScreen?.requiresAttorneyReview).toBe(true);
  });
});

describe("the Conflicts panel", () => {
  it("shows what the save screened under the form, and clears it when another record opens", () => {
    const html = readFileSync(new URL("../src/review-ui/public/index.html", import.meta.url), "utf8");
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(html).toContain('<div id="matterSaveScreen" aria-live="polite"></div>');
    // A later save that adds nobody keeps the warning on screen.
    expect(js).toContain("if (saved.newPartyScreen) renderNewPartyScreen(saved.newPartyScreen);");
    expect(js).toMatch(/async function loadMatterRecord\(\) \{\s*showError\(""\);\s*\/\/[^\n]*\n\s*renderNewPartyScreen\(undefined\);/);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("returns the screen with the saved record", async () => {
    const s = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { matters: s.service });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "ada", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const put = (body: object) =>
      fetch(`${base}/api/matters/m2`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    const first = await (await put({ title: "Acme v. Ruiz", parties: [{ name: "Maria Ruiz", role: "adverse" }] })).json();
    expect(first.newPartyScreen.requiresAttorneyReview).toBe(true);
    expect(first.newPartyScreen.hits[0].matterId).toBe("m1");
    const second = await (await put({ title: "Acme v. Ruiz (2026)" })).json();
    expect(second.newPartyScreen).toBeUndefined();
  });
});
