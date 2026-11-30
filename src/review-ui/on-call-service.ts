import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AuditLog } from "../core/audit.js";
import { parseZonedInstant, zonedInstantProblem } from "../core/instant.js";
import { MAX_ON_CALL_REPEAT_WEEKS, MAX_ON_CALL_ROTATION, OnCallError, OnCallRota, type OnCallShift } from "../core/on-call.js";

/**
 * Backs the Schedule panel's "On call for urgent calls" card, and tells
 * the urgent-call pager who to wake (see `core/on-call.ts`).
 *
 * Anyone on staff can read the rota: the receptionist taking a call
 * needs to know who's covering as much as anyone. Adding or removing a
 * shift is attorney-only and audited, since it decides who is paged about
 * an arrest at 2am, and a rota someone could quietly empty is one nobody
 * can rely on.
 */
export interface OnCallPerson {
  actorId: string;
  displayName: string;
  role: string;
  disabled: boolean;
  email?: string;
  phone?: string;
}

export interface OnCallShiftView extends OnCallShift {
  name: string;
  /** The name of whoever had the shift before it was handed over. */
  handedOverFromName?: string;
  /** Covers the moment the list was read. */
  current: boolean;
  /** Which of this person's contacts a page can actually use on this server. */
  pageable: { email: boolean; sms: boolean };
  /** Why a page can't reach them at all, when it can't. */
  unreachableBecause?: string;
}

/** What adding a shift answers: the first week, and how many weeks were added when it repeats. */
export interface AddedOnCallShift extends OnCallShiftView {
  weeksAdded: number;
  /** When the last week ends, for a shift that repeats. */
  lastEndsAt: string;
  /** How many people take turns (1 for one person's pattern). */
  peopleTakingTurns: number;
}

/** An account's phone in the form a text can go to, or undefined. Spaces, dashes, dots and brackets are ignored. */
export function textablePhone(phone: string | undefined): string | undefined {
  const compact = (phone ?? "").replace(/[\s\-().]/g, "");
  return /^\+[1-9]\d{6,14}$/.test(compact) ? compact : undefined;
}

function requireStaff(actor: Actor): void {
  if (actor.role === "system" || actor.role === "client" || actor.role === "anonymous") {
    throw new AccessDeniedError("the on-call rota is for staff");
  }
}

function requireAttorney(actor: Actor, what: string): void {
  if (actor.role !== "attorney") throw new AccessDeniedError(`${what} the on-call rota is attorney-only`);
}

export class OnCallService {
  #rota: OnCallRota;
  #auditLog: AuditLog;
  #person: (actorId: string) => OnCallPerson | undefined;
  #channels: { email: boolean; sms: boolean };
  #timeZone: string | undefined;
  #now: () => Date;

  constructor(params: {
    rota: OnCallRota;
    auditLog: AuditLog;
    /** The account behind an actor id: its name, role, and the contacts on it. */
    person: (actorId: string) => OnCallPerson | undefined;
    /** Which ways of paging this server has: a mail server, and Twilio texting. */
    channels: { email: boolean; sms: boolean };
    /** The firm's zone: a weekly repeat keeps its wall clock. Absent, this machine's. */
    timeZone?: string;
    now?: () => Date;
  }) {
    this.#rota = params.rota;
    this.#auditLog = params.auditLog;
    this.#person = params.person;
    this.#channels = params.channels;
    this.#timeZone = params.timeZone;
    this.#now = params.now ?? (() => new Date());
  }

  /** What's on now and what's coming. Ended shifts stay in the store as a record, but off this list. */
  list(actor: Actor): {
    shifts: OnCallShiftView[];
    channels: { email: boolean; sms: boolean };
    timeZone?: string;
    maxRepeatWeeks: number;
    maxRotation: number;
  } {
    requireStaff(actor);
    const now = this.#now();
    return {
      shifts: this.#rota.listFrom(now).map((s) => this.#view(s, now)),
      channels: { ...this.#channels },
      ...(this.#timeZone ? { timeZone: this.#timeZone } : {}),
      maxRepeatWeeks: MAX_ON_CALL_REPEAT_WEEKS,
      maxRotation: MAX_ON_CALL_ROTATION,
    };
  }

  /**
   * One person's shift (`actorId`), or a rotation (`actorIds`, in turn
   * order), repeated weekly for `repeatWeeks`.
   */
  add(
    actor: Actor,
    input: { actorId?: unknown; actorIds?: unknown; startsAt?: unknown; endsAt?: unknown; note?: unknown; repeatWeeks?: unknown },
  ): AddedOnCallShift {
    requireAttorney(actor, "adding to");
    let people: unknown[];
    if (input.actorIds !== undefined && input.actorIds !== null) {
      if (!Array.isArray(input.actorIds)) throw new OnCallError("actorIds must be a list of the people taking turns, in order");
      people = input.actorIds;
    } else {
      people = [input.actorId];
    }
    if (people.length > MAX_ON_CALL_ROTATION) throw new OnCallError(`at most ${MAX_ON_CALL_ROTATION} people can take turns in one rotation`);
    const actorIds = people.map((p) => this.#staffMember(p).actorId);
    const startsAt = parseZonedInstant(input.startsAt);
    if (!startsAt) throw new OnCallError(zonedInstantProblem("startsAt", input.startsAt));
    const endsAt = parseZonedInstant(input.endsAt);
    if (!endsAt) throw new OnCallError(zonedInstantProblem("endsAt", input.endsAt));
    const weeks = input.repeatWeeks === undefined || input.repeatWeeks === null || input.repeatWeeks === "" ? 1 : Number(input.repeatWeeks);
    const now = this.#now();
    const shifts = this.#rota.addRotation(
      { actorIds, startsAt, endsAt, ...(typeof input.note === "string" ? { note: input.note } : {}), createdBy: actor.id },
      { weeks, ...(this.#timeZone ? { timeZone: this.#timeZone } : {}) },
      now,
    );
    // One entry per week: each is a shift of its own, removable on its own.
    shifts.forEach((shift, k) => {
      this.#auditLog.append({
        actor,
        matterId: undefined,
        action: "on_call_shift_added",
        detail:
          `shift=${shift.id} person=${shift.actorId} from=${shift.startsAt} to=${shift.endsAt}` +
          (shift.seriesId ? ` series=${shift.seriesId} week=${k + 1}/${shifts.length}` : "") +
          (actorIds.length > 1 ? ` turns=${actorIds.join(",")}` : ""),
      });
    });
    const first = shifts[0]!;
    return {
      ...this.#view(first, now),
      weeksAdded: shifts.length,
      lastEndsAt: shifts[shifts.length - 1]!.endsAt,
      peopleTakingTurns: actorIds.length,
    };
  }

  /**
   * Gives a shift to someone else: before it starts, outright; partway
   * through, from now (the first person's shift ends now and stays on the
   * record). Attorney-only and audited, like any change to who is woken.
   */
  handOver(actor: Actor, id: string, input: { actorId?: unknown }): OnCallShiftView {
    requireAttorney(actor, "changing");
    const to = this.#staffMember(input.actorId);
    const before = this.#rota.get(id);
    const now = this.#now();
    const shift = this.#rota.handOver(id, to.actorId, actor.id, now);
    this.#auditLog.append({
      actor,
      matterId: undefined,
      action: "on_call_shift_handed_over",
      detail:
        `shift=${id} from=${before?.actorId ?? "?"} to=${to.actorId}` +
        (shift.id === id ? " before it started" : ` partway, at=${shift.startsAt} new=${shift.id}`) +
        ` until=${shift.endsAt}`,
    });
    return this.#view(shift, now);
  }

  /** Takes a shift off: removed if it hasn't started, ended now if it has (see `OnCallRota.remove`). */
  remove(actor: Actor, id: string): OnCallShiftView & { endedEarly: boolean } {
    requireAttorney(actor, "removing from");
    const now = this.#now();
    const shift = this.#rota.remove(id, now);
    const endedEarly = this.#auditTakenOff(actor, shift);
    return { ...this.#view(shift, now), endedEarly };
  }

  /** Removes a shift and the later weeks of its pattern that haven't ended, each audited. */
  removeFollowing(actor: Actor, id: string): { removed: OnCallShiftView[] } {
    requireAttorney(actor, "removing from");
    const now = this.#now();
    const removed = this.#rota.removeFollowing(id, now);
    for (const shift of removed) this.#auditTakenOff(actor, shift);
    return { removed: removed.map((s) => this.#view(s, now)) };
  }

  /** Audits a shift taken off the rota, and says whether it was ended rather than removed. */
  #auditTakenOff(actor: Actor, shift: OnCallShift): boolean {
    const endedEarly = this.#rota.get(shift.id) !== undefined;
    this.#auditLog.append({
      actor,
      matterId: undefined,
      action: endedEarly ? "on_call_shift_ended_early" : "on_call_shift_removed",
      detail:
        `shift=${shift.id} person=${shift.actorId} from=${shift.startsAt} to=${shift.endsAt}` +
        (shift.seriesId ? ` series=${shift.seriesId}` : ""),
    });
    return endedEarly;
  }

  /**
   * An actor id that is exactly an enabled staff account's: a typo, a
   * client or someone who has left would be a shift that pages nobody.
   */
  #staffMember(value: unknown): OnCallPerson {
    const actorId = typeof value === "string" ? value.trim() : "";
    const person = actorId ? this.#person(actorId) : undefined;
    if (!person || person.actorId !== actorId) throw new OnCallError(`no staff account '${actorId}' — choose someone from the list`);
    if (person.role === "client") throw new OnCallError("a client account can't be on call");
    if (person.disabled) throw new OnCallError(`${person.displayName}'s account is disabled`);
    return person;
  }

  /**
   * Who to page about a call that came in at `at`: the email and texting
   * number on the account of everyone whose shift covers it. A disabled
   * account is skipped. Each address once, however many shifts name it.
   */
  recipientsAt(at: Date): { emails: string[]; phones: string[] } {
    const emails = new Set<string>();
    const phones = new Set<string>();
    for (const shift of this.#rota.onCallAt(at)) {
      const person = this.#person(shift.actorId);
      if (!person || person.disabled) continue;
      if (person.email) emails.add(person.email);
      const phone = textablePhone(person.phone);
      if (phone) phones.add(phone);
    }
    return { emails: [...emails], phones: [...phones] };
  }

  #view(shift: OnCallShift, now: Date): OnCallShiftView {
    const person = this.#person(shift.actorId);
    const t = now.getTime();
    const current = Date.parse(shift.startsAt) <= t && t < Date.parse(shift.endsAt);
    const phone = textablePhone(person?.phone);
    const pageable = {
      email: Boolean(person && !person.disabled && person.email && this.#channels.email),
      sms: Boolean(person && !person.disabled && phone && this.#channels.sms),
    };
    const from = shift.handedOverFrom ? this.#person(shift.handedOverFrom) : undefined;
    return {
      ...shift,
      name: person?.displayName ?? shift.actorId,
      ...(shift.handedOverFrom ? { handedOverFromName: from?.displayName ?? shift.handedOverFrom } : {}),
      current,
      pageable,
      ...(pageable.email || pageable.sms ? {} : { unreachableBecause: this.#whyUnreachable(person) }),
    };
  }

  #whyUnreachable(person: OnCallPerson | undefined): string {
    if (!person) return "this account no longer exists";
    if (person.disabled) return "this account is disabled";
    if (!person.email && !person.phone) return "there's no email or phone on this account; add one in Accounts";
    const reasons: string[] = [];
    if (person.email && !this.#channels.email) reasons.push("email paging isn't set up on this server (SMTP_HOST and SMTP_FROM)");
    if (person.phone && !textablePhone(person.phone)) reasons.push("the phone on this account isn't in international form, like +15551234567");
    else if (person.phone && !this.#channels.sms) reasons.push("texting isn't set up on this server (TWILIO_SMS_FROM_NUMBER)");
    if (!person.email && this.#channels.email) reasons.push("there's no email on this account");
    if (!person.phone && this.#channels.sms) reasons.push("there's no phone on this account");
    return reasons.join("; ");
  }
}
