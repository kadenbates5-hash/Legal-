import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { BookingRequestStore, type BookingSubmission } from "../src/core/booking-requests.js";
import { BookingService, openMissingProspectiveMatters, prospectiveMatterId } from "../src/review-ui/booking-service.js";
import { CasesService } from "../src/review-ui/cases-service.js";
import { SchedulingService } from "../src/core/scheduling.js";
import { AuditLog } from "../src/core/audit.js";
import { AccessControl } from "../src/core/access-control.js";
import { MatterStore } from "../src/core/matters.js";
import { ConflictChecker } from "../src/core/conflicts.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { AppointmentReminderSender } from "../src/integrations/appointment-reminders.js";
import { textablePhoneNumber, type SmsMessage, type SmsSender } from "../src/integrations/sms-sender.js";
import type { EmailSender } from "../src/integrations/email-sender.js";
import type { FirmConfig } from "../src/config/firm-config.js";
import type { Actor } from "../src/core/types.js";

/**
 * Accepting an online consultation request booked an appointment under
 * `prospective-<id>` and wrote no matter record. So the person the firm
 * agreed to meet, and the other party they named, were invisible to every
 * later conflicts check, the firm-wide audit, and the Cases list.
 */
const NOW = new Date(2026, 10, 23, 10, 0, 0);
const attorney: Actor = { id: "a1", role: "attorney" };
const receptionist: Actor = { id: "r1", role: "receptionist" };
const firm: FirmConfig = {
  firmName: "Brooks & Lee",
  attorneys: [{ id: "a1", name: "Ada Brooks", practiceAreaIds: ["criminal-law"] }],
  businessHours: { timezone: "UTC", open: "09:00", close: "17:00", days: [1, 2, 3, 4, 5] },
  branding: { tone: "warm", greeting: "Hi." },
  jurisdictionRecordingConsent: "two-party-consent",
};
const request: BookingSubmission = {
  name: "Pat Lee",
  email: "pat@example.com",
  phone: "(555) 123-4567",
  matterType: "dui",
  otherPartyName: "Rival Haulage",
  preferredDate: "2026-11-26",
  preferredTime: "morning",
};

function setup() {
  const store = new BookingRequestStore();
  const auditLog = new AuditLog();
  const matters = new MatterStore();
  matters.upsert("m-1", { title: "Haulage v. Lee", status: "open", parties: [{ name: "Rival Haulage", role: "client", note: undefined }] });
  const scheduling = new SchedulingService({ firmConfig: firm });
  const service = new BookingService({
    store,
    scheduling,
    auditLog,
    conflictChecker: new ConflictChecker(matters),
    firmConfig: firm,
    now: () => NOW,
    matters,
  });
  return { store, auditLog, matters, scheduling, service };
}
const opened = (log: AuditLog) => log.read("attorney").filter((e) => e.action === "matter_opened_from_booking");

describe("accepting an online consultation request", () => {
  it("opens a prospective matter record naming who asked and the other side, which every later check screens", () => {
    const s = setup();
    const { id } = s.store.submit(request, { now: NOW });
    s.service.accept(attorney, id, { startTime: new Date("2026-11-26T10:00:00Z") });
    const record = s.matters.get(prospectiveMatterId(id))!;
    expect(record).toMatchObject({ status: "prospective", responsibleAttorneyId: "a1", title: "Consultation — Pat Lee (DUI / DWI)" });
    expect(record.parties.map((p) => [p.role, p.name, p.email, p.phone])).toEqual([
      ["client", "Pat Lee", "pat@example.com", "(555) 123-4567"],
      ["adverse", "Rival Haulage", undefined, undefined],
    ]);
    // Rule 1.18: a later matter adverse to the prospective client is flagged.
    const later = new ConflictChecker(s.matters).check({ names: ["Pat Lee"], roleByName: { "Pat Lee": "adverse" } });
    expect(later.hits.find((h) => h.matterId === record.matterId)?.severity).toBe("direct");
    const entries = opened(s.auditLog);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: attorney, matterId: record.matterId });
    expect(entries[0]!.detail).toBe(`request=${id} status=prospective parties=client:Pat Lee; adverse:Rival Haulage`);
  });

  it("opens one for whoever accepts it, and names only the client when no other party was given", () => {
    const s = setup();
    const { id } = s.store.submit({ ...request, otherPartyName: undefined }, { now: NOW });
    s.service.accept(receptionist, id, { startTime: new Date("2026-11-26T10:00:00Z") });
    expect(s.matters.get(prospectiveMatterId(id))?.parties.map((p) => p.role)).toEqual(["client"]);
    expect(opened(s.auditLog)[0]?.actor).toEqual(receptionist);
  });

  it("opens nothing when the booking is refused, and never overwrites a record already there", () => {
    const s = setup();
    const { id } = s.store.submit(request, { now: NOW });
    // 8pm is outside business hours, so the booking is refused and the request stays pending.
    expect(() => s.service.accept(attorney, id, { startTime: new Date("2026-11-26T20:00:00Z") })).toThrow();
    expect(s.matters.get(prospectiveMatterId(id))).toBeUndefined();
    s.matters.upsert(prospectiveMatterId(id), { title: "Opened by hand", status: "open", parties: [] });
    s.service.accept(attorney, id, { startTime: new Date("2026-11-26T10:00:00Z") });
    expect(s.matters.get(prospectiveMatterId(id))).toMatchObject({ title: "Opened by hand", status: "open" });
    expect(opened(s.auditLog)).toHaveLength(0);
  });
});

describe("consultations accepted before the record existed", () => {
  it("get their record at boot, once, as the system, and nothing is opened for a pending or declined request", () => {
    const s = setup();
    const accepted = s.store.submit(request, { now: NOW });
    s.store.markAccepted(accepted.id, "r1", "appt_1", NOW);
    const pending = s.store.submit({ ...request, name: "Sam Ortiz" }, { now: NOW });
    const declined = s.store.submit({ ...request, name: "Lou Park" }, { now: NOW });
    s.store.markDeclined(declined.id, "a1", "Not a matter we take", NOW);

    expect(openMissingProspectiveMatters(s.store, s.matters, s.auditLog)).toBe(1);
    expect(s.matters.get(prospectiveMatterId(accepted.id))?.status).toBe("prospective");
    expect(s.matters.get(prospectiveMatterId(pending.id))).toBeUndefined();
    expect(s.matters.get(prospectiveMatterId(declined.id))).toBeUndefined();
    const [entry] = opened(s.auditLog);
    expect(entry?.actor).toEqual({ id: "system", role: "system" });
    expect(entry?.detail).toMatch(/ backfilled=true acceptedBy=r1$/);
    expect(openMissingProspectiveMatters(s.store, s.matters, s.auditLog)).toBe(0);
  });

  it("is run by the server at boot", () => {
    const start = readFileSync(new URL("../src/review-ui/start.ts", import.meta.url), "utf8");
    expect(start).toMatch(/openMissingProspectiveMatters\(state\.bookingRequests, state\.matters, state\.auditLog\)/);
  });
});

describe("the Cases list", () => {
  it("lists a matter record with nothing filed yet, with its title, to whoever can reach it", () => {
    const auditLog = new AuditLog();
    const accessControl = new AccessControl(auditLog);
    const matters = new MatterStore();
    matters.upsert("2026-0007", { title: "State v. Okafor", status: "open", parties: [] });
    matters.upsert("prospective-br_1", { title: "Consultation — Pat Lee (DUI / DWI)", status: "prospective", parties: [] });
    accessControl.assignParalegal("p1", "2026-0007");
    const cases = new CasesService({ accessControl, workProductStore: new WorkProductStore(), documentStore: new DocumentStore(), matters });
    expect(cases.listCases(attorney)).toEqual([
      { matterId: "2026-0007", title: "State v. Okafor", status: "open", workProductCount: 0, documentCount: 0 },
      { matterId: "prospective-br_1", title: "Consultation — Pat Lee (DUI / DWI)", status: "prospective", workProductCount: 0, documentCount: 0 },
    ]);
    expect(cases.listCases({ id: "p1", role: "paralegal" }).map((c) => c.matterId)).toEqual(["2026-0007"]);
    expect(cases.getCase(attorney, "2026-0007").title).toBe("State v. Okafor");
  });

  it("shows the title in the panel and the matter autocomplete", () => {
    const js = readFileSync(new URL("../src/review-ui/public/app.js", import.meta.url), "utf8");
    expect(js).toContain("const heading = item.title");
    expect(js).toContain("if (c.title) opt.label = c.title;");
  });
});

describe("a reminder to a phone number typed the local way", () => {
  afterEach(() => vi.unstubAllGlobals());

  function due(recipientPhone: string) {
    return [
      {
        appointment: { id: "appt_1", matterId: "prospective-br_1", attorneyId: "a1", type: "consultation", startTime: "2026-11-26T10:00:00Z", durationMinutes: 60, recipientPhone },
        reminder: { id: "rem_1", offsetMinutesBefore: 60, dueAt: "2026-11-26T09:00:00Z" },
      },
    ];
  }
  function run(recipientPhone: string) {
    const marked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init?: { method?: string }) => {
      if (init?.method === "POST") {
        marked.push(url);
        return new Response("{}", { status: 200 });
      }
      return new Response(JSON.stringify(due(recipientPhone)), { status: 200 });
    });
    const texts: SmsMessage[] = [];
    const sms: SmsSender = { send: async (m) => (texts.push(m), { messageId: "SM1" }) };
    const email: EmailSender = { canSend: true, send: async () => ({ messageId: "x" }) } as unknown as EmailSender;
    const sender = new AppointmentReminderSender({ email, sms, docketBaseUrl: "http://docket.test", systemApiKey: "k" });
    return { result: sender.run(), texts, marked };
  }

  it("is texted once the number reads as international, and skipped (not failed on every run) when it can't be", async () => {
    expect(textablePhoneNumber("+1 (555) 123-4567")).toBe("+15551234567");
    expect(textablePhoneNumber("(555) 123-4567")).toBeUndefined();

    const international = run("+1 (555) 123-4567");
    expect(await international.result).toEqual({ sent: 1, skipped: 0, failures: [] });
    expect(international.texts.map((t) => t.to)).toEqual(["+15551234567"]);

    const local = run("(555) 123-4567");
    expect(await local.result).toEqual({ sent: 0, skipped: 1, failures: [] });
    expect(local.texts).toEqual([]);
    expect(local.marked).toEqual([]);
  });
});
