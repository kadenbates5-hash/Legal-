import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import type { WorkProduct } from "../core/review-gate.js";
import type { DocumentStore } from "../core/document-store.js";
import type { MatterStatus, MatterStore } from "../core/matters.js";
import type { WorkProductSummary } from "./drafting-service.js";
import { summarizeDocument, type DocumentSummary } from "./documents-service.js";

/**
 * Backs Docket's "Cases" panel: a clickable list of matters (a matter is
 * the `matterId` string that `WorkProductStore`, `DocumentStore`,
 * `AccessControl`'s assignments and the matter records all key on; a
 * record, where there is one, gives the row its title), each expanding to
 * everything on file for it — drafted work product plus uploaded
 * documents. Read-only aggregation over the same access-controlled stores
 * `DraftingService`/`DocumentsService` already guard; this adds no new
 * write paths of its own.
 */
export interface CaseSummary {
  matterId: string;
  /** From the matter record, when there is one. */
  title?: string;
  status?: MatterStatus;
  workProductCount: number;
  documentCount: number;
}

export interface CaseDetail extends CaseSummary {
  workProducts: WorkProductSummary[];
  documents: DocumentSummary[];
}

function requireCaseFileRole(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`case listing is paralegal/attorney-only (got role '${actor.role}')`);
  }
}

function summarizeWorkProduct(wp: WorkProduct): WorkProductSummary {
  return {
    id: wp.id,
    matterId: wp.matterId,
    kind: wp.kind,
    status: wp.status,
    flags: [...wp.flags],
    ...(wp.highSensitivity ? { highSensitivity: true } : {}),
  };
}

export class CasesService {
  #accessControl: AccessControl;
  #workProductStore: WorkProductStore;
  #documentStore: DocumentStore;
  #matters: MatterStore | undefined;

  constructor(params: { accessControl: AccessControl; workProductStore: WorkProductStore; documentStore: DocumentStore; matters?: MatterStore }) {
    this.#accessControl = params.accessControl;
    this.#workProductStore = params.workProductStore;
    this.#documentStore = params.documentStore;
    this.#matters = params.matters;
  }

  listCases(actor: Actor): CaseSummary[] {
    requireCaseFileRole(actor);
    return this.#visibleMatterIds(actor).map((matterId) => this.#summarize(actor, matterId));
  }

  getCase(actor: Actor, matterId: string): CaseDetail {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const { workProducts, documents } = this.#visibleItems(actor, matterId);
    return {
      matterId,
      ...this.#recordFields(matterId),
      workProductCount: workProducts.length,
      documentCount: documents.length,
      workProducts: workProducts.map(summarizeWorkProduct),
      documents: documents.map(summarizeDocument),
    };
  }

  #summarize(actor: Actor, matterId: string): CaseSummary {
    const { workProducts, documents } = this.#visibleItems(actor, matterId);
    return { matterId, ...this.#recordFields(matterId), workProductCount: workProducts.length, documentCount: documents.length };
  }

  /** A title and status make a list of matter numbers readable. Neither is restricted material. */
  #recordFields(matterId: string): { title?: string; status?: MatterStatus } {
    const record = this.#matters?.get(matterId);
    if (!record) return {};
    return { ...(record.title ? { title: record.title } : {}), status: record.status };
  }

  /**
   * What this actor may see on the matter: high-sensitivity items only for
   * someone in that tier. Counted the same way, so a number on the list
   * can't give away that something is hidden.
   */
  #visibleItems(actor: Actor, matterId: string) {
    const restricted = this.#accessControl.permits(actor, matterId, "high_sensitivity");
    return {
      workProducts: this.#workProductStore.listByMatter(matterId).filter((wp) => restricted || !wp.highSensitivity),
      documents: this.#documentStore.listByMatter(matterId).filter((doc) => restricted || !doc.highSensitivity),
    };
  }

  /** Every matterId this system knows about (from drafts, documents, assignments, grants or a matter record), filtered to what this actor can see. */
  #visibleMatterIds(actor: Actor): string[] {
    const all = new Set<string>();
    for (const wp of this.#workProductStore.listAll()) all.add(wp.matterId);
    for (const doc of this.#documentStore.listAll()) all.add(doc.matterId);
    for (const assignment of this.#accessControl.listAssignments()) all.add(assignment.matterId);
    // A matter granted to a client but with no document/work product yet
    // is still real — staff needs to be able to find it to reach the
    // client-messages thread on it, which a client can post to the
    // moment the grant exists, before staff has filed anything at all.
    for (const grant of this.#accessControl.listClientAssignments()) all.add(grant.matterId);
    // A matter record with nothing filed yet is a matter too: one opened
    // on the Conflicts panel, brought in by an import, or opened when an
    // online consultation request was accepted. Without this none of them
    // could be found here or in the matter autocomplete until someone
    // drafted or uploaded something under the number.
    for (const record of this.#matters?.listAll() ?? []) all.add(record.matterId);

    if (actor.role === "attorney") return [...all];

    // `permits()`, not `authorize()`: a listing writes nothing per row.
    // Opening one matter still goes through `authorize()` in getCase().
    return [...all].filter((matterId) => this.#accessControl.permits(actor, matterId, "case_file"));
  }
}
