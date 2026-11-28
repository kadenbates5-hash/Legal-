/**
 * Spec §3: "documents carry a metadata tag (e.g. 'protective order — no
 * distribution') that the system checks before any drafting, copying, or
 * sharing action."
 *
 * Material produced under a protective order may not go anywhere the
 * order doesn't allow, and the person most likely to send it there by
 * mistake is someone who never saw the order. The same mark is carried
 * two ways:
 *
 * - on a **draft**, as this review flag — an attorney must clear it
 *   before the draft can be approved, so nothing written from protected
 *   material is released without someone deciding it may be;
 * - on an **uploaded document**, as `CaseDocument.protectiveOrder` — see
 *   `core/document-store.ts` for what it stops.
 *
 * Practice-area-agnostic: civil discovery is produced under protective
 * orders as often as criminal discovery. The criminal-law module
 * re-exports this flag under its original name.
 */
export const PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG = "protective_order_no_distribution";

/** A note on the mark — which order, which paragraph, what it allows. */
export const MAX_PROTECTIVE_ORDER_NOTE_LENGTH = 500;

/** An action the mark forbids. The world says no, so the server answers 409. */
export class ProtectiveOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtectiveOrderError";
  }
}
