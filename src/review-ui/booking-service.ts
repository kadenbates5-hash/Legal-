import type { AuditLog } from "../core/audit.js";
import { todayIn } from "../core/calendar-date.js";
import { RESTRICTED_PARTY_NAME, type ConflictChecker } from "../core/conflicts.js";
import type { AccessControl } from "../core/access-control.js";
import type { MatterPartyInput, MatterStore } from "../core/matters.js";
import type { SchedulingService } from "../core/scheduling.js";
import type { FirmConfig } from "../config/firm-config.js";
import { AccessDeniedError, type Actor } from "../core/types.js";
import {
  BOOKING_MATTER_TYPES,
  BOOKING_MAX_DAYS_AHEAD,
  BookingRequestError,
  SubmissionLimiter,
  type BookingRequest,
  type BookingRequestStore,
  type BookingSubmission,
} from "../core/booking-requests.js";

/** Who the public form is recorded as in the audit log — a pre-credential party, never "system". */
const PUBLIC_FORM_ACTOR: Actor = { id: "public-booking-form", role: "anonymous" };
const STAFF_ROLES = new Set(["attorney", "paralegal", "receptionist"]);

/**
 * The self-service booking page's two trust boundaries in one class, the
 * same split as `ESignatureService`:
 *
 * - **Public** (`publicConfig`/`submitPublic`): no session, no actor.
 *   Whatever arrives is validated, rate-limited per IP, screened for
 *   conflicts, and stored as a *request* — and the response says nothing
 *   about what the screen found, since "we can't take you" would itself
 *   disclose that the firm represents someone.
 * - **Staff** (`list`/`accept`/`decline`): the people who already book
 *   consultations. Accepting books a real appointment through
 *   `SchedulingService` (business hours, double-booking) *before* the
 *   request is marked accepted, so a refused booking leaves the request
 *   pending rather than claiming a time nobody holds. A request the
 *   conflicts screen flagged can only be accepted by an attorney.
 */
export class BookingService {
  #store: BookingRequestStore;
  #scheduling: SchedulingService;
  #auditLog: AuditLog;
  #conflictChecker: ConflictChecker | undefined;
  #limiter: SubmissionLimiter;
  #firmConfig: FirmConfig | undefined;
  #now: () => Date;
  #timeZone: string | undefined;
  #accessControl: AccessControl | undefined;
  #matters: MatterStore | undefined;

  constructor(params: {
    store: BookingRequestStore;
    scheduling: SchedulingService;
    auditLog: AuditLog;
    conflictChecker?: ConflictChecker;
    limiter?: SubmissionLimiter;
    firmConfig?: FirmConfig;
    now?: () => Date;
    /** The firm's zone — which day "today" is for the form's window. Defaults to the firm config's business-hours zone. */
    timeZone?: string;
    /**
     * Who may see a hit on a high-sensitivity party by name. Without it,
     * only an attorney does. `matters` catches hits stored before the mark
     * existed, or before the party was marked.
     */
    accessControl?: AccessControl;
    matters?: MatterStore;
  }) {
    this.#accessControl = params.accessControl;
    this.#matters = params.matters;
    this.#store = params.store;
    this.#scheduling = params.scheduling;
    this.#auditLog = params.auditLog;
    this.#conflictChecker = params.conflictChecker;
    this.#limiter = params.limiter ?? new SubmissionLimiter();
    this.#firmConfig = params.firmConfig;
    this.#now = params.now ?? (() => new Date());
    this.#timeZone = params.timeZone ?? params.firmConfig?.businessHours?.timezone;
  }

  /** What the public page needs to draw itself. Nothing about attorneys, calendars or matters. */
  publicConfig(): {
    firmName: string | undefined;
    phone: string | undefined;
    matterTypes: Array<{ id: string; label: string }>;
    maxDaysAhead: number;
    officeDays: number[] | undefined;
    /** The firm's today, so the page's date picker starts where the server's check does. */
    today: string;
  } {
    return {
      today: todayIn(this.#timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, this.#now()),
      firmName: this.#firmConfig?.firmName,
      phone: this.#firmConfig?.letterhead?.phone,
      matterTypes: Object.entries(BOOKING_MATTER_TYPES).map(([id, label]) => ({ id, label })),
      maxDaysAhead: BOOKING_MAX_DAYS_AHEAD,
      officeDays: this.#firmConfig?.businessHours.days,
    };
  }

  /**
   * Takes a public submission. `honeypot` is a field real people never see
   * or fill; a filled one is answered exactly like a success, so a bot
   * learns nothing, and stored nowhere.
   */
  submitPublic(input: BookingSubmission, context: { ip: string; honeypot?: string }): { received: true } {
    if (context.honeypot && context.honeypot.trim()) return { received: true };
    if (!this.#limiter.allow(context.ip)) {
      throw new BookingRequestError("Too many requests from this connection. Please try again later, or call the office.", "busy");
    }
    const request = this.#store.submit(input, { ...(this.#conflictChecker ? { conflictChecker: this.#conflictChecker } : {}), now: this.#now(), ...(this.#timeZone ? { timeZone: this.#timeZone } : {}) });
    this.#auditLog.append({
      actor: PUBLIC_FORM_ACTOR,
      matterId: undefined,
      action: "booking_request_received",
      detail: `request=${request.id} type=${request.matterType} preferred=${request.preferredDate}/${request.preferredTime} conflict_review=${request.conflict.requiresAttorneyReview}`,
    });
    return { received: true };
  }

  list(actor: Actor): BookingRequest[] {
    this.#requireStaff(actor);
    return this.#store.list().map((r) => this.#asSeenBy(actor, r));
  }

  /**
   * A request's conflict hits as this person may see them. A hit on a
   * high-sensitivity party (a cooperating witness, an informant) keeps its
   * matter and severity, since staff need to know a request needs an
   * attorney, but not the name: a receptionist working the queue would
   * otherwise learn who is cooperating on a matter they can't open.
   */
  #asSeenBy(actor: Actor, request: BookingRequest): BookingRequest {
    const sees = (matterId: string) =>
      this.#accessControl ? this.#accessControl.permits(actor, matterId, "high_sensitivity") : actor.role === "attorney";
    const restricted = (h: BookingRequest["conflict"]["hits"][number]) =>
      h.restricted === true || (this.#matters?.get(h.matterId)?.parties.some((p) => p.highSensitivity && p.name === h.matchedName) ?? false);
    if (!request.conflict.hits.some((h) => restricted(h) && !sees(h.matterId))) return request;
    return {
      ...request,
      conflict: {
        ...request.conflict,
        hits: request.conflict.hits.map((h) =>
          restricted(h) && !sees(h.matterId)
            ? {
                ...h,
                matchedName: RESTRICTED_PARTY_NAME,
                explanation: `${h.explanation} The party is in the high-sensitivity tier, so who it is stays with the attorneys.`,
                restricted: true as const,
              }
            : h,
        ),
      },
    };
  }

  accept(actor: Actor, id: string, params: { startTime: Date; durationMinutes?: number; attorneyId?: string }): BookingRequest {
    this.#requireStaff(actor);
    const request = this.#store.get(id);
    if (request.status !== "pending") {
      throw new BookingRequestError(`booking request '${id}' was already ${request.status}`, "conflict");
    }
    if (request.conflict.requiresAttorneyReview && actor.role !== "attorney") {
      throw new AccessDeniedError("the conflicts screen flagged this request, so only an attorney can accept it");
    }
    if (Number.isNaN(params.startTime.getTime())) throw new BookingRequestError("choose a start time", "invalid");

    const appointment = this.#scheduling.scheduleConsultation(actor, {
      matterId: prospectiveMatterId(request.id),
      startTime: params.startTime,
      type: "consultation",
      ...(params.durationMinutes ? { durationMinutes: params.durationMinutes } : {}),
      ...(params.attorneyId ? { attorneyId: params.attorneyId } : {}),
    });
    const accepted = this.#asSeenBy(actor, this.#store.markAccepted(id, actor.id, appointment.id, this.#now()));
    this.#auditLog.append({
      actor,
      matterId: appointment.matterId,
      action: "booking_request_accepted",
      detail: `request=${id} appointment=${appointment.id} start=${appointment.startTime} attorney=${appointment.attorneyId}`,
    });
    if (this.#matters) openProspectiveMatter(this.#matters, this.#auditLog, actor, request, appointment.attorneyId);
    return accepted;
  }

  decline(actor: Actor, id: string, reason?: string): BookingRequest {
    this.#requireStaff(actor);
    const declined = this.#asSeenBy(actor, this.#store.markDeclined(id, actor.id, reason, this.#now()));
    this.#auditLog.append({
      actor,
      matterId: undefined,
      action: "booking_request_declined",
      detail: `request=${id}${declined.declineReason ? ` reason=${declined.declineReason}` : ""}`,
    });
    return declined;
  }

  #requireStaff(actor: Actor): void {
    if (!STAFF_ROLES.has(actor.role)) {
      throw new AccessDeniedError("booking requests are for firm staff");
    }
  }
}

/** The matter id an accepted booking request's consultation is booked under. */
export function prospectiveMatterId(requestId: string): string {
  return `prospective-${requestId}`;
}

/**
 * Accepting a request books a consultation under `prospective-<id>`, and
 * nothing used to write a matter record for it. So the person the firm
 * agreed to meet, and the other side they named, were never screened
 * again: not by a later conflicts check, not by the firm-wide audit, not
 * when another matter added either of them as a party. Rule 1.18 gives a
 * prospective client duties of their own from the consultation on, and
 * the firm can't honour a conflict it has no record of.
 *
 * The record says only what the form collected: who asked, how to reach
 * them, what kind of matter, and who the other party is. It's
 * `prospective`, which a conflicts check treats as live, and it's left
 * alone if one already exists under that id.
 */
function openProspectiveMatter(
  matters: MatterStore,
  auditLog: AuditLog,
  actor: Actor,
  request: BookingRequest,
  attorneyId: string | undefined,
  backfilled = false,
): boolean {
  const matterId = prospectiveMatterId(request.id);
  if (matters.get(matterId)) return false;
  const parties: MatterPartyInput[] = [
    { name: request.name, role: "client", email: request.email, phone: request.phone, note: "Asked for a consultation online" },
  ];
  if (request.otherPartyName) {
    parties.push({
      name: request.otherPartyName,
      role: "adverse",
      email: undefined,
      phone: undefined,
      note: "Named on the online booking form as the other party",
    });
  }
  const record = matters.upsert(matterId, {
    title: `Consultation — ${request.name} (${BOOKING_MATTER_TYPES[request.matterType]})`,
    status: "prospective",
    ...(attorneyId ? { responsibleAttorneyId: attorneyId } : {}),
    parties,
  });
  auditLog.append({
    actor,
    matterId,
    action: "matter_opened_from_booking",
    detail:
      `request=${request.id} status=${record.status} parties=${record.parties.map((p) => `${p.role}:${p.name}`).join("; ")}` +
      (backfilled ? ` backfilled=true acceptedBy=${request.decidedBy ?? "unknown"}` : ""),
  });
  return true;
}

/**
 * Requests accepted before the record above existed have a consultation
 * and no matter record. Run at boot, whether or not online booking is
 * still switched on, since those consultations happened either way. The
 * responsible attorney isn't known here (it's on the appointment), so an
 * attorney sets it; what matters for screening is the parties. Recorded
 * as the system, with who accepted the request.
 */
export function openMissingProspectiveMatters(store: BookingRequestStore, matters: MatterStore, auditLog: AuditLog): number {
  const system: Actor = { id: "system", role: "system" };
  let opened = 0;
  for (const request of store.list()) {
    if (request.status !== "accepted") continue;
    if (openProspectiveMatter(matters, auditLog, system, request, undefined, true)) opened++;
  }
  return opened;
}
