import { MAX_PROTECTIVE_ORDER_NOTE_LENGTH, ProtectiveOrderError } from "./protective-order.js";
import { HighSensitivityError, restrictedMaterialMessage } from "./high-sensitivity.js";

/**
 * Central in-memory registry of uploaded case documents — the place a
 * paralegal or attorney stores a named file (a contract, exhibit, scanned
 * form, etc.) against a matter, separate from `WorkProductStore`'s drafted
 * text (motions/letters/research the agent itself writes). No access
 * control lives here — that's `AccessControl`/the review-ui service's job,
 * same split as `WorkProductStore`.
 *
 * Content is stored as a base64 string directly in the record (matching
 * this project's single-JSON-blob persistence model — see
 * `src/persistence/`) rather than on a separate filesystem/object-store
 * path, so `toSnapshot()`/`fromSnapshot()` round-trip a document exactly
 * like every other stateful core object.
 */
export interface CaseDocument {
  id: string;
  matterId: string;
  fileName: string;
  contentType: string;
  /** Base64-encoded file bytes. */
  content: string;
  size: number;
  uploadedBy: string;
  uploadedAt: string;
  /**
   * Whether the client can see and download this document through the
   * client portal. Defaults to `false` — an uploaded file starts private
   * the same way a draft starts unreviewed, and someone on staff has to
   * make an affirmative choice to share it, the same as `close()`
   * requiring a note rather than inferring disposition. The one
   * exception is a document a client uploaded themselves (see
   * `uploadedByClient`) — that one starts visible to the client who just
   * sent it, since hiding someone's own upload from them would be a
   * confusing "did that even go through?" experience.
   */
  visibleToClient: boolean;
  /**
   * True only for a document a client uploaded through their own portal
   * (see `ClientPortalService.uploadDocument`), never for one staff
   * uploaded on a client's behalf. Surfaced to staff in the Cases panel
   * so an incoming client file is visually distinct from one the firm
   * put there itself — a client-submitted document hasn't been looked at
   * by anyone on staff yet, the same "flag it, don't auto-trust it"
   * reasoning as `RESEARCH_REQUIRES_VERIFICATION_FLAG`.
   */
  uploadedByClient: boolean;
  /**
   * "Protective order — no distribution" (spec §3). Discovery produced
   * under a protective order can't go wherever a document can: while this
   * is set the file can't be shared with the client portal (marking it
   * withdraws any sharing already in place) or sent out for signature, a
   * condensed copy carries the mark too, a report drafted from it arrives
   * with the protective-order review flag, and the client-file export
   * withholds its contents. Anyone who can reach the matter can mark a
   * file; removing the mark is an attorney's call
   * (`DocumentsService.setProtectiveOrder`). Absent on snapshots written
   * before the tag existed, read as unmarked.
   */
  protectiveOrder: boolean;
  /** Which order, and what it allows — shown wherever the mark is. */
  protectiveOrderNote?: string;
  /**
   * In the high-sensitivity tier (spec §3: cooperating-witness/informant
   * material) — see `core/high-sensitivity.ts`. Only someone who passes
   * `AccessControl`'s `high_sensitivity` check sees it, and it is never
   * shared with the client. Absent on older snapshots, read as unmarked.
   */
  highSensitivity: boolean;
}

/** A protective-order note on one line, at most `MAX_PROTECTIVE_ORDER_NOTE_LENGTH` characters; empty means none. */
export function normalizedProtectiveOrderNote(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("a protective-order note must be text");
  const note = value.replace(/\s+/g, " ").trim();
  if (note.length > MAX_PROTECTIVE_ORDER_NOTE_LENGTH) {
    throw new Error(`a protective-order note can be at most ${MAX_PROTECTIVE_ORDER_NOTE_LENGTH} characters`);
  }
  return note || undefined;
}

/**
 * A file's type as a response header can carry it: `type/subtype`, lower
 * case, parameters dropped. Both fields arrive from the browser (or any
 * HTTP client) and go straight back out in `Content-Type` and the
 * download's filename, so a line break in either made the file
 * impossible to download — Node refuses the header — and anything
 * malformed is stored as plain bytes rather than refused, since the
 * browser decides the type and a person can't fix it.
 */
export function normalizedContentType(value: string): string {
  const type = value.split(";")[0]!.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(type) ? type : "application/octet-stream";
}

/** A file name on one line: control characters dropped, runs of space collapsed, at most 255 characters. */
export function normalizedFileName(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 255);
}

/**
 * A document's bytes, as the base64 the browser sends. Anything else used
 * to be stored as given and only went wrong at download: Node's decoder
 * skips characters it doesn't know and decodes the rest, so a typo, a
 * value that was never base64, or one still wearing its
 * `data:application/pdf;base64,` prefix came back as a corrupt file with
 * no error anywhere — the prefix's own letters being valid base64. Line
 * breaks (some encoders wrap at 76 columns) are dropped and a data-URL
 * prefix is taken off, since what was meant is clear; anything else that
 * isn't standard, padded base64 is refused.
 */
export function normalizedBase64(content: string): string {
  const withoutPrefix = content.replace(/^data:[^,]*;base64,/i, "");
  const compact = withoutPrefix.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new Error("content must be the file's bytes encoded as base64");
  }
  return compact;
}

export class DocumentStore {
  #byId = new Map<string, CaseDocument>();
  #nextId = 1;

  upload(params: {
    matterId: string;
    fileName: string;
    contentType: string;
    content: string;
    uploadedBy: string;
    uploadedByClient?: boolean;
    protectiveOrder?: boolean;
    protectiveOrderNote?: string;
    highSensitivity?: boolean;
  }): CaseDocument {
    const fileName = normalizedFileName(params.fileName);
    if (!fileName) throw new Error("fileName is required");
    const content = normalizedBase64(params.content);
    const protectiveOrder = params.protectiveOrder === true;
    const protectiveOrderNote = protectiveOrder ? normalizedProtectiveOrderNote(params.protectiveOrderNote) : undefined;
    const highSensitivity = params.highSensitivity === true;
    const document: CaseDocument = {
      id: `doc_${this.#nextId++}`,
      matterId: params.matterId,
      fileName,
      contentType: normalizedContentType(params.contentType),
      content,
      size: Buffer.byteLength(content, "base64"),
      uploadedBy: params.uploadedBy,
      uploadedAt: new Date().toISOString(),
      visibleToClient: (params.uploadedByClient ?? false) && !protectiveOrder && !highSensitivity,
      uploadedByClient: params.uploadedByClient ?? false,
      protectiveOrder,
      ...(protectiveOrderNote ? { protectiveOrderNote } : {}),
      highSensitivity,
    };
    this.#byId.set(document.id, document);
    return document;
  }

  get(id: string): CaseDocument | undefined {
    return this.#byId.get(id);
  }

  /** The one write path for client visibility — a deliberate, auditable act by whoever calls it (see `DocumentsService.setClientVisibility`). */
  setClientVisibility(id: string, visible: boolean): CaseDocument {
    const doc = this.#byId.get(id);
    if (!doc) throw new Error(`no document '${id}'`);
    if (visible && doc.highSensitivity) {
      throw new HighSensitivityError(restrictedMaterialMessage(`'${doc.fileName}'`, "shared with the client"));
    }
    if (visible && doc.protectiveOrder) {
      throw new ProtectiveOrderError(
        `'${doc.fileName}' is marked as protective-order material, so it can't be shared with the client. An attorney can remove the mark if the order allows it.`,
      );
    }
    const updated = { ...doc, visibleToClient: visible };
    this.#byId.set(id, updated);
    return updated;
  }

  /**
   * Marks or unmarks a file as protective-order material. Marking also
   * withdraws client-portal sharing, since a file the client can still
   * open isn't one the mark protects. Who may do which is
   * `DocumentsService`'s call.
   */
  setProtectiveOrder(id: string, marked: boolean, note?: string): { document: CaseDocument; unshared: boolean } {
    const doc = this.#byId.get(id);
    if (!doc) throw new Error(`no document '${id}'`);
    const unshared = marked && doc.visibleToClient;
    const { protectiveOrderNote: _previous, ...rest } = doc;
    const cleanNote = marked ? normalizedProtectiveOrderNote(note) : undefined;
    const updated: CaseDocument = {
      ...rest,
      protectiveOrder: marked,
      visibleToClient: marked ? false : doc.visibleToClient,
      ...(cleanNote ? { protectiveOrderNote: cleanNote } : {}),
    };
    this.#byId.set(id, updated);
    return { document: updated, unshared };
  }

  /** Moves a file into or out of the high-sensitivity tier. Marking withdraws client sharing, as the protective-order mark does. */
  setHighSensitivity(id: string, marked: boolean): { document: CaseDocument; unshared: boolean } {
    const doc = this.#byId.get(id);
    if (!doc) throw new Error(`no document '${id}'`);
    const unshared = marked && doc.visibleToClient;
    const updated: CaseDocument = { ...doc, highSensitivity: marked, visibleToClient: marked ? false : doc.visibleToClient };
    this.#byId.set(id, updated);
    return { document: updated, unshared };
  }

  listAll(): CaseDocument[] {
    return [...this.#byId.values()];
  }

  listByMatter(matterId: string): CaseDocument[] {
    return this.listAll().filter((doc) => doc.matterId === matterId);
  }

  delete(id: string): void {
    this.#byId.delete(id);
  }

  toSnapshot(): CaseDocument[] {
    return this.listAll().map((doc) => ({ ...doc }));
  }

  static fromSnapshot(snapshot: readonly CaseDocument[]): DocumentStore {
    const store = new DocumentStore();
    let maxId = 0;
    for (const doc of snapshot) {
      // `visibleToClient`/`uploadedByClient` may be absent on a snapshot
      // predating client accounts/client uploads — default to false, same
      // as a freshly staff-uploaded file.
      const protectiveOrder = doc.protectiveOrder === true;
      const highSensitivity = doc.highSensitivity === true;
      store.#byId.set(doc.id, {
        ...doc,
        // A marked file is never shared, whatever an older or hand-edited state file says.
        visibleToClient: (doc.visibleToClient ?? false) && !protectiveOrder && !highSensitivity,
        uploadedByClient: doc.uploadedByClient ?? false,
        protectiveOrder,
        highSensitivity,
      });
      const num = Number(doc.id.replace(/^doc_/, ""));
      if (Number.isFinite(num) && num > maxId) maxId = num;
    }
    store.#nextId = maxId + 1;
    return store;
  }
}
