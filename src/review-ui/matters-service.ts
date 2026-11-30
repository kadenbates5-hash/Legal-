import { createHash } from "node:crypto";
import { assertListLength, assertTextLength, LIST_LIMITS, TEXT_LIMITS } from "../core/text-limits.js";
import { AccessDeniedError, type Actor } from "../core/types.js";
import { isCalendarDate, todayIn } from "../core/calendar-date.js";
import type { AccessControl } from "../core/access-control.js";
import { diffFields, type AuditLog } from "../core/audit.js";
import {
  addYears,
  checkedRetentionYears,
  billingEmailFor,
  clientPhoneFor as clientPhoneForMatter,
  withoutRestrictedMaterial,
  type Matter,
  type MatterInput,
  type MatterStore,
} from "../core/matters.js";
import type { TrustLedger } from "../core/trust-ledger.js";
import type { InvoiceStore } from "../core/invoicing.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import { MAX_UPCOMING_HORIZON_DAYS, type DeadlineTracker } from "../core/deadline.js";
import {
  normalizeName,
  redactRestrictedHit,
  type ConflictAuditReport,
  type ConflictCheckResult,
  type ConflictChecker,
  type ConflictHit,
} from "../core/conflicts.js";
import type { MatterParty, PartyRole } from "../core/matters.js";

/**
 * What a save screened: the client and adverse parties new to the record
 * (or whose side changed), checked against every other matter. Returned
 * with the save, never instead of it.
 */
export interface NewPartyScreen {
  /** How many parties were screened. */
  screened: number;
  hits: ConflictHit[];
  requiresAttorneyReview: boolean;
}

/**
 * The client and adverse parties on `after` that `before` didn't have on
 * that side: someone newly added, or someone moved from related to
 * adverse, or from adverse to client. Compared by normalized name, so
 * "Smith, John" saved again as "John Smith" isn't new. Related parties
 * aren't screened, the same scope as the firm-wide audit.
 */
export function partiesNewToRecord(before: readonly MatterParty[] | undefined, after: readonly MatterParty[]): MatterParty[] {
  const key = (p: MatterParty) => `${String(p.role).trim().toLowerCase()}::${normalizeName(p.name).normalized}`;
  const had = new Set((before ?? []).map(key));
  const seen = new Set<string>();
  return after.filter((p) => {
    const role = String(p.role).trim().toLowerCase();
    if (role !== "client" && role !== "adverse") return false;
    const k = key(p);
    if (had.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Refusing to close a matter isn't a malformed request or an access
 * problem — it's the ledger saying no, so it gets its own type and a 409.
 */
export class MatterClosingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MatterClosingError";
  }
}

/** Plain dollars for a message, without pulling the invoice renderer into this file. */
function formatCentsPlain(cents: number): string {
  return `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function requireLegalStaff(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`matters and conflicts are paralegal/attorney-only (got role '${actor.role}')`);
  }
}

function requireAttorney(actor: Actor, what: string): void {
  if (actor.role !== "attorney") {
    throw new AccessDeniedError(`${what} is attorney-only (got role '${actor.role}')`);
  }
}

/**
 * Backs the "Matters" and "Conflicts" panels.
 *
 * Two different access shapes live here on purpose, because the two
 * features have genuinely different requirements:
 *
 * - **Matter records** are matter-scoped like everything else. Reading or
 *   editing one goes through `AccessControl`, so a paralegal still only
 *   sees the matter they're assigned to.
 * - **Conflict checking is deliberately *not* matter-scoped.** ABA Model
 *   Rule 1.10 imputes one lawyer's conflict to the entire firm, so a
 *   check that only searched the caller's own matters would give a
 *   dangerously clean answer. Instead the check searches everything and
 *   the *result* is limited to what a conflicts check has to reveal:
 *   which matter matched, its title/status, and the matching party. That
 *   is the minimum needed to discharge the duty, and it's why running a
 *   check is logged to the audit trail every time.
 */
export interface ConflictCheckInput {
  names: string[];
  roleByName?: Record<string, PartyRole>;
  excludeMatterId?: string;
}

/**
 * A matter as flat, comparable fields. Parties are grouped by role and
 * joined into one string per role, so an audit entry reads "adverseParties:
 * 'The State' → 'The State, Acme Inc.'" rather than a JSON blob nobody
 * will read.
 */
function flattenMatter(matter: Matter): Record<string, unknown> {
  // Returns undefined rather than "" when a role has no parties, so the
  // audit diff reads "cleared" instead of showing an empty cell that
  // could equally mean "unchanged" or "set to blank".
  const named = (role: string) =>
    matter.parties
      .filter((p) => p.role === role)
      .map((p) => (p.email ? `${p.name} <${p.email}>` : p.name))
      .join(", ") || undefined;
  // Who is in the high-sensitivity tier is its own field, so marking a
  // party, or taking the mark off, is in the diff even when no name changed.
  const restricted = matter.parties
    .filter((p) => p.highSensitivity)
    .map((p) => p.name)
    .join(", ") || undefined;
  return {
    title: matter.title,
    status: matter.status,
    practiceAreaId: matter.practiceAreaId,
    responsibleAttorneyId: matter.responsibleAttorneyId,
    description: matter.description,
    court: matter.court,
    caseNumber: matter.caseNumber,
    opposingCounsel: matter.opposingCounsel,
    clientCitizenship: matter.clientCitizenship,
    keyDates: matter.keyDates.map((d) => `${d.label}: ${d.date}`).join(", ") || undefined,
    clients: named("client"),
    adverseParties: named("adverse"),
    relatedParties: named("related"),
    highSensitivityParties: restricted,
    // The notes themselves stay out of the audit log, which is permanent,
    // exported as CSV and read in investigations: the entry says they
    // changed, and how long they are, never what they say.
    restrictedNotes: matter.restrictedNotes
      ? `(restricted, ${matter.restrictedNotes.length.toLocaleString("en-US")} characters, ${createHash("sha256").update(matter.restrictedNotes).digest("hex").slice(0, 8)})`
      : undefined,
  };
}

export class MattersService {
  #store: MatterStore;
  #checker: ConflictChecker;
  #accessControl: AccessControl;
  #auditLog: AuditLog;

  #trust: TrustLedger | undefined;
  #invoices: InvoiceStore | undefined;
  #workProducts: WorkProductStore | undefined;
  #deadlines: DeadlineTracker | undefined;
  #retentionYears: number;
  #timeZone: string | undefined;

  constructor(params: {
    store: MatterStore;
    checker: ConflictChecker;
    accessControl: AccessControl;
    auditLog: AuditLog;
    /** Closing a matter checks this: client funds still held block the close outright. */
    trust?: TrustLedger;
    /** Consulted for closing *warnings* only — an unpaid bill never blocks a close. */
    invoices?: InvoiceStore;
    workProducts?: WorkProductStore;
    /** Also for warnings: what closing does to the matter's tracked deadlines. */
    deadlines?: DeadlineTracker;
    /** How long a closed file is kept. 0 records no retention date at all. */
    retentionYears?: number;
    /**
     * The firm's zone, for the day a file closes and the day retention
     * runs out. Absent, UTC — which closed a New York file at 8pm on the
     * next day, and so kept it a day longer than the period said.
     */
    timeZone?: string;
  }) {
    this.#store = params.store;
    this.#checker = params.checker;
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
    this.#trust = params.trust;
    this.#invoices = params.invoices;
    this.#workProducts = params.workProducts;
    this.#deadlines = params.deadlines;
    this.#retentionYears = checkedRetentionYears(params.retentionYears, "retentionYears");
    this.#timeZone = params.timeZone;
  }

  /** Matter records the caller can actually open, so a paralegal sees only their own. */
  list(actor: Actor): Matter[] {
    requireLegalStaff(actor);
    return this.#store
      .listAll()
      .filter((m) => this.#canSee(actor, m.matterId))
      .map((m) => this.#asSeenBy(actor, m));
  }

  get(actor: Actor, matterId: string): Matter {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const matter = this.#store.get(matterId);
    if (!matter) throw new Error(`no matter '${matterId}'`);
    return this.#asSeenBy(actor, matter);
  }

  /**
   * The record without its high-sensitivity parties and restricted notes,
   * for someone outside that tier on this matter. Left out, not marked as
   * withheld: "one party hidden" is itself the disclosure the tier exists
   * to prevent.
   */
  #asSeenBy(actor: Actor, matter: Matter): Matter {
    return this.#accessControl.permits(actor, matter.matterId, "high_sensitivity") ? matter : withoutRestrictedMaterial(matter);
  }

  /**
   * The one client-facing address on record for a matter — restricted
   * to the `"system"` machine credential, same gate as
   * `SchedulingService.recordCalendarSync`/`confirmDeadline`'s
   * calendar-system source. Exists solely so the appointment-reminder
   * sending job has somewhere to mail a reminder without going through
   * the ordinary paralegal/attorney `case_file` gate `get()` enforces —
   * a client's email address is a narrower thing to hand a machine
   * credential than the whole matter record (adverse parties, status,
   * description). Never audited on its own, same as
   * `InvoicingService`'s internal `#clientEmail` — it's supporting data
   * for a read that's already accounted for, not a new disclosure
   * surface.
   */
  clientEmailFor(actor: Actor, matterId: string): string | undefined {
    if (actor.role !== "system") {
      throw new AccessDeniedError(`reading a matter's client email requires the system credential (got role '${actor.role}')`);
    }
    return billingEmailFor(this.#store.get(matterId));
  }

  /**
   * Same gate and reasoning as `clientEmailFor`, for SMS appointment
   * reminders (see `integrations/appointment-reminders.ts`) instead of
   * email.
   */
  clientPhoneFor(actor: Actor, matterId: string): string | undefined {
    if (actor.role !== "system") {
      throw new AccessDeniedError(`reading a matter's client phone requires the system credential (got role '${actor.role}')`);
    }
    return clientPhoneForMatter(this.#store.get(matterId));
  }

  /**
   * Same gate and reasoning as `clientEmailFor`, for the other side of a
   * matter: the deadline-alert digest (see `integrations/deadline-
   * alerts.ts`) needs *who* is responsible for a matter to route to
   * them, not the matter record's full contents (adverse parties,
   * status, description). `responsibleAttorneyId` is a staff `actorId`,
   * not an email — the sending job resolves that to an address itself
   * via the staff directory, same as it already fetches a client's
   * email separately from who the client is.
   */
  responsibleAttorneyIdFor(actor: Actor, matterId: string): string | undefined {
    if (actor.role !== "system") {
      throw new AccessDeniedError(`reading a matter's responsible attorney requires the system credential (got role '${actor.role}')`);
    }
    return this.#store.get(matterId)?.responsibleAttorneyId;
  }

  /**
   * Creating or editing a matter record — including who the client and
   * adverse parties are — is attorney-only. Those fields are the input to
   * every future conflicts check, so letting them be edited more widely
   * would let someone quietly weaken the firm's screening.
   */
  upsert(actor: Actor, matterId: string, input: MatterInput): Matter & { newPartyScreen?: NewPartyScreen } {
    requireAttorney(actor, "editing a matter record");
    // Read the record *before* the write, so the audit entry can say what
    // actually changed rather than only that something did. Party lists
    // matter most here: they are the input to every future conflicts
    // check, and "who quietly removed the adverse party" is precisely
    // the question this log has to be able to answer.
    const before = this.#store.get(matterId);
    const record = this.#store.upsert(matterId, input);
    const changes = diffFields(
      before ? flattenMatter(before) : undefined,
      flattenMatter(record),
      [
        "title",
        "status",
        "practiceAreaId",
        "responsibleAttorneyId",
        "description",
        "court",
        "caseNumber",
        "opposingCounsel",
        "clientCitizenship",
        "keyDates",
        "clients",
        "adverseParties",
        "relatedParties",
        "highSensitivityParties",
        "restrictedNotes",
      ],
    );
    this.#auditLog.append({
      actor,
      matterId: record.matterId,
      action: before ? "matter_record_updated" : "matter_record_created",
      detail: `status=${record.status} parties=${record.parties.length}`,
      ...(changes.length ? { changes } : {}),
    });
    const newPartyScreen = this.#screenNewParties(actor, before, record);
    return newPartyScreen ? { ...record, newPartyScreen } : record;
  }

  /**
   * A party added to a matter after it was opened was screened by nobody
   * until someone next ran the firm-wide audit, and that's how a firm ends
   * up on both sides of someone. So a save screens every client and
   * adverse party new to the record, against every other matter (Rule
   * 1.10 makes that the scope). It never blocks the save: the party is
   * on the matter either way, and refusing to record them would hide the
   * conflict rather than remove it. Audited with the counts; the names
   * are already in the save's own diff.
   */
  #screenNewParties(actor: Actor, before: Matter | undefined, after: Matter): NewPartyScreen | undefined {
    const added = partiesNewToRecord(before?.parties, after.parties);
    if (added.length === 0) return undefined;
    const result = this.#checker.check({
      names: added.map((p) => p.name),
      roleByName: Object.fromEntries(added.map((p) => [p.name, p.role])),
      excludeMatterId: after.matterId,
    });
    const count = (severity: ConflictHit["severity"]) => result.hits.filter((h) => h.severity === severity).length;
    this.#auditLog.append({
      actor,
      matterId: after.matterId,
      action: "matter_new_parties_screened",
      detail:
        `parties=${added.length} hits=${result.hits.length} direct=${count("direct")} formerClient=${count("former_client")} ` +
        `requiresAttorneyReview=${result.requiresAttorneyReview}`,
    });
    return {
      screened: added.length,
      hits: result.hits.map((h) => (h.restricted && !this.#accessControl.permits(actor, h.matterId, "high_sensitivity") ? redactRestrictedHit(h) : h)),
      requiresAttorneyReview: result.requiresAttorneyReview,
    };
  }

  /**
   * Closes a matter.
   *
   * The one rule enforced in code rather than asked of a human:
   * **a matter holding client funds in trust cannot be closed.** Closing
   * a file with the client's money still in the trust account is how
   * balances become unclaimed funds — money the firm is holding for
   * someone it has stopped dealing with, which in most jurisdictions
   * triggers escheat obligations and is a reliable way to fail a trust
   * audit. The money must be refunded or applied to an invoice first,
   * both of which the Trust and Invoices panels already do.
   *
   * Everything else is reported as a **warning**, not a block. An
   * unpaid invoice is a perfectly ordinary reason to close a matter and
   * keep chasing the debt; work product still awaiting review may
   * genuinely no longer need it. Those are the closing attorney's calls,
   * and refusing them would just teach people to route around this.
   */
  close(
    actor: Actor,
    matterId: string,
    params: { closingNote: string; retentionYears?: number },
  ): { matter: Matter; warnings: string[] } {
    requireAttorney(actor, "closing a matter");
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const existing = this.#store.get(matterId);
    if (existing?.status === "closed") throw new Error(`matter '${matterId}' is already closed`);
    if (!params.closingNote.trim()) throw new Error("closing a matter needs a note recording its disposition");

    const trustBalance = this.#trust?.balanceForMatter(matterId) ?? 0;
    if (trustBalance > 0) {
      throw new MatterClosingError(
        `matter '${matterId}' still holds ${formatCentsPlain(trustBalance)} of the client's money in trust. ` +
          "Refund it or apply it to an invoice before closing — a closed file with client funds in it becomes unclaimed property.",
      );
    }

    const closedOn = todayIn(this.#timeZone);
    const warnings = this.#closingWarnings(matterId, closedOn);
    const years =
      params.retentionYears === undefined ? this.#retentionYears : checkedRetentionYears(params.retentionYears, "retentionYears");
    const matter = this.#store.upsert(matterId, {
      status: "closed",
      closingNote: params.closingNote.trim(),
      ...(years > 0 ? { retentionUntil: addYears(closedOn, years) } : {}),
    });

    this.#auditLog.append({
      actor,
      matterId,
      action: "matter_closed",
      detail:
        `note=${params.closingNote.trim()} retentionUntil=${matter.retentionUntil ?? "none"}` +
        (warnings.length ? ` warnings=${warnings.length}` : ""),
    });
    return { matter, warnings };
  }

  /** Reopening is attorney-only and audited: a closed file is a statement, and unmaking it should be visible. */
  reopen(actor: Actor, matterId: string, reason: string): Matter {
    requireAttorney(actor, "reopening a matter");
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    if (!reason.trim()) throw new Error("reopening a matter needs a reason");
    assertTextLength(reason, "a reason for reopening", TEXT_LIMITS.reason);
    const matter = this.#store.upsert(matterId, { status: "open" });
    this.#auditLog.append({ actor, matterId, action: "matter_reopened", detail: `reason=${reason.trim()}` });
    return matter;
  }

  /**
   * Closed matters whose retention period has run out.
   *
   * A list, never an action. What happens next — notifying the client,
   * transferring the file, destroying it — is a judgement with notice
   * obligations attached and differs by jurisdiction. Software's job
   * here is to stop a firm from keeping everything forever by default
   * because nobody remembered to look.
   */
  listRetentionDue(actor: Actor, asOf: Date = new Date()): Matter[] {
    requireAttorney(actor, "reviewing file retention");
    const today = todayIn(this.#timeZone, asOf);
    return this.#store
      .listAll()
      .filter((m) => m.status === "closed" && m.retentionUntil && m.retentionUntil <= today)
      .sort((a, b) => (a.retentionUntil ?? "").localeCompare(b.retentionUntil ?? ""));
  }

  /** What an attorney should know before closing — surfaced, never enforced. */
  #closingWarnings(matterId: string, today: string): string[] {
    const warnings: string[] = [];

    // Coming due keeps a closed matter's deadline only while a date
    // proposed for it is still ahead, so say what closing does to each.
    const deadlines = (this.#deadlines?.listUpcoming({ today, withinDays: MAX_UPCOMING_HORIZON_DAYS }) ?? []).filter(
      (d) => d.matterId === matterId,
    );
    const ahead = deadlines.filter((d) => d.calculations.some((c) => isCalendarDate(c.date) && c.date >= today));
    if (ahead.length > 0) {
      const which = ahead.map((d) => `${d.type.replaceAll("_", " ")} on ${d.date}`).join(", ");
      warnings.push(
        `${ahead.length} tracked deadline(s) are still ahead (${which}). They stay on Coming due, marked as on a closed matter, until they pass — check none is a deadline the closing itself starts, like an appeal.`,
      );
    }
    const passedUnchecked = deadlines.filter((d) => !ahead.includes(d) && d.confirmationState !== "confirmed");
    if (passedUnchecked.length > 0) {
      warnings.push(
        `${passedUnchecked.length} tracked deadline(s) passed without two sources ever confirming the date. Closing takes them off Coming due.`,
      );
    }

    const outstanding = (this.#invoices?.listByMatter(matterId) ?? []).filter(
      (i) => (i.status === "sent" || i.status === "partially_paid") && this.#invoices!.totals(i.id).balanceCents > 0,
    );
    if (outstanding.length > 0) {
      const due = outstanding.reduce((sum, i) => sum + this.#invoices!.totals(i.id).balanceCents, 0);
      warnings.push(
        `${outstanding.length} unpaid invoice(s) totalling ${formatCentsPlain(due)} — closing the matter doesn't write the debt off, but nobody will be watching the receivables list for it.`,
      );
    }

    const pending = (this.#workProducts?.listByMatter(matterId) ?? []).filter(
      (wp) => wp.status === "draft" || wp.status === "pending_review" || wp.status === "revision_requested",
    );
    if (pending.length > 0) {
      warnings.push(`${pending.length} work product(s) never finished review — they will stay in the file unreleased.`);
    }

    return warnings;
  }

  /**
   * Runs a firm-wide conflicts check. Logged unconditionally: being able
   * to show *that* a check was run, by whom, over which names, is part of
   * the point — it's the evidence the obligation was discharged.
   */
  checkConflicts(actor: Actor, input: ConflictCheckInput): ConflictCheckResult {
    requireLegalStaff(actor);
    // Every name checked goes into the audit entry, which is never shortened.
    assertListLength(input.names, "a conflicts check", LIST_LIMITS.conflictNames);
    for (const name of input.names) assertTextLength(name, "a name to check", TEXT_LIMITS.name);
    const result = this.#checker.check({
      names: input.names,
      ...(input.roleByName ? { roleByName: input.roleByName } : {}),
      ...(input.excludeMatterId ? { excludeMatterId: input.excludeMatterId } : {}),
    });
    const restricted = result.hits.filter((h) => h.restricted).length;
    this.#auditLog.append({
      actor,
      matterId: input.excludeMatterId,
      action: "conflict_check_run",
      detail:
        `names=${input.names.join("; ")} hits=${result.hits.length} ` +
        `requiresAttorneyReview=${result.requiresAttorneyReview}` +
        (restricted ? ` restricted=${restricted}` : ""),
    });
    // Every hit stays in the result, since a conflict doesn't stop at the
    // tier; a hit on a restricted party just doesn't say who, to anyone
    // outside the tier on that matter.
    return {
      ...result,
      hits: result.hits.map((h) => (h.restricted && !this.#accessControl.permits(actor, h.matterId, "high_sensitivity") ? redactRestrictedHit(h) : h)),
    };
  }

  /**
   * Screens the firm's whole book against itself — who is on both sides
   * of the firm's matters right now. Read-only: it changes no record and
   * clears nothing.
   *
   * Attorney-only, unlike `checkConflicts`. A check answers a question
   * about the names someone typed in; this lays out every cross-matter
   * relationship the firm has, which is the full party list of every
   * matter by another route — the same reason file retention and the
   * audit log are attorney-only. Every run is audited with its counts,
   * because "when did the firm last look, and what did it find" is
   * exactly what a later inquiry asks.
   */
  auditConflicts(actor: Actor): ConflictAuditReport {
    requireAttorney(actor, "the firm-wide conflicts audit");
    const report = this.#checker.audit();
    const c = report.countsBySeverity;
    this.#auditLog.append({
      actor,
      matterId: undefined,
      action: "conflicts_audit_run",
      detail:
        `matters=${report.mattersScanned} parties=${report.partiesCompared} findings=${report.totalFindings} ` +
        `current=${c.current_adversity} formerClient=${c.former_client_adversity} past=${c.past_adversity} review=${c.review}`,
    });
    return report;
  }

  /** For filtering a listing: the same decision as `authorize()`, with no entry per row. */
  #canSee(actor: Actor, matterId: string): boolean {
    return this.#accessControl.permits(actor, matterId, "case_file");
  }
}
