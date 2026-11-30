import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { ClientMessageError, ClientMessageStore } from "../src/core/client-messages.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { AuthService } from "../src/core/auth.js";
import { OnCallRota } from "../src/core/on-call.js";
import { AccessDeniedError, type Actor } from "../src/core/types.js";
import { ClientMessagingService } from "../src/review-ui/client-messaging-service.js";
import { MatterTimelineService } from "../src/review-ui/matter-timeline-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * Client messages were the last thing CLAUDE.md said couldn't be put in
 * the high-sensitivity tier. A client often writes about the very thing
 * the tier protects, and every paralegal on the matter read the thread.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const cleared: Actor = { id: "p1", role: "paralegal" }; // m1, granted the tier
const assigned: Actor = { id: "p2", role: "paralegal" }; // m1, no grant
const client: Actor = { id: "c1", role: "client" };

function setup() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  accessControl.assignParalegal("p1", "m1", { highSensitivityGranted: true });
  accessControl.assignParalegal("p2", "m1");
  accessControl.grantClientAccess("c1", "m1");
  const store = new ClientMessageStore();
  const service = new ClientMessagingService({ store, accessControl, auditLog });
  const ordinary = service.post(client, "m1", "When is my next court date?");
  const sensitive = service.post(client, "m1", "I met Agent Moss again about the deal, like you said.");
  return { auditLog, accessControl, store, service, ordinary, sensitive };
}
const ids = (messages: { id: string }[]) => messages.map((m) => m.id);

describe("a client message in the tier", () => {
  it("keeps its mark through a restart, and the store hands out copies", () => {
    const s = setup();
    s.store.markHighSensitivity(s.sensitive.id);
    const reloaded = ClientMessageStore.fromSnapshot(JSON.parse(JSON.stringify(s.store.toSnapshot())));
    expect(reloaded.get(s.sensitive.id)?.highSensitivity).toBe(true);
    expect("highSensitivity" in reloaded.get(s.ordinary.id)!).toBe(false);
    const listed = s.store.listForMatter("m1");
    (listed[0] as { body: string }).body = "changed";
    expect(s.store.get(listed[0]!.id)?.body).toBe("When is my next court date?");
    expect(() => s.store.markHighSensitivity("cmsg_999")).toThrow(ClientMessageError);
  });

  it("is left out of the thread for staff outside the tier, and the client's thread is unchanged", () => {
    const s = setup();
    // A paralegal outside the tier can mark it, though it then leaves their reach.
    expect(s.service.markHighSensitivity(assigned, "m1", s.sensitive.id).highSensitivity).toBe(true);
    expect(ids(s.service.list(attorney, "m1"))).toEqual([s.ordinary.id, s.sensitive.id]);
    expect(ids(s.service.list(cleared, "m1"))).toEqual([s.ordinary.id, s.sensitive.id]);
    expect(ids(s.service.list(assigned, "m1"))).toEqual([s.ordinary.id]);
    const clientThread = s.service.list(client, "m1");
    expect(ids(clientThread)).toEqual([s.ordinary.id, s.sensitive.id]);
    expect(JSON.stringify(clientThread)).not.toContain("highSensitivity");
    const marks = s.auditLog.read("attorney").filter((e) => e.action === "client_message_marked_high_sensitivity");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.detail).toBe(`message=${s.sensitive.id} from=client`);
    expect(JSON.stringify(marks)).not.toMatch(/Moss|deal/);
  });

  it("asked about by id from outside the tier, is refused through authorize(), on the record", () => {
    const s = setup();
    s.service.markHighSensitivity(attorney, "m1", s.sensitive.id);
    expect(() => s.service.markHighSensitivity(assigned, "m1", s.sensitive.id)).toThrow(AccessDeniedError);
    const denied = s.auditLog.read("attorney").filter((e) => e.action === "access_denied" && e.actor.id === "p2");
    expect(denied.length).toBeGreaterThan(0);
    // Someone in the tier marking it again changes nothing and isn't a second entry.
    expect(s.service.markHighSensitivity(cleared, "m1", s.sensitive.id).highSensitivity).toBe(true);
    expect(s.auditLog.read("attorney").filter((e) => e.action === "client_message_marked_high_sensitivity")).toHaveLength(1);
  });

  it("can be sent marked by staff, never by the client, and only staff mark afterwards", () => {
    const s = setup();
    const sent = s.service.post(attorney, "m1", "Proffer moved to Thursday; Det. Moss will meet you there.", { highSensitivity: true });
    expect(sent.highSensitivity).toBe(true);
    expect(ids(s.service.list(assigned, "m1"))).not.toContain(sent.id);
    expect(s.auditLog.read("attorney").some((e) => e.action === "client_message_marked_high_sensitivity" && e.detail?.includes(sent.id))).toBe(true);
    // The tier is the firm's: a client asking for it is ignored, and their copy never says.
    const fromClient = s.service.post(client, "m1", "Thanks.", { highSensitivity: true });
    expect("highSensitivity" in fromClient).toBe(false);
    expect(s.store.get(fromClient.id)?.highSensitivity).toBeUndefined();
    expect(() => s.service.markHighSensitivity(client, "m1", s.ordinary.id)).toThrow(AccessDeniedError);
    expect(() => s.service.markHighSensitivity({ id: "r1", role: "receptionist" }, "m1", s.ordinary.id)).toThrow(AccessDeniedError);
  });

  it("must be on the matter named", () => {
    const s = setup();
    s.accessControl.grantClientAccess("c1", "m2");
    const other = s.service.post(client, "m2", "A different matter.");
    expect(() => s.service.markHighSensitivity(attorney, "m1", other.id)).toThrow(ClientMessageError);
    expect(() => s.service.markHighSensitivity(attorney, "m1", "cmsg_999")).toThrow(/no client message/);
  });

  it("is left off the matter timeline outside the tier", () => {
    const s = setup();
    s.service.markHighSensitivity(attorney, "m1", s.sensitive.id);
    const timeline = new MatterTimelineService({
      accessControl: s.accessControl,
      workProducts: new WorkProductStore(),
      documents: new DocumentStore(),
      clientMessages: s.store,
    });
    const messages = (a: Actor) => timeline.timeline(a, "m1").items.filter((i) => i.kind === "client_message");
    expect(messages(cleared)).toHaveLength(2);
    expect(messages(assigned)).toHaveLength(1);
    expect(JSON.stringify(timeline.timeline(assigned, "m1"))).not.toMatch(/Moss/);
  });
});

describe("the Cases panel's thread", () => {
  it("offers the mark on each message and a checkbox when sending; the client's panel offers neither", () => {
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(js).toContain('id="caseMessageHighSensitivity"');
    expect(js).toMatch(/staff && !m\.highSensitivity \? `<div class="actions mt-sm"><button class="btn" data-mark-message=/);
    expect(js).toMatch(/\/high-sensitivity`, \{\s*method: "POST"/);
    // My Matters (the client's panel) loads the thread without the staff options.
    expect(js).toMatch(/await loadMessageThread\(matterId, "clientMessageThread"\);/);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("marks by its route, sends marked, and leaves marked messages out for a paralegal outside the tier", async () => {
    const s = setup();
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p2" });
    auth.createUser({ username: "cara", password: "correct-horse", role: "client", actorId: "c1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, { clientMessaging: s.service });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = async (username: string) =>
      (
        await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password: "correct-horse" }) })
      ).headers
        .get("set-cookie")!
        .split(";")[0]!;
    const ada = await cookie("ada");
    const pat = await cookie("pat");
    const cara = await cookie("cara");
    const call = (c: string, method: string, path: string, body?: object) =>
      fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: c }, ...(body ? { body: JSON.stringify(body) } : {}) });

    expect((await call(cara, "POST", `/api/client-messages/matters/m1/${s.sensitive.id}/high-sensitivity`, {})).status).toBe(403);
    expect((await call(ada, "POST", `/api/client-messages/matters/m1/cmsg_999/high-sensitivity`, {})).status).toBe(404);
    expect((await call(ada, "POST", `/api/client-messages/matters/m1/${s.sensitive.id}/high-sensitivity`, {})).status).toBe(200);
    const sent = await (await call(ada, "POST", "/api/client-messages/matters/m1", { body: "See you at the proffer.", highSensitivity: true })).json();
    expect(sent.highSensitivity).toBe(true);

    const patThread = await (await call(pat, "GET", "/api/client-messages/matters/m1")).text();
    expect(patThread).toContain("When is my next court date?");
    expect(patThread).not.toMatch(/Moss|proffer/);
    const caraThread = await (await call(cara, "GET", "/api/client-messages/matters/m1")).json();
    expect(caraThread).toHaveLength(3);
    expect(JSON.stringify(caraThread)).not.toContain("highSensitivity");
  });
});

describe("on-call rotations, recorded on the shift", () => {
  const friday = { startsAt: new Date("2026-12-04T23:00:00Z"), endsAt: new Date("2026-12-07T13:00:00Z"), createdBy: "a1" };
  const now = new Date("2026-11-30T12:00:00Z");

  it("marks the weeks of a rotation, not one person's pattern, and a hand-over keeps it", () => {
    const rota = new OnCallRota();
    const turns = rota.addRotation({ ...friday, actorIds: ["a1", "a2"] }, { weeks: 4 }, now);
    expect(turns.every((s) => s.rotation === true)).toBe(true);
    const single = rota.addWeekly({ ...friday, actorId: "p1" }, { weeks: 3 }, now);
    expect(single.some((s) => "rotation" in s)).toBe(false);
    // One person's pattern with a week handed over still isn't a rotation.
    expect("rotation" in rota.handOver(single[1]!.id, "a2", "a1", now)).toBe(false);
    // A rotation's week handed over partway stays one.
    const partway = rota.handOver(turns[0]!.id, "p1", "a1", new Date("2026-12-05T12:00:00Z"));
    expect(partway.rotation).toBe(true);
    expect(OnCallRota.fromSnapshot(rota.toSnapshot()).get(turns[2]!.id)?.rotation).toBe(true);
  });
});
