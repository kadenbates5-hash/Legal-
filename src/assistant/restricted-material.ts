import { PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG } from "../core/protective-order.js";
import type { WorkProductSummary } from "../review-ui/drafting-service.js";
import type { DocumentSummary } from "../review-ui/documents-service.js";
import type { CaseDetail } from "../review-ui/cases-service.js";

/**
 * What the Assistant's tools hand back is sent to the AI provider
 * (Anthropic) as the next request, so a tool result leaves the firm.
 *
 * Two kinds of material must not:
 *
 * - **High sensitivity** (cooperating witness / informant). The tier
 *   exists because that material, leaked, gets people hurt, and
 *   `core/high-sensitivity.ts` promises it never leaves the firm by any
 *   route Docket has. Its text, review history and file names stay here.
 *   A file name is withheld too, because "Proffer — J. Ruiz.pdf" is
 *   usually the most dangerous line in the file.
 * - **A draft still carrying the protective-order no-distribution flag.**
 *   A protective order limits disclosure to counsel, staff and whoever has
 *   signed on to it. An AI vendor hasn't. Once an attorney clears the
 *   flag, they've decided the draft may go out, and it is treated like
 *   any other — the same rule the client-file export follows. A marked
 *   uploaded file never reaches the model either way: no tool returns a
 *   file's contents.
 *
 * Who may *see* an item is still `AccessControl`'s decision, made in the
 * services before anything reaches here. This decides only what leaves
 * the building on the way to the model. The person asking can open the
 * item in Docket as usual; the model is told it exists and why it can't
 * read it, so it can say so rather than guess.
 */
export const WITHHELD_HIGH_SENSITIVITY =
  "Withheld from the assistant: this is high-sensitivity (cooperating witness / informant) material, which is never sent to the AI provider. Open it in Docket to read it.";
export const WITHHELD_PROTECTIVE_ORDER =
  "Withheld from the assistant: this draft carries the protective-order no-distribution flag, and the AI provider isn't covered by the order. Open it in Docket to read it; once an attorney clears the flag the assistant can read it too.";

/** What stands in for a high-sensitivity file's name. */
export const WITHHELD_FILE_NAME = "(name withheld: high sensitivity)";

type Withheld = { withheld: string };

/** Why a draft's text can't go to the model, if it can't. */
function draftWithholding(wp: WorkProductSummary): string | undefined {
  if (wp.highSensitivity) return WITHHELD_HIGH_SENSITIVITY;
  if (wp.flags.includes(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG)) return WITHHELD_PROTECTIVE_ORDER;
  return undefined;
}

/**
 * A draft as the model may see it. A restricted draft keeps what it is
 * (id, kind, status, flags, the deadline it carries) and loses what it
 * says: its text and its review history, whose notes quote it.
 */
export function draftForModel<T extends WorkProductSummary>(wp: T): T | (WorkProductSummary & Withheld) {
  const withheld = draftWithholding(wp);
  if (!withheld) return wp;
  const { content: _content, history: _history, ...rest } = wp as T & { content?: unknown; history?: unknown };
  return { ...(rest as WorkProductSummary), withheld };
}

/** An uploaded file's record as the model may see it. */
export function documentForModel(doc: DocumentSummary): DocumentSummary | (DocumentSummary & Withheld) {
  if (!doc.highSensitivity) return doc;
  const { protectiveOrderNote: _note, ...rest } = doc;
  return { ...rest, fileName: WITHHELD_FILE_NAME, withheld: WITHHELD_HIGH_SENSITIVITY };
}

export function caseForModel(detail: CaseDetail) {
  return { ...detail, workProducts: detail.workProducts.map(draftForModel), documents: detail.documents.map(documentForModel) };
}

/** How many items in a tool result were withheld, for the audit entry. */
export function countWithheld(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((n: number, item) => n + countWithheld(item), 0);
  if (!value || typeof value !== "object") return 0;
  const record = value as Record<string, unknown>;
  const own = typeof record["withheld"] === "string" ? 1 : 0;
  return own + Object.values(record).reduce((n: number, item) => n + countWithheld(item), 0);
}
