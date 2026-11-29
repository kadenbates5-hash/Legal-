import { randomUUID } from "node:crypto";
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

export interface OnCallShift {
  id: string;
  actorId: string;
  startsAt: string;
  endsAt: string;
  note?: string;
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
    const shift: OnCallShift = {
      id: `oncall_${randomUUID()}`,
      actorId,
      startsAt: new Date(start).toISOString(),
      endsAt: new Date(end).toISOString(),
      ...(note ? { note } : {}),
      createdBy: params.createdBy,
      createdAt: now.toISOString(),
    };
    this.#shifts.set(shift.id, shift);
    return { ...shift };
  }

  /** Removes a shift that hasn't ended. An ended one is the record of who was on call. */
  remove(id: string, now: Date = new Date()): OnCallShift {
    const shift = this.#shifts.get(id);
    if (!shift) throw new OnCallError(`no on-call shift '${id}'`, "not_found");
    if (Date.parse(shift.endsAt) <= now.getTime()) {
      throw new OnCallError("that shift has already ended, and is kept as the record of who was on call", "conflict");
    }
    this.#shifts.delete(id);
    return { ...shift };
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
