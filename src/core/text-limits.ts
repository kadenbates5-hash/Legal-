/**
 * How long a piece of text someone types into Docket may be.
 *
 * Everything Docket keeps lives in one state document that every save
 * rewrites, in Postgres one JSONB value capped at 1 GB (see
 * "Persistence" in CLAUDE.md). A signed-in request may carry about 34 MB,
 * sized for a document upload, and most of the boxes a person types into
 * had no limit of their own. So a rejection note, a trust entry's
 * description or a matter's caption could be megabytes — pasted by
 * accident, or sent by a script — and from then on every save in the firm
 * rewrote it. Several of those boxes are also copied into an audit entry,
 * which is hash-chained and never shortened, so the text would outlive
 * any fix to the record it came from.
 *
 * The limits are generous for what each box is for: a person's name, a
 * line on a bill, a note explaining an action, a memo, a draft. A refusal
 * names the box and both lengths, and is a 400. Checking happens where
 * text comes *in* (creating, editing, acting on a record), never when a
 * saved state file is loaded, so a record written before a limit existed
 * still opens; it only has to fit the next time someone changes it.
 */
export const TEXT_LIMITS = {
  /** A person, a party, a court, a group conversation. */
  name: 300,
  /** A key date's label. */
  label: 200,
  /** A court's own case number. */
  reference: 100,
  /** Why something was done: a void, a reversal, a correction, a cancellation, a reopening. */
  reason: 2_000,
  /** A line on a bill, a ledger or a timesheet. */
  line: 2_000,
  /** A note to a colleague: a review note, a closing disposition. */
  note: 5_000,
  /** A free-text description or one part of a memo. */
  memo: 20_000,
  /**
   * A draft's whole text: about 2,500 pages. A report drafted from a long
   * PDF repeats its text, which is why this is far above the rest.
   */
  draft: 5_000_000,
} as const;

/** How many entries a list typed into one box may have (citations, parties, key dates, names to screen). */
export const LIST_LIMITS = {
  citations: 200,
  parties: 1_000,
  keyDates: 200,
  conflictNames: 100,
  memoItems: 100,
} as const;

/** Too much text for its box. Malformed input, so a 400. */
export class TextTooLongError extends Error {
  readonly kind = "invalid" as const;
  constructor(message: string) {
    super(message);
    this.name = "TextTooLongError";
  }
}

const count = (n: number) => n.toLocaleString("en-US");

/**
 * Refuses a string longer than `max`. Anything that isn't a string is left
 * to the caller's own checks, which already say what the field must be.
 */
export function assertTextLength(value: unknown, what: string, max: number): void {
  if (typeof value === "string" && value.length > max) {
    throw new TextTooLongError(`${capitalized(what)} can be at most ${count(max)} characters (this one is ${count(value.length)}).`);
  }
}

/** Refuses a list with more than `max` entries. */
export function assertListLength(value: unknown, what: string, max: number): void {
  if (Array.isArray(value) && value.length > max) {
    throw new TextTooLongError(`${capitalized(what)} can have at most ${count(max)} entries (this has ${count(value.length)}).`);
  }
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
