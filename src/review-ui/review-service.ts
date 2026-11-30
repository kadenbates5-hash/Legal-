import { AccessDeniedError, ReviewGateError, type Actor } from "../core/types.js";
import type { WorkProduct, WorkProductStatus } from "../core/review-gate.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import { isCalendarDate, todayIn } from "../core/calendar-date.js";
import type { MatterStatus } from "../core/matters.js";
import {
  DEADLINE_REQUIRES_REDUNDANT_VERIFICATION_FLAG,
  type DeadlineConflict,
  type DeadlineStatus,
  type DeadlineTracker,
  type UpcomingDeadline,
  type DeadlineType,
} from "../core/deadline.js";

/**
 * Application layer behind the attorney review-gate UI (§8 build order
 * step 5). `review-gate.ts` already guards the status-transition methods
 * (`approve`/`release`/etc. throw for a non-attorney actor), but reading
 * and listing work product is unguarded at that layer since it's meant to
 * be usable by the drafting agents that create it. This service is the
 * attorney-facing surface specifically, so every method here — including
 * plain reads — requires an attorney actor. A receptionist or paralegal
 * credential should never reach this API at all, not just be blocked on
 * the mutating calls.
 */
export interface WorkProductSummary {
  id: string;
  matterId: string;
  kind: string;
  status: WorkProductStatus;
  flags: string[];
  /** In the high-sensitivity tier — the Review Queue is attorney-only, and every attorney is in it. */
  highSensitivity?: boolean;
}

export interface WorkProductDetail extends WorkProductSummary {
  content: string;
  history: WorkProduct["history"];
  /**
   * The calculated deadline the draft carries, and where its verification
   * stands — so the reviewer sees which date the deadline flag is about
   * instead of being asked to name one.
   */
  deadline?: { type: DeadlineType; date: string; state: DeadlineStatus["state"]; confirmedDate?: string };
}

function requireAttorney(actor: Actor): void {
  if (actor.role !== "attorney") {
    throw new AccessDeniedError(`review-gate UI is attorney-only (got role '${actor.role}')`);
  }
}

function summarize(wp: WorkProduct): WorkProductSummary {
  return {
    id: wp.id,
    matterId: wp.matterId,
    kind: wp.kind,
    status: wp.status,
    flags: [...wp.flags],
    ...(wp.highSensitivity ? { highSensitivity: true } : {}),
  };
}

function detail(wp: WorkProduct, tracker: DeadlineTracker | undefined): WorkProductDetail {
  const base: WorkProductDetail = { ...summarize(wp), content: wp.content, history: wp.history };
  if (!wp.deadline) return base;
  const status = tracker?.status(wp.matterId, wp.deadline.type);
  return {
    ...base,
    deadline: {
      type: wp.deadline.type,
      date: wp.deadline.date,
      state: status?.state ?? "unconfirmed",
      ...(status?.state === "confirmed" ? { confirmedDate: status.date } : {}),
    },
  };
}

/** Two weeks: far enough to act on a court date, close enough that the list stays short enough to read. */
export const DEFAULT_DEADLINE_HORIZON_DAYS = 14;

/**
 * Higher is more urgent. Time pressure dominates, but an unverified date
 * carries its own weight that grows as the date approaches — because the
 * window in which the verification could still change anything is what's
 * actually closing.
 */
function deadlineUrgency(deadline: UpcomingDeadline): number {
  // 0 days away scores 100, 14 days away scores ~0; already overdue
  // scores above 100 and keeps climbing.
  const timePressure = 100 - deadline.daysAway * 7;
  const verificationRisk =
    deadline.confirmationState === "conflict" ? 60 : deadline.confirmationState === "unconfirmed" ? 40 : 0;
  return timePressure + verificationRisk;
}

export class ReviewGateService {
  #store: WorkProductStore;
  #deadlineTracker: DeadlineTracker | undefined;
  /** The firm's zone, so "today" on the Coming due list is the firm's day — absent, UTC's. */
  #timeZone: string | undefined;
  #matterStatus: ((matterId: string) => MatterStatus | undefined) | undefined;

  constructor(
    store: WorkProductStore,
    deadlineTracker?: DeadlineTracker,
    options: {
      timeZone?: string;
      /** A matter's status from its record, so Coming due can tell a closed file from a live one. */
      matterStatus?: (matterId: string) => MatterStatus | undefined;
    } = {},
  ) {
    this.#store = store;
    this.#deadlineTracker = deadlineTracker;
    this.#timeZone = options.timeZone;
    this.#matterStatus = options.matterStatus;
  }

  listPendingReview(actor: Actor): WorkProductSummary[] {
    requireAttorney(actor);
    return this.#store.listByStatus("pending_review").map(summarize);
  }

  listAll(actor: Actor): WorkProductSummary[] {
    requireAttorney(actor);
    return this.#store.listAll().map(summarize);
  }

  get(actor: Actor, id: string): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);
    return detail(wp, this.#deadlineTracker);
  }

  approve(actor: Actor, id: string): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);
    wp.approve(actor);
    return detail(wp, this.#deadlineTracker);
  }

  reject(actor: Actor, id: string, reason: string): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);
    wp.reject(actor, reason);
    return detail(wp, this.#deadlineTracker);
  }

  requestRevision(actor: Actor, id: string, note: string): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);
    wp.requestRevision(actor, note);
    return detail(wp, this.#deadlineTracker);
  }

  release(actor: Actor, id: string): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);
    wp.release(actor);
    return detail(wp, this.#deadlineTracker);
  }

  /**
   * Clearing the deadline-redundancy flag specifically requires the
   * deadline to actually be `"confirmed"` by the tracker (two independent
   * sources agreeing) — an attorney can't just wave it through the way
   * they can any other flag, because that flag exists to enforce §3's
   * "never single-sourced" rule, not just to prompt a second look.
   */
  clearFlag(actor: Actor, id: string, flag: string, deadlineType?: DeadlineType): WorkProductDetail {
    requireAttorney(actor);
    const wp = this.#requireWorkProduct(id);

    if (flag === DEADLINE_REQUIRES_REDUNDANT_VERIFICATION_FLAG) {
      // The deadline checked is the one the draft calculated. It used to be
      // whichever type the attorney named, so a deadline already confirmed
      // on the matter for some other reason (the arraignment) cleared a
      // draft whose own date (the speedy-trial cutoff) nobody had checked.
      const carried = wp.deadline;
      if (carried && deadlineType && deadlineType !== carried.type) {
        throw new ReviewGateError(
          `cannot clear '${flag}': this draft's deadline is '${carried.type}' (${carried.date}), not '${deadlineType}'`,
        );
      }
      const type = carried?.type ?? deadlineType;
      if (!type) {
        throw new ReviewGateError("clearing the deadline flag requires specifying which deadlineType it confirms");
      }
      const status = this.#deadlineTracker?.status(wp.matterId, type);
      if (!status || status.state !== "confirmed") {
        throw new ReviewGateError(
          `cannot clear '${flag}': deadline '${type}' for matter '${wp.matterId}' is not yet confirmed by two independent sources`,
        );
      }
      if (carried && status.date !== carried.date) {
        throw new ReviewGateError(
          `cannot clear '${flag}': '${type}' is confirmed for ${status.date}, but this draft says ${carried.date}`,
        );
      }
      // A draft saved before it kept its deadline: the type named must at
      // least be one the drafting agent calculated on this matter.
      if (!carried && !status.calculations.some((c) => c.source === "agent")) {
        throw new ReviewGateError(
          `cannot clear '${flag}': no '${type}' deadline was calculated while drafting on matter '${wp.matterId}'`,
        );
      }
    }

    wp.clearFlag(actor, flag);
    return detail(wp, this.#deadlineTracker);
  }

  /**
   * Records an independent (human or calendar-system) deadline calculation
   * — never "agent". The source and the actor's role must match: a
   * `calendar_system` confirmation must come from the calendar
   * integration's own credential (role `"system"`, authenticated via
   * `AuthService.verifySystemApiKey` — see `review-ui/server.ts`), not
   * from an attorney who merely picked "calendar_system" in a dropdown.
   * Without this, "two independent sources" in `core/deadline.ts` would be
   * enforceable in name only — any human could self-report as the second,
   * supposedly-independent source.
   */
  confirmDeadline(actor: Actor, matterId: string, type: DeadlineType, date: string, source: "human" | "calendar_system"): DeadlineStatus {
    if (source === "calendar_system") {
      if (actor.role !== "system") {
        throw new AccessDeniedError(
          "a 'calendar_system' confirmation requires the calendar integration's own credential, not a human actor",
        );
      }
    } else {
      requireAttorney(actor);
    }
    if (!this.#deadlineTracker) {
      throw new Error("no deadline tracker configured");
    }
    return this.#deadlineTracker.record({
      matterId,
      type,
      date,
      source,
      note: `recorded by ${actor.id}`,
      // Carried so two different attorneys count as two independent
      // checks — see `independenceKey` in core/deadline.ts.
      recordedBy: actor.id,
    });
  }

  /**
   * What a deadline needs before it counts as confirmed, phrased for a
   * human rather than as a state name. A panel that only says
   * "unconfirmed" leaves people guessing what would fix it — and the
   * commonest answer ("someone else needs to check this") is not
   * something anyone would infer from the word.
   */
  deadlineVerificationHint(actor: Actor, matterId: string, type: DeadlineType): string {
    requireAttorney(actor);
    if (!this.#deadlineTracker) return "No deadline tracker is configured.";
    const status = this.#deadlineTracker.status(matterId, type);
    if (status.calculations.length === 0) return "Nothing recorded for this deadline yet.";
    if (status.state === "confirmed") return "Confirmed — two independent sources agree on this date.";
    if (status.state === "conflict") {
      const dates = [...new Set(status.calculations.map((c) => c.date))].sort();
      return `Sources disagree: ${dates.join(" and ")}. Find out which is right — this is not resolved by picking one.`;
    }
    const sources = this.#deadlineTracker.independentSources(matterId, type);
    const only = sources[0] ?? "";
    if (only === "agent") {
      return "Calculated by the agent only. A person or the calendar integration must independently confirm it before it counts.";
    }
    if (only === "calendar_system") {
      return "Seen on the calendar only. Someone here should independently confirm the date.";
    }
    return only === `human:${actor.id}`
      ? "You recorded this. It needs a second, independent check — a colleague confirming the same date, or the calendar integration."
      : "Recorded by one person. Confirming it yourself will complete the second, independent check.";
  }

  getDeadlineStatus(actor: Actor, matterId: string, type: DeadlineType): DeadlineStatus {
    requireAttorney(actor);
    return this.#deadlineTracker?.status(matterId, type) ?? { state: "unconfirmed", calculations: [] };
  }

  listDeadlineConflicts(actor: Actor): DeadlineConflict[] {
    requireAttorney(actor);
    return this.#deadlineTracker?.listConflicts() ?? [];
  }

  /**
   * What is coming due, with the risk ranking that makes the list worth
   * looking at.
   *
   * Sorted by **urgency, not date**. A deadline eight days out that two
   * sources disagree about, or that only one source has ever seen, is a
   * worse position to be in than a confirmed deadline tomorrow: the
   * confirmed one is a task, the unconfirmed one is a question nobody
   * has asked yet, and the time left to ask it is running out. Ranking
   * purely by date would bury exactly the rows that need attention.
   *
   * `today` is a parameter so a caller can pass the firm's own local
   * date rather than the server's — same reasoning as the time clock.
   *
   * Also reachable by the `"system"` machine credential, on top of the
   * ordinary attorney gate — see "Proactive deadline-risk alerts" in
   * CLAUDE.md: the alert-sending job needs the same firm-wide, risk-ranked
   * view an attorney sees on the Deadlines panel, not a second, weaker
   * accessor. This is an inline check rather than a change to
   * `requireAttorney()` itself, which every other method here still uses
   * unmodified and must stay strictly attorney-only.
   *
   * **A closed matter's passed deadlines are history, not risk.** Kept on
   * the list, they sat near the top as overdue for ever, in the panel,
   * the daily digest and the calendar file, burying the live ones under
   * files nobody would work again. A deadline on a closed matter is left
   * out once every date proposed for it has passed. One still ahead stays,
   * marked `matterClosed`, since a file closes on judgment and the appeal
   * window opens after. Read live, so reopening brings them back.
   */
  listUpcomingDeadlines(
    actor: Actor,
    options: { withinDays?: number; today?: string } = {},
  ): (UpcomingDeadline & { urgency: number; matterClosed?: true })[] {
    if (actor.role !== "attorney" && actor.role !== "system") {
      throw new AccessDeniedError(`review-gate UI is attorney-only (got role '${actor.role}')`);
    }
    const today = options.today ?? todayIn(this.#timeZone);
    const withinDays = options.withinDays ?? DEFAULT_DEADLINE_HORIZON_DAYS;
    const upcoming = this.#deadlineTracker?.listUpcoming({ today, withinDays }) ?? [];

    return upcoming
      .flatMap((d) => {
        if (this.#matterStatus?.(d.matterId) !== "closed") return [d];
        const stillAhead = d.calculations.some((c) => isCalendarDate(c.date) && c.date >= today);
        return stillAhead ? [{ ...d, matterClosed: true as const }] : [];
      })
      .map((d) => ({ ...d, urgency: deadlineUrgency(d) }))
      .sort((a, b) => b.urgency - a.urgency || a.date.localeCompare(b.date));
  }

  #requireWorkProduct(id: string): WorkProduct {
    const wp = this.#store.get(id);
    if (!wp) {
      throw new Error(`no work product '${id}'`);
    }
    return wp;
  }
}
