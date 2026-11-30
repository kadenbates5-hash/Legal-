import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { readFileSync } from "node:fs";
import { DeadlineTracker } from "../src/core/deadline.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { MatterStore, type MatterStatus } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import type { Actor } from "../src/core/types.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { CalendarExportService } from "../src/review-ui/calendar-export-service.js";
import { renderDeadlineDigest } from "../src/integrations/deadline-alerts.js";
import { createReviewServer } from "../src/review-ui/server.js";

/**
 * A closed matter's passed deadlines stayed on Coming due as overdue for
 * ever, ranked near the top, re-sent by the daily digest and carried in
 * the calendar file. Nothing said so when the file was closed.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const TODAY = "2026-11-30";

function setup() {
  const tracker = new DeadlineTracker();
  const matters = new MatterStore();
  const status: Record<string, MatterStatus> = {};
  for (const id of ["m-closed", "m-open"]) {
    matters.upsert(id, { title: id, status: "open", parties: [] });
    status[id] = "open";
  }
  // m-closed: one passed and never checked, one passed and confirmed, one still ahead.
  tracker.record({ matterId: "m-closed", type: "arraignment", date: "2026-11-02", source: "agent" });
  tracker.record({ matterId: "m-closed", type: "bail_hearing", date: "2026-11-05", source: "agent" });
  tracker.record({ matterId: "m-closed", type: "bail_hearing", date: "2026-11-05", source: "human", recordedBy: "a1" });
  tracker.record({ matterId: "m-closed", type: "other", date: "2026-12-28", source: "agent" });
  // m-open: a passed deadline, which stays.
  tracker.record({ matterId: "m-open", type: "arraignment", date: "2026-11-20", source: "agent" });
  const review = new ReviewGateService(new WorkProductStore(), tracker, { matterStatus: (id) => matters.get(id)?.status });
  return { tracker, matters, review };
}
const listed = (review: ReviewGateService) =>
  review.listUpcomingDeadlines(attorney, { today: TODAY, withinDays: 60 }).map((d) => `${d.matterId}:${d.type}${d.matterClosed ? " (closed)" : ""}`);

describe("Coming due and a closed matter", () => {
  it("keeps a closed matter's deadline only while a date for it is still ahead, and marks it", () => {
    const s = setup();
    expect(listed(s.review).sort()).toEqual(["m-closed:arraignment", "m-closed:bail_hearing", "m-closed:other", "m-open:arraignment"]);
    s.matters.upsert("m-closed", { status: "closed" });
    expect(listed(s.review).sort()).toEqual(["m-closed:other (closed)", "m-open:arraignment"]);
    // Read live: reopening brings the passed ones back as overdue.
    s.matters.upsert("m-closed", { status: "open" });
    expect(listed(s.review)).toContain("m-closed:arraignment");
  });

  it("keeps a disputed date on a closed matter while any proposal for it is still ahead", () => {
    const s = setup();
    s.tracker.record({ matterId: "m-closed", type: "speedy_trial", date: "2026-11-10", source: "agent" });
    s.tracker.record({ matterId: "m-closed", type: "speedy_trial", date: "2026-12-10", source: "human", recordedBy: "a1" });
    s.matters.upsert("m-closed", { status: "closed" });
    const disputed = s.review.listUpcomingDeadlines(attorney, { today: TODAY, withinDays: 60 }).find((d) => d.type === "speedy_trial");
    expect(disputed).toMatchObject({ confirmationState: "conflict", matterClosed: true });
  });

  it("is unchanged where no matter status is known", () => {
    const s = setup();
    const plain = new ReviewGateService(new WorkProductStore(), s.tracker);
    s.matters.upsert("m-closed", { status: "closed" });
    expect(plain.listUpcomingDeadlines(attorney, { today: TODAY, withinDays: 60 })).toHaveLength(4);
  });

  it("says so in the digest and the calendar file", () => {
    const s = setup();
    s.matters.upsert("m-closed", { status: "closed" });
    const due = s.review.listUpcomingDeadlines(attorney, { today: TODAY, withinDays: 60 });
    const digest = renderDeadlineDigest(due, "Brooks & Lee");
    expect(digest.text).toMatch(/Matter m-closed: .* \(matter closed\)/);
    expect(digest.text).not.toMatch(/m-closed: Arraignment/i);
    const ics = new CalendarExportService({ reviewGate: s.review, auditLog: new AuditLog() }).export(attorney, { now: new Date(`${TODAY}T12:00:00Z`) }).ics;
    expect(ics.replace(/\r\n /g, "")).toContain("The matter is closed in Docket\\; this date is still ahead.");
  });
});

describe("closing a matter", () => {
  it("warns about deadlines still ahead and passed ones never confirmed, and still closes", () => {
    const s = setup();
    const auditLog = new AuditLog();
    const service = new MattersService({
      store: s.matters,
      checker: new ConflictChecker(s.matters),
      accessControl: new AccessControl(auditLog),
      auditLog,
      deadlines: s.tracker,
    });
    const { matter, warnings } = service.close(attorney, "m-closed", { closingNote: "Plea entered; sentenced." });
    expect(matter.status).toBe("closed");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^1 tracked deadline\(s\) are still ahead \(other on 2026-12-28\)\. They stay on Coming due/);
    expect(warnings[0]).toMatch(/an appeal/);
    // The confirmed bail hearing passed as checked; only the arraignment is mentioned.
    expect(warnings[1]).toBe("1 tracked deadline(s) passed without two sources ever confirming the date. Closing takes them off Coming due.");
    expect(service.close(attorney, "m-open", { closingNote: "Done." }).warnings).toEqual([
      "1 tracked deadline(s) passed without two sources ever confirming the date. Closing takes them off Coming due.",
    ]);
  });

  it("is wired at boot", () => {
    const start = readFileSync(new URL("../src/review-ui/start.ts", import.meta.url), "utf8");
    expect(start).toContain("matterStatus: (matterId) => state.matters.get(matterId)?.status,");
    expect(start).toContain("deadlines: state.deadlineTracker,");
  });
});

describe("over HTTP and on the panel", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("leaves the closed matter's passed deadlines off /api/deadlines/upcoming, and the panel badges the rest", async () => {
    const s = setup();
    s.matters.upsert("m-closed", { status: "closed" });
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    server = createReviewServer(s.review, auth, {});
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "ada", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const due = (await (await fetch(`${base}/api/deadlines/upcoming?withinDays=60&today=${TODAY}`, { headers: { Cookie: cookie } })).json()) as {
      matterId: string;
      type: string;
      matterClosed?: boolean;
    }[];
    expect(due.map((d) => `${d.matterId}:${d.type}:${d.matterClosed ?? false}`).sort()).toEqual(["m-closed:other:true", "m-open:arraignment:false"]);

    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(js).toContain(`const closed = d.matterClosed ? ' <span class="badge">matter closed</span>' : "";`);
    expect(js).toContain(`"Matter closed"];`);
  });
});
