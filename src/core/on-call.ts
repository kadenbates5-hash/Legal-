import { randomUUID } from "node:crypto";
import { addLocalDays } from "./calendar-date.js";
import { assertTextLength, TEXT_LIMITS } from "./text-limits.js";

/**
 * Who is on call for urgent calls, and when.
 *
 * Paging about an urgent call (`integrations/urgent-call-alerts.ts`) went
 * to fixed lists in configuration, so the same people were woken by every
 * 2am arrest call, whoever was actually on duty that night. A firm that
 * shares nights and weekends had to either page everyone every time or
 * redeploy with new lists for each rotation. A rota is the firm's own
 * record of who's covering: one shift per person per stretch of time,
 * kept here, set from the Schedule panel by an attorney. Whoever's shift
 * covers the moment an urgent call comes in is paged too, at the email
 * and phone on their account.
 *
 * A shift is an instant to an instant, each with its zone, so "on call
 * from 6pm Friday" means the firm's 6pm wherever the server runs. Shifts
 * may overlap (two people on the same night is ordinary) and may start
 * in the past (someone covering from now). One that has already ended is
 * refused, since nobody can be paged in the past, and so is one longer
 * than two weeks, which is almost always a typed year or month gone
 * wrong. A shift that has ended can't be removed: it's the record of who
 * was on call when a call came in.
 */
export const MAX_ON_CALL_SHIFT_MS = 14 * 24 * 60 * 60_000;

/**
 * Most firms share nights and weekends on a regular pattern, so a shift
 * can be repeated weekly when it's added: the same hours, the same day of
 * the week, for up to half a year. Each week is an ordinary shift of its
 * own (it can be removed on its own, and it's what the pager reads), and
 * they share a `seriesId` so the rest of a pattern can be taken off in one
 * go when someone leaves it. A repeat keeps the firm's wall clock across a
 * daylight-saving change (`addLocalDays`), so "6pm Friday" stays 6pm.
 */
export const MAX_ON_CALL_REPEAT_WEEKS = 26;
const WEEK_MS = 7 * 24 * 60 * 60_000;

/**
 * A pattern can also be shared: several people taking the weeks in turn,
 * the first week to the first person, the next to the second, and round
 * again. That's how most firms share nights and weekends, and a pattern
 * per person set up by hand is how a week ends up with two people on it
 * and the next with nobody. Each week is still one person's ordinary
 * shift. A week can be handed to someone else, before it starts or
 * partway through (`handOver`).
 */
export const MAX_ON_CALL_ROTATION = 12;

export interface OnCallShift {
  id: string;
  actorId: string;
  startsAt: string;
  endsAt: string;
  note?: string;
  /** Shared by the weeks of a shift added to repeat weekly, whoever's turn each is. */
  seriesId?: string;
  /** Who had this shift before it was handed over (`handOver`). */
  handedOverFrom?: string;
  /**
   * Added as a rotation: several people taking the weeks in turn. Kept
   * on the shift rather than worked out from who's in the series, since a
   * one-person pattern with a week handed over has two people in it and
   * still isn't a rotation.
   */
  rotation?: true;
  createdBy: string;
  createdAt: string;
}

export class OnCallError extends Error {
  readonly kind: "invalid" | "not_found" | "conflict";
  constructor(message: string, kind: "invalid" | "not_found" | "conflict" = "invalid") {
    super(message);
    this.name = "OnCallError";
    this.kind = kind;
  }
}

export class OnCallRota {
  #shifts = new Map<string, OnCallShift>();

  add(params: { actorId: string; startsAt: Date; endsAt: Date; note?: string; createdBy: string }, now: Date = new Date()): OnCallShift {
    const shift = this.#checked(params, now);
    this.#shifts.set(shift.id, shift);
    return { ...shift };
  }

  /**
   * The shift and the same hours each following week, `weeks` shifts in
   * all, kept to the wall clock in `timeZone`. All of them are checked
   * before any is added, so a refusal adds nothing.
   */
  addWeekly(
    params: { actorId: string; startsAt: Date; endsAt: Date; note?: string; createdBy: string },
    repeat: { weeks: number; timeZone?: string },
    now: Date = new Date(),
  ): OnCallShift[] {
    const { actorId, ...rest } = params;
    return this.addRotation({ ...rest, actorIds: [actorId] }, repeat, now);
  }

  /**
   * The same hours each week for `weeks` weeks, the people in `actorIds`
   * taking them in turn: week one to the first, week two to the second,
   * and round again. One person is an ordinary weekly repeat. Everyone
   * gets a turn, so there are at least as many weeks as people, and
   * nobody is listed twice. All of it is checked before any is added.
   */
  addRotation(
    params: { actorIds: readonly string[]; startsAt: Date; endsAt: Date; note?: string; createdBy: string },
    repeat: { weeks: number; timeZone?: string },
    now: Date = new Date(),
  ): OnCallShift[] {
    const weeks = repeat.weeks;
    if (!Number.isSafeInteger(weeks) || weeks < 1 || weeks > MAX_ON_CALL_REPEAT_WEEKS) {
      throw new OnCallError(`a shift can repeat for 1 to ${MAX_ON_CALL_REPEAT_WEEKS} weeks`);
    }
    const people = params.actorIds.map((id) => id.trim());
    if (people.length === 0 || people.some((id) => !id)) throw new OnCallError("say who is on call");
    if (people.length > MAX_ON_CALL_ROTATION) throw new OnCallError(`at most ${MAX_ON_CALL_ROTATION} people can take turns in one rotation`);
    if (new Set(people).size !== people.length) throw new OnCallError("each person takes one turn in a rotation; someone is listed twice");
    if (weeks < people.length) {
      throw new OnCallError(`with ${people.length} people taking turns, repeat for at least ${people.length} weeks so each of them has one`);
    }
    if (weeks > 1 && params.endsAt.getTime() - params.startsAt.getTime() > WEEK_MS) {
      throw new OnCallError("a shift that repeats weekly can be at most a week long, or each week would overlap the next");
    }
    const seriesId = weeks > 1 ? `oncall_series_${randomUUID()}` : undefined;
    const shifts: OnCallShift[] = [];
    for (let k = 0; k < weeks; k++) {
      const shift = this.#checked(
        {
          ...params,
          actorId: people[k % people.length]!,
          startsAt: addLocalDays(params.startsAt, 7 * k, repeat.timeZone),
          endsAt: addLocalDays(params.endsAt, 7 * k, repeat.timeZone),
        },
        now,
      );
      shifts.push(seriesId ? { ...shift, seriesId, ...(people.length > 1 ? { rotation: true as const } : {}) } : shift);
    }
    for (const shift of shifts) this.#shifts.set(shift.id, shift);
    return shifts.map((s) => ({ ...s }));
  }

  /**
   * Gives a shift to someone else. Before it starts, it simply becomes
   * theirs. Partway through, the first person's shift ends now and stays
   * on the record as covering until now, and the new person's runs from
   * now to the old end, so nothing says someone was on call when they
   * weren't. Either way it keeps its place in a pattern. Returns the
   * shift the new person now has.
   */
  handOver(id: string, toActorId: string, by: string, now: Date = new Date()): OnCallShift {
    const shift = this.#shifts.get(id);
    if (!shift) throw new OnCallError(`no on-call shift '${id}'`, "not_found");
    const to = toActorId.trim();
    if (!to) throw new OnCallError("say who is taking the shift");
    const t = now.getTime();
    if (Date.parse(shift.endsAt) <= t) {
      throw new OnCallError("that shift has already ended, and is kept as the record of who was on call", "conflict");
    }
    if (shift.actorId === to) throw new OnCallError("that's already their shift");
    if (Date.parse(shift.startsAt) >= t) {
      const reassigned: OnCallShift = { ...shift, actorId: to, handedOverFrom: shift.actorId };
      this.#shifts.set(id, reassigned);
      return { ...reassigned };
    }
    const handed: OnCallShift = {
      id: `oncall_${randomUUID()}`,
      actorId: to,
      startsAt: now.toISOString(),
      endsAt: shift.endsAt,
      ...(shift.note ? { note: shift.note } : {}),
      ...(shift.seriesId ? { seriesId: shift.seriesId } : {}),
      ...(shift.rotation ? { rotation: true as const } : {}),
      handedOverFrom: shift.actorId,
      createdBy: by,
      createdAt: now.toISOString(),
    };
    this.#shifts.set(id, { ...shift, endsAt: now.toISOString() });
    this.#shifts.set(handed.id, handed);
    return { ...handed };
  }

  #checked(params: { actorId: string; startsAt: Date; endsAt: Date; note?: string; createdBy: string }, now: Date): OnCallShift {
    const actorId = params.actorId.trim();
    if (!actorId) throw new OnCallError("say who is on call");
    const start = params.startsAt.getTime();
    const end = params.endsAt.getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new OnCallError("a shift needs a real start and end");
    if (end <= start) throw new OnCallError("a shift has to end after it starts");
    if (end - start > MAX_ON_CALL_SHIFT_MS) throw new OnCallError("a shift can be at most 14 days; add another for the next stretch");
    if (end <= now.getTime()) throw new OnCallError("that shift has already ended");
    assertTextLength(params.note, "a shift's note", TEXT_LIMITS.reason);
    const note = params.note?.trim();
    return {
      id: `oncall_${randomUUID()}`,
      actorId,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(end).toISOString(),
      ...(note ? { note } : {}),
      createdBy: params.createdBy,
      createdAt: now.toISOString(),
    };
  }

  /**
   * Takes a shift off the rota. One that hasn't started is removed. One
   * already under way ends now instead, and stays as the record of who
   * was on call until now: removing it would say nobody was. An ended
   * shift can't be touched. Returns the shift as it was taken off; `get`
   * still finds one that was ended rather than removed.
   */
  remove(id: string, now: Date = new Date()): OnCallShift {
    const shift = this.#shifts.get(id);
    if (!shift) throw new OnCallError(`no on-call shift '${id}'`, "not_found");
    const t = now.getTime();
    if (Date.parse(shift.endsAt) <= t) {
      throw new OnCallError("that shift has already ended, and is kept as the record of who was on call", "conflict");
    }
    if (Date.parse(shift.startsAt) < t) {
      const ended: OnCallShift = { ...shift, endsAt: now.toISOString() };
      this.#shifts.set(id, ended);
      return { ...ended };
    }
    this.#shifts.delete(id);
    return { ...shift };
  }

  /**
   * Removes a shift and every later week of its pattern, as `remove` would
   * each of them. Weeks that have ended stay, and so does anything before
   * this one. A shift that isn't part of a pattern is removed on its own.
   */
  removeFollowing(id: string, now: Date = new Date()): OnCallShift[] {
    const first = this.#shifts.get(id);
    if (!first) throw new OnCallError(`no on-call shift '${id}'`, "not_found");
    const removed = [this.remove(id, now)];
    if (!first.seriesId) return removed;
    for (const shift of this.#sorted()) {
      if (shift.seriesId === first.seriesId && shift.startsAt > first.startsAt && Date.parse(shift.endsAt) > now.getTime()) {
        removed.push(this.remove(shift.id, now));
      }
    }
    return removed;
  }

  get(id: string): OnCallShift | undefined {
    const shift = this.#shifts.get(id);
    return shift ? { ...shift } : undefined;
  }

  /** Every shift covering `at`, earliest start first. */
  onCallAt(at: Date): OnCallShift[] {
    const t = at.getTime();
    return this.#sorted().filter((s) => Date.parse(s.startsAt) <= t && t < Date.parse(s.endsAt));
  }

  /** Shifts that end after `from`: what's on now and what's coming, earliest start first. */
  listFrom(from: Date): OnCallShift[] {
    const t = from.getTime();
    return this.#sorted().filter((s) => Date.parse(s.endsAt) > t);
  }

  #sorted(): OnCallShift[] {
    return [...this.#shifts.values()]
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.endsAt.localeCompare(b.endsAt) || a.id.localeCompare(b.id))
      .map((s) => ({ ...s }));
  }

  toSnapshot(): OnCallShift[] {
    return this.#sorted();
  }

  static fromSnapshot(snapshot: readonly OnCallShift[] = []): OnCallRota {
    const rota = new OnCallRota();
    for (const shift of snapshot) rota.#shifts.set(shift.id, { ...shift });
    return rota;
  }
}
