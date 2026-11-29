/**
 * What a matter ID may be.
 *
 * A matter comes into being the first time someone uses its ID: there is
 * no separate "create a matter number" step, so whatever is typed into a
 * matter box (or sent as `matterId`) becomes one. Nothing checked what
 * that was. Probed against a running server, every route that takes a
 * matter ID stored:
 *
 * - a pasted paragraph (1,200 characters) as a matter, with a draft, an
 *   invoice and a saved reference under it;
 * - a 200,000-character ID on an appointment, and the same ID in its
 *   access entry in the audit log, which is hash-chained and never
 *   shortened, so it can't be removed later;
 * - a blank ID ("   ") on an appointment;
 * - IDs with a line break or a tab in them.
 *
 * So a matter ID is now 1 to 200 characters, on one line, with no control
 * characters. The rule is checked in `AccessControl.authorize()`, before
 * the access entry is written, since every matter-scoped route goes
 * through it, and in the write paths that don't: a matter record, a
 * deadline, an appointment, an invoice, a trust entry, a paralegal
 * assignment, a client grant.
 *
 * Spaces at either end are deliberately not refused here, because records
 * already carry them: a phone keyboard adds a space after a word, and five
 * of the dashboard's matter boxes sent their value untrimmed, so a matter
 * like "2026-0142 " can exist with drafts on it, and refusing the space
 * would make them impossible to open. What made that space dangerous was
 * trimming in only some places. The matter record, the invoice store and
 * the trust ledger trimmed the ID and nothing else did, so one paste split
 * a matter in two (its record under one ID, its drafts under another), and
 * the trust ledger checked access on the ID as sent but wrote the entry
 * under the trimmed one: a paralegal assigned to "m1 " could record money
 * on "m1", a matter they can't reach. None of them trims now, so the ID
 * access is checked on is the ID the record is written under, and the
 * dashboard trims every matter box before sending, so it can't make a new
 * one.
 */
export const MAX_MATTER_ID_LENGTH = 200;

/** A matter ID Docket won't use. Malformed input, so a 400. */
export class MatterIdError extends Error {
  readonly kind = "invalid" as const;
  constructor(message: string) {
    super(message);
    this.name = "MatterIdError";
  }
}

// C0 controls, DEL and C1 controls: a line break, a tab, a NUL.
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;

/** Why `value` can't be a matter ID, or undefined if it can. */
export function matterIdProblem(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return "A matter ID is required.";
  if (value.length > MAX_MATTER_ID_LENGTH) {
    return `A matter ID can be at most ${MAX_MATTER_ID_LENGTH} characters (this one is ${value.length.toLocaleString("en-US")}). Put a matter's details in its record, not its ID.`;
  }
  if (CONTROL_CHARACTER.test(value)) return "A matter ID must be on one line, with no tabs or other control characters.";
  return undefined;
}

/** Throws `MatterIdError` unless `value` can be a matter ID. */
export function assertMatterId(value: unknown): asserts value is string {
  const problem = matterIdProblem(value);
  if (problem) throw new MatterIdError(problem);
}
