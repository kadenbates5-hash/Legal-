import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import type { CaseDocument } from "../core/document-store.js";
import { DocumentStore, normalizedProtectiveOrderNote } from "../core/document-store.js";

/**
 * The paralegal/attorney-facing surface backing Docket's "Cases" panel —
 * where a paralegal uploads and names the actual files for a matter
 * (contracts, exhibits, scanned forms), as distinct from `DraftingService`'s
 * agent-drafted text. Same shape as `DraftingService`: every method is
 * access-controlled against the matter before touching the store, since a
 * document is scoped to exactly one matter and this is exposed over HTTP by
 * matter id/document id, which any authenticated caller could otherwise
 * name arbitrarily.
 *
 * `maxUploadBytes` guards this project's single-JSON-blob persistence
 * model (see `CLAUDE.md`'s "Persistence" section): every document's
 * base64 content lives inline in the same document that's rewritten
 * whole on every mutation (`onMutated` in `server.ts`), so an unbounded
 * upload doesn't just cost disk — it makes *every other* request slower
 * as the whole state blob grows. Defaults to 25 MB per file, comfortably
 * inside Postgres's 1 GB per-`JSONB`-value limit and Node's in-memory
 * string limits even with many documents, while still ruling out the
 * pathological "someone uploads a 2 GB video" case. Configurable via
 * `MAX_DOCUMENT_UPLOAD_BYTES` (see `start.ts`) since a firm on Postgres
 * with real headroom may reasonably want it higher.
 */
export const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export interface DocumentSummary {
  id: string;
  matterId: string;
  fileName: string;
  contentType: string;
  size: number;
  uploadedBy: string;
  uploadedAt: string;
  visibleToClient: boolean;
  /** True for a document the client uploaded themselves through their own portal — see `core/document-store.ts`'s `CaseDocument.uploadedByClient`. */
  uploadedByClient: boolean;
  /** Marked "protective order — no distribution" — see `CaseDocument.protectiveOrder`. */
  protectiveOrder: boolean;
  protectiveOrderNote?: string;
  /** In the high-sensitivity tier — see `core/high-sensitivity.ts`. Only listed to someone who may see it. */
  highSensitivity: boolean;
}

export interface DocumentWithContent extends DocumentSummary {
  content: string;
}

function requireCaseFileRole(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`case documents are paralegal/attorney-only (got role '${actor.role}')`);
  }
}

/** What staff see of a document: everything but its bytes. Shared with the Cases panel's listing. */
export function summarizeDocument(doc: CaseDocument): DocumentSummary {
  return {
    id: doc.id,
    matterId: doc.matterId,
    fileName: doc.fileName,
    contentType: doc.contentType,
    size: doc.size,
    uploadedBy: doc.uploadedBy,
    uploadedAt: doc.uploadedAt,
    visibleToClient: doc.visibleToClient,
    uploadedByClient: doc.uploadedByClient,
    protectiveOrder: doc.protectiveOrder,
    ...(doc.protectiveOrderNote ? { protectiveOrderNote: doc.protectiveOrderNote } : {}),
    highSensitivity: doc.highSensitivity,
  };
}

/**
 * Whether `actor` may see high-sensitivity items on `matterId`, asked
 * without writing to the audit log — for filtering a listing the caller
 * has already been authorized for. See `core/high-sensitivity.ts`.
 */
export function seesHighSensitivity(accessControl: AccessControl, actor: Actor, matterId: string): boolean {
  return accessControl.permits(actor, matterId, "high_sensitivity");
}

export class DocumentsService {
  #accessControl: AccessControl;
  #store: DocumentStore;
  #auditLog: AuditLog | undefined;
  #maxUploadBytes: number;

  constructor(params: {
    accessControl: AccessControl;
    store: DocumentStore;
    maxUploadBytes?: number;
    /** Optional so existing call sites keep working; wired in production so file movements are on the record. */
    auditLog?: AuditLog;
  }) {
    this.#accessControl = params.accessControl;
    this.#store = params.store;
    this.#auditLog = params.auditLog;
    this.#maxUploadBytes = params.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  /** Exposed so the UI can tell a paralegal/attorney the limit before they try uploading something over it. */
  getMaxUploadBytes(): number {
    return this.#maxUploadBytes;
  }

  listMatterDocuments(actor: Actor, matterId: string): DocumentSummary[] {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const restricted = seesHighSensitivity(this.#accessControl, actor, matterId);
    return this.#store
      .listByMatter(matterId)
      .filter((doc) => restricted || !doc.highSensitivity)
      .map(summarizeDocument);
  }

  upload(
    actor: Actor,
    matterId: string,
    params: {
      fileName: string;
      contentType: string;
      content: string;
      protectiveOrder?: boolean;
      protectiveOrderNote?: string;
      highSensitivity?: boolean;
    },
  ): DocumentSummary {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    if (!params.fileName.trim()) throw new Error("fileName is required");
    const size = Buffer.byteLength(params.content, "base64");
    if (size > this.#maxUploadBytes) {
      throw new Error(`file is ${size} bytes, over the ${this.#maxUploadBytes}-byte upload limit for this server`);
    }
    const doc = this.#store.upload({
      matterId,
      fileName: params.fileName,
      contentType: params.contentType || "application/octet-stream",
      content: params.content,
      uploadedBy: actor.id,
      ...(params.protectiveOrder
        ? { protectiveOrder: true, ...(params.protectiveOrderNote !== undefined ? { protectiveOrderNote: params.protectiveOrderNote } : {}) }
        : {}),
      ...(params.highSensitivity ? { highSensitivity: true } : {}),
    });
    // `AccessControl.authorize` already logs that this actor reached the
    // matter; this records the specific file, because "who put this in
    // the case file, and when" is a question a firm gets asked.
    this.#auditLog?.append({
      actor,
      matterId,
      action: "document_uploaded",
      detail: `document=${doc.id} name=${doc.fileName} bytes=${size} contentType=${doc.contentType}${doc.protectiveOrder ? " protectiveOrder=yes" : ""}${doc.highSensitivity ? " highSensitivity=yes" : ""}`,
    });
    return summarizeDocument(doc);
  }

  /** Includes the base64 content, for download — everything else deals in `DocumentSummary` only. */
  getWithContent(actor: Actor, matterId: string, id: string): DocumentWithContent {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const doc = this.#requireVisibleDocument(actor, matterId, id);
    return { ...summarizeDocument(doc), content: doc.content };
  }

  /**
   * Shares (or unshares) a document with the client portal. A deliberate,
   * auditable act rather than a default: an uploaded file starts private,
   * the same reasoning as a `WorkProduct` starting in `draft`, so staff
   * has to affirmatively decide a given exhibit or letter is fit for a
   * client to see before it appears there.
   */
  setClientVisibility(actor: Actor, matterId: string, id: string, visible: boolean): DocumentSummary {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    this.#requireVisibleDocument(actor, matterId, id);
    const doc = this.#store.setClientVisibility(id, visible);
    this.#auditLog?.append({
      actor,
      matterId,
      action: visible ? "document_shared_with_client" : "document_unshared_with_client",
      detail: `document=${id} name=${doc.fileName}`,
    });
    return summarizeDocument(doc);
  }

  /**
   * Marks a file as protective-order material, or removes the mark.
   * Marking only ever narrows where a file can go, so anyone who can reach
   * the matter may do it — the paralegal who reads the production cover
   * letter is usually first to know. Removing it means deciding the order
   * allows what it used to stop, so that is attorney-only and needs a
   * reason (the order was vacated, it covers only part of the
   * production…). Both are audited; marking also withdraws client
   * sharing, and says so.
   */
  setProtectiveOrder(actor: Actor, matterId: string, id: string, marked: boolean, note?: string): DocumentSummary {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const before = this.#requireVisibleDocument(actor, matterId, id);
    if (!marked) {
      if (actor.role !== "attorney") {
        throw new AccessDeniedError("only an attorney can remove a protective-order mark");
      }
      if (!before.protectiveOrder) return summarizeDocument(before);
      const reason = normalizedProtectiveOrderNote(note);
      if (!reason) throw new Error("say why the mark is coming off — for example, the order was vacated");
      const { document } = this.#store.setProtectiveOrder(id, false);
      this.#auditLog?.append({
        actor,
        matterId,
        action: "document_protective_order_removed",
        detail: `document=${id} name=${document.fileName} reason=${reason}${before.protectiveOrderNote ? ` previousNote=${before.protectiveOrderNote}` : ""}`,
      });
      return summarizeDocument(document);
    }
    const { document, unshared } = this.#store.setProtectiveOrder(id, true, note);
    this.#auditLog?.append({
      actor,
      matterId,
      action: "document_protective_order_marked",
      detail: `document=${id} name=${document.fileName}${document.protectiveOrderNote ? ` note=${document.protectiveOrderNote}` : ""}${unshared ? " clientSharingWithdrawn=yes" : ""}`,
    });
    if (unshared) {
      this.#auditLog?.append({
        actor,
        matterId,
        action: "document_unshared_with_client",
        detail: `document=${id} name=${document.fileName} reason=protective order`,
      });
    }
    return summarizeDocument(document);
  }

  /**
   * Moves a file into the high-sensitivity tier, or (an attorney, with a
   * reason) out of it — see `core/high-sensitivity.ts`. Marking only
   * narrows who can see it, so anyone who can reach the matter may do it,
   * even someone who then can't see the file themselves. Marking also
   * withdraws client sharing. Both directions are audited.
   */
  setHighSensitivity(actor: Actor, matterId: string, id: string, marked: boolean, reason?: string): DocumentSummary {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const before = this.#requireVisibleDocument(actor, matterId, id);
    if (!marked) {
      if (actor.role !== "attorney") {
        throw new AccessDeniedError("only an attorney can take a file out of the high-sensitivity tier");
      }
      if (!before.highSensitivity) return summarizeDocument(before);
      const why = normalizedProtectiveOrderNote(reason);
      if (!why) throw new Error("say why the file is leaving the high-sensitivity tier");
      const { document } = this.#store.setHighSensitivity(id, false);
      this.#auditLog?.append({
        actor,
        matterId,
        action: "document_high_sensitivity_removed",
        detail: `document=${id} name=${document.fileName} reason=${why}`,
      });
      return summarizeDocument(document);
    }
    if (before.highSensitivity) return summarizeDocument(before);
    const { document, unshared } = this.#store.setHighSensitivity(id, true);
    this.#auditLog?.append({
      actor,
      matterId,
      action: "document_high_sensitivity_marked",
      detail: `document=${id} name=${document.fileName}${unshared ? " clientSharingWithdrawn=yes" : ""}`,
    });
    if (unshared) {
      this.#auditLog?.append({
        actor,
        matterId,
        action: "document_unshared_with_client",
        detail: `document=${id} name=${document.fileName} reason=high sensitivity`,
      });
    }
    return summarizeDocument(document);
  }

  delete(actor: Actor, matterId: string, id: string): void {
    requireCaseFileRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const doc = this.#requireVisibleDocument(actor, matterId, id);
    this.#store.delete(id);
    // A deletion is the one document event with nothing left behind to
    // inspect afterwards, so the entry carries what the file *was*.
    this.#auditLog?.append({
      actor,
      matterId,
      action: "document_deleted",
      detail: `document=${id} name=${doc.fileName} uploadedBy=${doc.uploadedBy} uploadedAt=${doc.uploadedAt}`,
    });
  }

  /**
   * The document, if this actor may see it. A high-sensitivity file needs
   * the `high_sensitivity` category on top of `case_file`, and asking for
   * one by id goes through `authorize()`, so a refused attempt is audited.
   */
  #requireVisibleDocument(actor: Actor, matterId: string, id: string): CaseDocument {
    const doc = this.#requireMatterDocument(matterId, id);
    if (doc.highSensitivity) this.#accessControl.authorize({ actor, matterId, category: "high_sensitivity" });
    return doc;
  }

  #requireMatterDocument(matterId: string, id: string): CaseDocument {
    const doc = this.#store.get(id);
    if (!doc || doc.matterId !== matterId) {
      throw new Error(`no document '${id}' on matter '${matterId}'`);
    }
    return doc;
  }
}
