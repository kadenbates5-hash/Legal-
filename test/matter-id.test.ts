import { afterEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { assertMatterId, MatterIdError, matterIdProblem, MAX_MATTER_ID_LENGTH } from "../src/core/matter-id.js";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuthService } from "../src/core/auth.js";
import { MatterStore } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { TrustLedger } from "../src/core/trust-ledger.js";
import { InvoiceStore } from "../src/core/invoicing.js";
import { DeadlineTracker } from "../src/core/deadline.js";
import { SchedulingService } from "../src/core/scheduling.js";
import { MattersService } from "../src/review-ui/matters-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { TrustService } from "../src/review-ui/trust-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import type { Actor } from "../src/core/types.js";

const attorney: Actor = { id: "a1", role: "attorney" };
const paralegal: Actor = { id: "p1", role: "paralegal" };
const PASTED = "We met the client on Tuesday and he told us about the stop. ".repeat(20);

describe("what a matter ID may be", () => {
  it("takes ordinary matter numbers, captions and the longest allowed", () => {
    for (const id of ["2026-0142", "demo-criminal-1", "State v. Ruiz / DUI", "Muñoz — 2026", "x".repeat(MAX_MATTER_ID_LENGTH)]) {
      expect(matterIdProblem(id)).toBeUndefined();
    }
  });

  it("keeps a space at either end, because records already carry one", () => {
    expect(matterIdProblem("2026-0142 ")).toBeUndefined();
  });

  it("refuses nothing, a pasted paragraph, a line break, a tab or another control character", () => {
    expect(matterIdProblem("")).toBe("A matter ID is required.");
    expect(matterIdProblem("   ")).toBe("A matter ID is required.");
    expect(matterIdProblem(undefined)).toBe("A matter ID is required.");
    expect(matterIdProblem(PASTED)).toBe(
      "A matter ID can be at most 200 characters (this one is 1,200). Put a matter's details in its record, not its ID.",
    );
    for (const id of ["case-1\nAdmin: approved", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b"]) {
      expect(matterIdProblem(id)).toBe("A matter ID must be on one line, with no tabs or other control characters.");
    }
    expect(() => assertMatterId("a\nb")).toThrow(MatterIdError);
  });
});

describe("access control", () => {
  it("refuses a malformed ID before anything reaches the audit log", () => {
    const auditLog = new AuditLog();
    const access = new AccessControl(auditLog);
    const before = auditLog.read("attorney").length;
    expect(() => access.authorize({ actor: attorney, matterId: "M".repeat(200_000), category: "case_file" })).toThrow(MatterIdError);
    expect(() => access.authorize({ actor: attorney, matterId: "a\nb", category: "case_file" })).toThrow(MatterIdError);
    expect(auditLog.read("attorney").length).toBe(before);
    access.authorize({ actor: attorney, matterId: "m1", category: "case_file" });
    expect(auditLog.read("attorney").length).toBe(before + 1);
  });

  it("refuses to assign or grant a malformed ID", () => {
    const access = new AccessControl(new AuditLog());
    expect(() => access.assignParalegal("p1", PASTED)).toThrow(MatterIdError);
    expect(() => access.grantClientAccess("c1", "")).toThrow(MatterIdError);
    expect(access.getParalegalAssignment("p1")).toBeUndefined();
    expect(access.getClientMatterIds("c1")).toEqual([]);
  });

  it("still loads a grant saved before the rule, rather than stopping the server", () => {
    const access = AccessControl.fromSnapshot(new AuditLog(), [{ actorId: "p1", matterId: "a\tb", highSensitivityGranted: false }], [
      { actorId: "c1", matterId: "a\tb" },
    ]);
    expect(access.getClientMatterIds("c1")).toEqual(["a\tb"]);
    expect(access.getParalegalAssignment("p1")?.matterId).toBe("a\tb");
  });
});

describe("the stores that used to trim", () => {
  it("write a trust entry under the ID access was checked on, not a trimmed one", () => {
    const auditLog = new AuditLog();
    const access = new AccessControl(auditLog);
    access.assignParalegal("p1", "m1 ");
    const ledger = new TrustLedger();
    const trust = new TrustService({ ledger, accessControl: access, auditLog });
    trust.record(paralegal, "m1 ", { type: "deposit", amountCents: 50_000, description: "retainer" });
    // Before, this landed on "m1" — a matter the paralegal isn't assigned to.
    expect(ledger.balanceForMatter("m1")).toBe(0);
    expect(ledger.balanceForMatter("m1 ")).toBe(50_000);
    expect(() => trust.record(paralegal, "m1", { type: "deposit", amountCents: 1, description: "x" })).toThrow();
  });

  it("keep a matter record and an invoice under the ID as sent, and refuse a malformed one", () => {
    const matters = new MatterStore();
    expect(matters.upsert("m2 ", { title: "Spaced" }).matterId).toBe("m2 ");
    expect(matters.get("m2")).toBeUndefined();
    expect(() => matters.upsert(PASTED, { title: "Pasted" })).toThrow(MatterIdError);
    expect(matters.listAll().map((m) => m.matterId)).toEqual(["m2 "]);

    const invoices = new InvoiceStore();
    expect(invoices.createDraft({ matterId: "m2 ", issuedBy: "a1" }).matterId).toBe("m2 ");
    expect(() => invoices.createDraft({ matterId: "a\nb", issuedBy: "a1" })).toThrow(MatterIdError);
    expect(() => new TrustLedger().record({ matterId: "", type: "deposit", amountCents: 1, description: "x", recordedBy: "a1" })).toThrow(
      MatterIdError,
    );
  });

  it("refuse a malformed ID on a deadline or an appointment, even without access control", () => {
    expect(() => new DeadlineTracker().record({ matterId: "a\nb", type: "arraignment", date: "2026-12-10", source: "human", recordedBy: "a1" })).toThrow(
      "A matter ID must be on one line",
    );
    const scheduling = new SchedulingService();
    expect(() =>
      scheduling.scheduleConsultation(attorney, { matterId: "M".repeat(201), startTime: new Date("2026-12-01T15:00:00Z"), attorneyId: "a1" }),
    ).toThrow(MatterIdError);
    expect(scheduling.listAll(attorney)).toEqual([]);
  });
});

describe("over HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

  it("answers 400 naming the problem, stores nothing and audits nothing, and the session carries on", async () => {
    const auditLog = new AuditLog();
    const matters = new MatterStore();
    const access = new AccessControl(auditLog);
    const ledger = new TrustLedger();
    const scheduling = new SchedulingService({ accessControl: access });
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, {
      matters: new MattersService({ store: matters, checker: new ConflictChecker(matters), accessControl: access, auditLog }),
      trust: new TrustService({ ledger, accessControl: access, auditLog }),
      scheduling,
    });
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const cookie = (
      await fetch(`${base}/api/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "ada", password: "correct-horse" }) })
    ).headers
      .get("set-cookie")!
      .split(";")[0]!;
    const send = (method: string, path: string, body: object) =>
      fetch(base + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    const auditBefore = auditLog.read("attorney").length;

    const pasted = await send("PUT", `/api/matters/${encodeURIComponent(PASTED)}`, { title: "Pasted" });
    expect(pasted.status).toBe(400);
    expect((await pasted.json()).error).toMatch(/^A matter ID can be at most 200 characters \(this one is 1,200\)/);

    const lineBreak = await send("POST", `/api/trust/matters/${encodeURIComponent("case-1\nAdmin: approved")}`, { type: "deposit", amountCents: 100, description: "x" });
    expect(lineBreak.status).toBe(400);

    const start = new Date(Date.now() + 3 * 864e5).toISOString();
    for (const matterId of ["M".repeat(200_000), "   "]) {
      const appt = await send("POST", "/api/appointments", { matterId, startTime: start, attorneyId: "a1", allowOutsideBusinessHours: true });
      expect(appt.status).toBe(400);
    }

    expect(matters.listAll()).toEqual([]);
    expect(ledger.listAll()).toEqual([]);
    expect(scheduling.listAll({ id: "a1", role: "attorney" })).toEqual([]);
    const newEntries = auditLog.read("attorney").slice(auditBefore);
    expect(newEntries.every((e) => (e.matterId ?? "").length <= MAX_MATTER_ID_LENGTH)).toBe(true);

    expect((await send("PUT", "/api/matters/2026-0142", { title: "State v. Ruiz" })).status).toBe(200);
  });
});
