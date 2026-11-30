import { assertTextLength, TEXT_LIMITS } from "./text-limits.js";
import { isCalendarDate } from "./calendar-date.js";

/**
 * Billable-hours entries logged by an attorney or paralegal against a
 * matter — distinct from `core/utilization.ts`'s `UtilizationTracker`,
 * which is internal AI-utilization telemetry never exposed to a client,
 * not human billable time. This is the human timekeeping record that
 * would actually feed a client invoice (though generating an invoice
 * itself is out of scope here, same as email/SMS reminder-sending in
 * `scheduling.ts`).
 */
export interface BillingHoursEntry {
  id: string;
  matterId: string;
  actorId: string;
  /** ISO calendar date the work was performed, e.g. "2026-07-28". */
  date: string;
  hours: number;
  description: string;
  loggedAt: string;
  /**
   * In the high-sensitivity tier (core/high-sensitivity.ts): the
   * description says what the work was, and for cooperation work that's
   * who and when ("proffer prep with CI-14"). Set when the time is logged
   * or afterwards, by anyone who can reach the matter, and never taken off
   * — like a draft's mark. Someone outside the tier doesn't see the entry.
   */
  highSensitivity?: true;
}

/**
 * Whether any of these invoice lines bills time in the high-sensitivity
 * tier: a line marked itself (it was made from marked time, or its entry
 * was marked or deleted since), or one whose entry is marked now. Read
 * live from the entries too, so marking time that's already on a bill
 * takes the bill into the tier even where nothing stamped its lines. The
 * line's own mark is what survives the entry being deleted: the line
 * still repeats the description.
 */
export function billsRestrictedTime(
  lines: readonly { sourceEntryId?: string | undefined; highSensitivity?: true | undefined }[],
  store?: BillingHoursStore,
): boolean {
  return lines.some(
    (l) => l.highSensitivity === true || (store !== undefined && l.sourceEntryId !== undefined && store.get(l.sourceEntryId)?.highSensitivity === true),
  );
}

/**
 * A refused change to logged time. `conflict` is the record saying no
 * (the time is on a bill), `not_found` an entry that isn't there.
 */
export class BillingHoursError extends Error {
  readonly kind: "not_found" | "conflict";
  constructor(message: string, kind: "not_found" | "conflict") {
    super(message);
    this.name = "BillingHoursError";
    this.kind = kind;
  }
}

export class BillingHoursStore {
  #byId = new Map<string, BillingHoursEntry>();
  #nextId = 1;

  log(params: { matterId: string; actorId: string; date: string; hours: number; description: string; highSensitivity?: boolean }): BillingHoursEntry {
    if (!Number.isFinite(params.hours) || params.hours <= 0) {
      throw new Error("hours must be a positive number");
    }
    // An entry is one person's time on one day, and it becomes a line on an
    // itemised bill — the same limits the CSV import applies. Without them
    // the panel accepted 1e308 hours (an Infinity-dollar invoice line) and a
    // date of "nope", printed as the day the work was done.
    if (params.hours > 24) {
      throw new Error(`${params.hours} hours in one entry is more than a day — log each day separately`);
    }
    if (!params.date) throw new Error("date is required — the day the work was done");
    if (!isCalendarDate(params.date)) {
      throw new Error(`'${params.date}' isn't a date — use YYYY-MM-DD, e.g. 2026-07-28`);
    }
    if (!params.description.trim()) {
      throw new Error("description is required");
    }
    // It becomes a line on the client's itemised bill.
    assertTextLength(params.description, "a time entry's description", TEXT_LIMITS.line);
    const entry: BillingHoursEntry = {
      id: `hrs_${this.#nextId++}`,
      matterId: params.matterId,
      actorId: params.actorId,
      date: params.date,
      hours: params.hours,
      description: params.description.trim(),
      loggedAt: new Date().toISOString(),
      ...(params.highSensitivity === true ? { highSensitivity: true as const } : {}),
    };
    this.#byId.set(entry.id, entry);
    return entry;
  }

  /** Puts an entry in the high-sensitivity tier. Marking twice is harmless; there's no unmarking. */
  markHighSensitivity(id: string): BillingHoursEntry {
    const entry = this.#byId.get(id);
    if (!entry) throw new Error(`no billing entry '${id}'`);
    entry.highSensitivity = true;
    return { ...entry };
  }

  get(id: string): BillingHoursEntry | undefined {
    return this.#byId.get(id);
  }

  /** Every entry, unscoped — callers are responsible for access control (see `SearchService`). */
  listAll(): BillingHoursEntry[] {
    return [...this.#byId.values()].map((e) => ({ ...e }));
  }

  listByMatter(matterId: string): BillingHoursEntry[] {
    return [...this.#byId.values()].filter((e) => e.matterId === matterId);
  }

  listByActor(actorId: string): BillingHoursEntry[] {
    return [...this.#byId.values()].filter((e) => e.actorId === actorId);
  }

  delete(id: string): void {
    this.#byId.delete(id);
  }

  toSnapshot(): BillingHoursEntry[] {
    return [...this.#byId.values()].map((e) => ({ ...e }));
  }

  static fromSnapshot(snapshot: readonly BillingHoursEntry[]): BillingHoursStore {
    const store = new BillingHoursStore();
    let maxId = 0;
    for (const entry of snapshot) {
      store.#byId.set(entry.id, { ...entry });
      const num = Number(entry.id.replace(/^hrs_/, ""));
      if (Number.isFinite(num) && num > maxId) maxId = num;
    }
    store.#nextId = maxId + 1;
    return store;
  }
}
