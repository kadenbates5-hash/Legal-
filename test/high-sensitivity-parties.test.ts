import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { MatterStore, type MatterParty } from "../src/core/matters.js";
import { ConflictChecker, RESTRICTED_PARTY_NAME } from "../src/core/conflicts.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { BillingHoursStore } from "../src/core/billing-hours.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { BookingRequestStore } from "../src/core/booking-requests.js";
import { SchedulingService } from "../src/core/scheduling.js";
import { AuthService } from "../src/core/auth.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { SearchService } from "../src/review-ui/search-service.js";
import { ClientFileService } from "../src/review-ui/client-file-service.js";
import { BookingService } from "../src/review-ui/booking-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import type { FirmConfig } from "../src/config/firm-config.js";
import type { Actor } from "../src/core/types.js";

/**
 * The high-sensitivity tier covered documents and drafts, and CLAUDE.md
 * said what it didn't: "A party list naming the informant is still read by
 * everyone assigned to the matter." It was also read by anyone who ran a
 * conflicts check on the name, by the receptionist working the online
 * booking queue, and by Search. Now a party can be in the tier too.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const cleared: Actor = { id: "p1", role: "paralegal" }; // m1, granted the tier
const assigned: Actor = { id: "p2", role: "paralegal" }; // m1, no grant
const elsewhere: Actor = { id: "p3", role: "paralegal" }; // another matter
const receptionist: Actor = { id: "r1", role: "receptionist" };

const PARTIES: MatterParty[] = [
  { name: "Maria Ruiz", role: "client", note: undefined, email: "maria@example.com", phone: undefined },
  { name: "The State", role: "adverse", note: undefined, email: undefined, phone: undefined },
  { name: "Dana Cole", role: "related", note: "co-defendant", email: undefined, phone: undefined },
  { name: "Juan Delgado", role: "related", note: "CI-14, cooperating since March", email: undefined, phone: "+15550001414", highSensitivity: true },
  { name: "Rafael Ortiz", role: "adverse", note: "cooperating co-defendant", email: undefined, phone: undefined, highSensitivity: true },
];

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1", { highSensitivityGranted: true });
  accessControl.assignParalegal("p2", "m1");
  accessControl.assignParalegal("p3", "m2");
  const matters = new MatterStore();
  matters.upsert("m1", { title: "State v. Ruiz", parties: PARTIES });
  matters.upsert("m2", { title: "State v. Okafor", parties: [{ name: "Chidi Okafor", role: "client", note: undefined, email: undefined, phone: undefined }] });
  const checker = new ConflictChecker(matters);
  const service = new MattersService({ store: matters, checker, accessControl, auditLog });
  return { auditLog, accessControl, matters, checker, service };
}

describe("a party in the tier", () => {
  it("is kept with its mark, and anything else a request carried is dropped", () => {
    const matters = new MatterStore();
    const record = matters.upsert("m1", {
      parties: [
        { name: "Juan Delgado", role: "related", highSensitivity: true, padding: "x".repeat(10_000) } as unknown as MatterParty,
        { name: "Dana Cole", role: "related", highSensitivity: "yes" } as unknown as MatterParty,
      ],
    });
    expect(record.parties[0]).toEqual({ name: "Juan Delgado", role: "related", note: undefined, email: undefined, phone: undefined, highSensitivity: true });
    // Only `true` marks a party; a string isn't read as one.
    expect(record.parties[1]!.highSensitivity).toBeUndefined();
    expect(MatterStore.fromSnapshot(matters.toSnapshot()).get("m1")!.parties[0]!.highSensitivity).toBe(true);
  });

  it("can't be the client", () => {
    expect(() =>
      new MatterStore().upsert("m1", { parties: [{ name: "Maria Ruiz", role: "client", note: undefined, email: undefined, phone: undefined, highSensitivity: true }] }),
    ).toThrow(/a client can't be in the high-sensitivity tier/);
  });
});

describe("the matter record", () => {
  it("leaves restricted parties out for anyone outside the tier, without saying so", () => {
    const { service } = setup();
    const names = (a: Actor) => service.get(a, "m1").parties.map((p) => p.name);
    expect(names(attorney)).toContain("Juan Delgado");
    expect(names(cleared)).toEqual(expect.arrayContaining(["Juan Delgado", "Rafael Ortiz"]));
    expect(names(assigned)).toEqual(["Maria Ruiz", "The State", "Dana Cole"]);
    const seen = JSON.stringify([service.get(assigned, "m1"), service.list(assigned)]);
    for (const leak of ["Delgado", "Ortiz", "CI-14", "+15550001414", "highSensitivity", "restricted"]) expect(seen).not.toContain(leak);
  });

  it("keeps the mark unless an edit takes it off, and records taking it off in the diff", () => {
    const { service, auditLog, matters } = setup();
    // A save that doesn't mention the mark (an older client, a script) keeps it.
    const unmentioned = PARTIES.map(({ highSensitivity: _h, ...p }) => p);
    service.upsert(attorney, "m1", { title: "State v. Ruiz", parties: unmentioned });
    expect(matters.get("m1")!.parties.filter((p) => p.highSensitivity).map((p) => p.name)).toEqual(["Juan Delgado", "Rafael Ortiz"]);
    expect(auditLog.read("attorney").at(-1)!.changes).toBeUndefined();

    // Saying false is how it comes off, and the diff says so.
    service.upsert(attorney, "m1", { parties: unmentioned.map((p) => (p.name === "Juan Delgado" ? { ...p, highSensitivity: false } : p)) });
    const entry = auditLog.read("attorney").at(-1)!;
    expect(entry.action).toBe("matter_record_updated");
    expect(entry.changes).toEqual([{ field: "highSensitivityParties", from: "Juan Delgado, Rafael Ortiz", to: "Rafael Ortiz" }]);
  });
});

describe("a conflicts check", () => {
  it("still finds a restricted party, and only says who to someone in the tier", () => {
    const { service, auditLog } = setup();
    const check = (a: Actor) => service.checkConflicts(a, { names: ["Rafael Ortiz"], roleByName: { "Rafael Ortiz": "client" } });

    // A conflict doesn't stop at the tier: everyone gets the hit, and it still needs an attorney.
    for (const a of [attorney, cleared, assigned, elsewhere]) {
      const result = check(a);
      expect(result.requiresAttorneyReview).toBe(true);
      expect(result.hits).toHaveLength(1);
      expect(result.hits[0]).toMatchObject({ matterId: "m1", severity: "direct", restricted: true });
    }
    expect(check(attorney).hits[0]!.matchedName).toBe("Rafael Ortiz");
    expect(check(cleared).hits[0]!.matchedParty.note).toBe("cooperating co-defendant");

    for (const a of [assigned, elsewhere]) {
      const hit = check(a).hits[0]!;
      expect(hit.matchedName).toBe(RESTRICTED_PARTY_NAME);
      expect(hit.matchedParty).toEqual({ name: RESTRICTED_PARTY_NAME, role: "adverse", note: undefined, email: undefined, phone: undefined, highSensitivity: true });
      expect(hit.explanation).toMatch(/high-sensitivity tier.*ask one to review/);
      expect(JSON.stringify(hit)).not.toContain("cooperating co-defendant");
    }
    expect(auditLog.read("attorney").at(-1)!.detail).toMatch(/hits=1 requiresAttorneyReview=true restricted=1$/);
  });

  it("doesn't give away the recorded spelling when the searched name only partly matches", () => {
    const { service } = setup();
    const hit = service.checkConflicts(assigned, { names: ["J. Delgado"] }).hits[0]!;
    expect(hit.searchedName).toBe("J. Delgado");
    expect(hit.matchedName).toBe(RESTRICTED_PARTY_NAME);
    expect(JSON.stringify(hit)).not.toContain("Juan");
  });
});

describe("the online booking queue", () => {
  const firm: FirmConfig = {
    firmName: "Brooks & Lee",
    attorneys: [{ id: "a1", name: "Ada Brooks", practiceAreaIds: ["criminal-law"] }],
    businessHours: { timezone: "UTC", open: "00:00", close: "23:59", days: [0, 1, 2, 3, 4, 5, 6] },
    branding: { tone: "warm", greeting: "Hi." },
    jurisdictionRecordingConsent: "two-party-consent",
  };
  const NOW = new Date(2026, 10, 23, 10, 0, 0);
  const submission = { name: "Pat Lee", email: "pat@example.com", matterType: "dui", preferredDate: "2026-11-26", preferredTime: "morning", otherPartyName: "Juan Delgado" };

  function bookingSetup() {
    const s = setup();
    const store = new BookingRequestStore();
    const booking = new BookingService({
      store,
      scheduling: new SchedulingService({ firmConfig: firm }),
      auditLog: s.auditLog,
      conflictChecker: s.checker,
      firmConfig: firm,
      now: () => NOW,
      accessControl: s.accessControl,
      matters: s.matters,
    });
    return { ...s, store, booking };
  }

  it("shows a receptionist the hit and why, but not the name", () => {
    const { booking } = bookingSetup();
    booking.submitPublic(submission, { ip: "1.2.3.4" });
    const forReceptionist = booking.list(receptionist)[0]!.conflict.hits[0]!;
    expect(forReceptionist).toMatchObject({ matterId: "m1", matchedName: RESTRICTED_PARTY_NAME, restricted: true });
    expect(forReceptionist.explanation).toMatch(/high-sensitivity tier/);
    expect(booking.list(attorney)[0]!.conflict.hits[0]!.matchedName).toBe("Juan Delgado");
  });

  it("redacts a hit stored before the party was marked, and the answer to declining it", () => {
    const { booking, store, matters } = bookingSetup();
    // Received while Juan Delgado was an ordinary party...
    const plain = PARTIES.map((p) => ({ ...p, highSensitivity: false }));
    matters.upsert("m1", { parties: plain });
    booking.submitPublic(submission, { ip: "1.2.3.4" });
    expect(store.list()[0]!.conflict.hits[0]!.restricted).toBeUndefined();
    // ...and marked since.
    matters.upsert("m1", { parties: PARTIES });
    expect(booking.list(receptionist)[0]!.conflict.hits[0]!.matchedName).toBe(RESTRICTED_PARTY_NAME);
    // The requester's own words ("other party: Juan Delgado") are theirs to
    // show; what mustn't appear is the firm's record matching them.
    const declined = booking.decline(receptionist, store.list()[0]!.id, "duplicate");
    expect(declined.conflict.hits[0]!.matchedName).toBe(RESTRICTED_PARTY_NAME);
  });
});

describe("Search", () => {
  function searchSetup() {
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
    return { ...s, search };
  }

  it("doesn't find a matter by a restricted party's name, or show the name, outside the tier", () => {
    const { search } = searchSetup();
    expect(search.search(attorney, "Delgado").hits.map((r) => r.id)).toEqual(["m1"]);
    expect(search.search(cleared, "Delgado").hits.map((r) => r.id)).toEqual(["m1"]);
    expect(search.search(assigned, "Delgado").hits).toEqual([]);
    const byCaption = search.search(assigned, "Ruiz").hits;
    expect(byCaption.map((r) => r.id)).toEqual(["m1"]);
    expect(byCaption[0]!.snippet).toBe("Parties: Maria Ruiz, The State, Dana Cole");
  });
});

describe("the client-file export", () => {
  it("leaves restricted parties off the record that goes to the client, and counts them", () => {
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
    expect(bundle.matter!.parties.map((p) => p.name)).toEqual(["Maria Ruiz", "The State", "Dana Cole"]);
    expect(bundle.counts.partiesWithheldForHighSensitivity).toBe(2);
    expect(bundle.notice).toMatch(/names of any party in that tier/);
    expect(JSON.stringify(bundle)).not.toMatch(/Delgado|Ortiz|CI-14/);
    expect(s.matters.get("m1")!.parties).toHaveLength(5);
  });
});

describe("the matter form", () => {
  // The page's own functions, as written in app.js.
  const source = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
  const sandbox: Record<string, (...args: never[]) => unknown> = {};
  runInNewContext(
    `${source.slice(source.indexOf("function partyToLine("), source.indexOf("function partiesToTextareas("))};
     this.partyToRestrictedLine = partyToRestrictedLine; this.restrictedLineToParty = restrictedLineToParty;`,
    sandbox,
  );
  const toLine = sandbox.partyToRestrictedLine as (p: object) => string;
  const fromLine = sandbox.restrictedLineToParty as (l: string) => Record<string, unknown>;

  it("round-trips a restricted party through its own box, keeping the mark and the side", () => {
    const witness = { name: "Juan Delgado", role: "related", phone: "+15550001414", note: "CI-14", highSensitivity: true };
    expect(toLine(witness)).toBe("Juan Delgado [+15550001414] — CI-14");
    expect(fromLine(toLine(witness))).toEqual(witness);
    const coDefendant = { name: "Rafael Ortiz", role: "adverse", note: "cooperating", highSensitivity: true };
    expect(toLine(coDefendant)).toBe("adverse: Rafael Ortiz — cooperating");
    expect(fromLine("Adverse:Rafael Ortiz — cooperating")).toEqual(coDefendant);
    // Read as typed, so the server's refusal is what the person sees.
    expect(fromLine("client: Maria Ruiz")).toMatchObject({ name: "Maria Ruiz", role: "client", highSensitivity: true });
  });

  it("is saved from a box of its own, and the ordinary boxes leave restricted parties out", () => {
    expect(source).toMatch(/linesOf\("matterRestricted"\)\.map\(restrictedLineToParty\)/);
    expect(source).toMatch(/p\.role === role && !p\.highSensitivity/);
    expect(readFileSync(new URL("../src/review-ui/public/index.html", import.meta.url), "utf8")).toContain('id="matterRestricted"');
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("serves a paralegal outside the tier the record and the check without the name", async () => {
    const { service } = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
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
    const pat = await cookie("pat");
    const ada = await cookie("ada");

    const record = await (await fetch(`${base}/api/matters/m1`, { headers: { Cookie: pat } })).text();
    expect(record).toContain("Maria Ruiz");
    expect(record).not.toMatch(/Delgado|Ortiz/);

    const check = (c: string) =>
      fetch(`${base}/api/conflicts/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: c },
        body: JSON.stringify({ names: ["Juan Delgado"] }),
      }).then((r) => r.json() as Promise<{ hits: { matchedName: string }[] }>);
    expect((await check(pat)).hits.map((h) => h.matchedName)).toEqual([RESTRICTED_PARTY_NAME]);
    expect((await check(ada)).hits.map((h) => h.matchedName)).toEqual(["Juan Delgado"]);

    // An attorney's save carries the mark through the route, which used to
    // rebuild every party without it.
    const put = (parties: object[]) =>
      fetch(`${base}/api/matters/m1`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: ada }, body: JSON.stringify({ parties }) });
    const withNewWitness = [...PARTIES, { name: "Lena Park", role: "related", highSensitivity: true }];
    expect((await put(withNewWitness)).status).toBe(200);
    expect(service.get(attorney, "m1").parties.filter((p) => p.highSensitivity).map((p) => p.name)).toEqual(["Juan Delgado", "Rafael Ortiz", "Lena Park"]);
    const refused = await put([...withNewWitness.filter((p) => p.name !== "Maria Ruiz"), { name: "Maria Ruiz", role: "client", highSensitivity: true }]);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/a client can't be in the high-sensitivity tier/);
  });
});
