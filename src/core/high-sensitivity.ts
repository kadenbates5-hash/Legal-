/**
 * Spec §3: a "high-sensitivity data tier for cooperating-witness/informant
 * information — access-restricted beyond standard matter-scoping."
 *
 * Being assigned to a matter lets a paralegal read its file. It doesn't
 * let them read this: a debrief, a proffer, the name of someone
 * cooperating. Leaked, that material gets people hurt, so it is held to
 * the narrower circle the spec names, through `AccessControl`'s
 * `high_sensitivity` category — every attorney, and a paralegal only when
 * an attorney granted it on that assignment.
 *
 * The tier is a mark on the item, not the matter, because the rest of the
 * matter's file is ordinary work the whole team needs:
 *
 * - an uploaded document (`CaseDocument.highSensitivity`), and
 * - a draft (`WorkProduct.highSensitivity`) — marked when drafted, and
 *   automatically when it is a report drafted from a marked document,
 *   since it repeats what the document says.
 * - a party on the matter record (`MatterParty.highSensitivity`) — the
 *   witness's name. Left off the record for anyone outside the tier, and
 *   still screened in every conflicts check, where the hit says "a
 *   restricted party" instead of who (`redactRestrictedHit()` in
 *   `conflicts.ts`).
 *
 * Someone without the tier doesn't see a marked item at all: listings,
 * counts, search, the matter timeline and the Assistant leave it out, the
 * same "don't say what's hidden" reasoning as Search. Asking for one by id
 * is refused, and the refusal is in the audit log. A marked item also
 * never leaves the firm by any route Docket has: it can't be shared to
 * the client portal or sent for signature, the client-file export
 * leaves its contents out, and the Assistant describes it to its AI
 * provider without quoting it (`assistant/restricted-material.ts`).
 *
 * Marking only narrows who can see something, so anyone who can reach
 * the matter may do it. Removing the mark widens it, so that is
 * attorney-only, needs a reason, and is audited.
 */

/** An action the mark forbids (sharing, signing). The world says no, so the server answers 409. */
export class HighSensitivityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HighSensitivityError";
  }
}

/** The refusal for something that would carry restricted material out of the firm. */
export function restrictedMaterialMessage(what: string, action: string): string {
  return `${what} is marked high sensitivity (cooperating witness / informant material), so it can't be ${action}. An attorney can remove the mark if it no longer applies.`;
}
