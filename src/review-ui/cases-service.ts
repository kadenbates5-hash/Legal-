import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import type { WorkProduct } from "../core/review-gate.js";
import type { DocumentStore } from "../core/document-store.js";
import type { WorkProductSummary } from "./drafting-service.js";
import { summarizeDocument, type DocumentSummary } from "./documents-service.js";

/**
 * Backs Docket's "Cases" panel: a clickable list of matters (there's no
 * separate `Matter` entity anywhere in this system — a matter is just the
 * `matterId` string that `WorkProductStore`, `DocumentStore`, and
 * `AccessControl`'s paralegal assignments all key on), each expanding to
 * everything on file for it — drafted work product plus uploaded
 * documents. Read-only aggregation over the same access-controlled stores
 * `DraftingService`/`DocumentsService` already guard; this adds no new
 * write paths of its own.
 */
export interface CaseSummary {
  matterId: string;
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

  constructor(params: { accessControl: AccessControl; workProductStore: WorkProductStore; documentStore: DocumentStore }) {
    this.#accessControl = params.accessControl;
    this.#workProductStore = params.workProductStore;
    this.#documentStore = params.documentStore;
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
      workProductCount: workProducts.length,
      documentCount: documents.length,
      workProducts: workProducts.map(summarizeWorkProduct),
      documents: documents.map(summarizeDocument),
    };
  }

  #summarize(actor: Actor, matterId: string): CaseSummary {
    const { workProducts, documents } = this.#visibleItems(actor, matterId);
    return { matterId, workProductCount: workProducts.length, documentCount: documents.length };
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

  /** Every matterId this system knows about (from drafts, documents, or a paralegal assignment), filtered to what this actor can see. */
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

    if (actor.role === "attorney") return [...all];

    return [...all].filter((matterId) => {
      try {
        this.#accessControl.authorize({ actor, matterId, category: "case_file" });
        return true;
      } catch {
        return false;
      }
    });
  }
}
