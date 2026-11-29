import { assertTextLength, TEXT_LIMITS } from "../core/text-limits.js";
import { AccessDeniedError, type Actor } from "../core/types.js";
import { restrictedMaterialMessage } from "../core/high-sensitivity.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import {
  ESignatureStore,
  EsignatureError,
  envelopeSourceMarks,
  type EnvelopeSourceMarks,
  type SignatureEnvelope,
  type Signer,
} from "../core/esignature.js";
import type { DocumentStore } from "../core/document-store.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import { assertSafeEmailAddress, type EmailSender } from "../integrations/email-sender.js";
import { canStampPdf, documentHash, renderPlainTextPdf, stampCertificateOfCompletion } from "../integrations/esignature-pdf.js";

/** A signer's name, as staff enter it and as the signer types it — long enough for any real name, short enough to fit the certificate. */
const MAX_NAME_LENGTH = 200;

/** How much of a signer's reason for declining is kept. */
const MAX_DECLINE_REASON_LENGTH = 2000;

/**
 * What the signer sees for a request on hold. It never says why: the
 * signer is outside the firm, and "protective order" or "restricted" would
 * itself say something about the file.
 */
export const SIGNATURE_ON_HOLD_MESSAGE =
  "This signature request is on hold, so it can't be opened or signed right now. The firm that sent it will be in touch; contact them if you have questions.";

/** Why a pending request is held, for staff (see `envelopeSourceMarks`). */
export type HoldReason = "protective_order" | "high_sensitivity";

function holdReasons(envelope: SignatureEnvelope, marks: EnvelopeSourceMarks): HoldReason[] {
  if (envelope.status !== "sent") return [];
  return [...(marks.protectiveOrder ? ["protective_order" as const] : []), ...(marks.highSensitivity ? ["high_sensitivity" as const] : [])];
}

/**
 * The paralegal/attorney-facing surface backing a "Signatures" panel —
 * getting an already-attorney-approved document actually signed, by
 * whoever needs to sign it (a client, a witness, opposing counsel on a
 * stipulation — the signer is deliberately **not** assumed to be a
 * Docket user of any kind, so this never goes through the client portal
 * or `AccessControl`'s `client_portal` category at all).
 *
 * Two different trust boundaries live in this one service, matching the
 * two different callers: staff-facing methods take an `Actor` and go
 * through `AccessControl` exactly like `DraftingService`/`DocumentsService`;
 * the signer-facing methods (`getForSigner`/`getDocumentForSigner`/`sign`/
 * `decline`) take a bare bearer token instead, because the signer has no
 * Docket session to authenticate with — the same shape as
 * `AuthService.resetPasswordWithToken`, where holding the token already is
 * the proof.
 *
 * **The source lookup is where the non-negotiable review-gate rule (§1)
 * actually gets enforced for this feature**: a `work_product` source must
 * already be `"released"` — never `draft`/`pending_review`/`approved` — so
 * sending something for signature can never become a second way around
 * the attorney checkpoint. A staff-uploaded PDF `document` has no such
 * gate, since it was never agent-drafted content to begin with.
 */
function requireSigningRole(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`sending something for signature is paralegal/attorney-only (got role '${actor.role}')`);
  }
}

export interface SignerInput {
  name: string;
  email: string;
}

export interface SignerView {
  id: string;
  name: string;
  email: string;
  status: Signer["status"];
  signedAt?: string;
  declinedAt?: string;
  declineReason?: string;
}

export interface EnvelopeSummary {
  id: string;
  matterId: string;
  title: string;
  sourceKind: SignatureEnvelope["sourceKind"];
  sourceId: string;
  status: SignatureEnvelope["status"];
  createdBy: string;
  createdAt: string;
  completedAt?: string;
  voidReason?: string;
  signers: SignerView[];
  /**
   * Present while the request is pending and its file (or draft) has been
   * marked since it was sent: the signer's link won't open or sign it until
   * an attorney voids the request or removes the mark.
   */
  onHold?: HoldReason[];
}

function summarizeSigner(s: Signer): SignerView {
  return {
    id: s.id,
    name: s.name,
    email: s.email,
    status: s.status,
    ...(s.signedAt ? { signedAt: s.signedAt } : {}),
    ...(s.declinedAt ? { declinedAt: s.declinedAt } : {}),
    ...(s.declineReason ? { declineReason: s.declineReason } : {}),
  };
}

function summarize(e: SignatureEnvelope, marks: EnvelopeSourceMarks): EnvelopeSummary {
  const onHold = holdReasons(e, marks);
  return {
    id: e.id,
    matterId: e.matterId,
    title: e.title,
    sourceKind: e.sourceKind,
    sourceId: e.sourceId,
    status: e.status,
    createdBy: e.createdBy,
    createdAt: e.createdAt,
    ...(e.completedAt ? { completedAt: e.completedAt } : {}),
    ...(e.voidReason ? { voidReason: e.voidReason } : {}),
    signers: e.signers.map(summarizeSigner),
    ...(onHold.length > 0 ? { onHold } : {}),
  };
}

export interface SignerSigningStatus {
  title: string;
  signerName: string;
  signerStatus: Signer["status"];
  envelopeStatus: SignatureEnvelope["status"];
  /** The request is on hold (see `SIGNATURE_ON_HOLD_MESSAGE`); the title is withheld too. */
  onHold?: true;
}

export class ESignatureService {
  #store: ESignatureStore;
  #accessControl: AccessControl;
  #auditLog: AuditLog;
  #documents: DocumentStore;
  #workProducts: WorkProductStore;
  #baseUrl: string;
  #email: EmailSender | undefined;
  #firmName: string;

  constructor(params: {
    store: ESignatureStore;
    accessControl: AccessControl;
    auditLog: AuditLog;
    documents: DocumentStore;
    workProducts: WorkProductStore;
    /** Externally reachable base URL the signing link points at (e.g. https://docket.example.com) — no trailing slash. */
    baseUrl: string;
    email?: EmailSender;
    firmName?: string;
  }) {
    this.#store = params.store;
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
    this.#documents = params.documents;
    this.#workProducts = params.workProducts;
    this.#baseUrl = params.baseUrl;
    this.#email = params.email;
    this.#firmName = params.firmName ?? "Docket";
  }

  /* -------------------------- staff-facing -------------------------- */

  async send(
    actor: Actor,
    params: {
      matterId: string;
      title: string;
      sourceKind: SignatureEnvelope["sourceKind"];
      sourceId: string;
      signers: SignerInput[];
    },
  ): Promise<{ envelope: EnvelopeSummary; signingUrls: Record<string, string>; emailed: boolean }> {
    requireSigningRole(actor);
    this.#accessControl.authorize({ actor, matterId: params.matterId, category: "case_file" });
    if (params.signers.length === 0) throw new EsignatureError("at least one signer is required");
    for (const s of params.signers) {
      if (!s.name.trim()) throw new EsignatureError("every signer needs a name");
      if (s.name.trim().length > MAX_NAME_LENGTH) throw new EsignatureError(`a signer's name must be at most ${MAX_NAME_LENGTH} characters`);
      assertSafeEmailAddress(s.email);
    }

    const { bytes, title } = await this.#resolveSource(params.matterId, params.sourceKind, params.sourceId, params.title);
    const { envelope, tokens } = this.#store.create({
      matterId: params.matterId,
      title,
      sourceKind: params.sourceKind,
      sourceId: params.sourceId,
      documentHash: documentHash(bytes),
      pdfContent: bytes.toString("base64"),
      createdBy: actor.id,
      signers: params.signers,
    });

    const signingUrls: Record<string, string> = {};
    for (const signer of envelope.signers) {
      signingUrls[signer.id] = `${this.#baseUrl}/sign.html?token=${tokens[signer.id]}`;
    }

    // A mail failure here doesn't abort the send — the envelope already
    // exists and staff still has the raw links to deliver by hand, same
    // "degrade, don't fail" reasoning as every other optional-email path
    // in this project (`InvoicingService.emailInvoice` is the one
    // exception, because there the mail *is* the whole point of the call).
    let emailed = false;
    if (this.#email?.canSend) {
      for (const signer of envelope.signers) {
        try {
          await this.#email.send({
            to: signer.email,
            subject: `Please review and sign: ${title}`,
            text: `${signer.name},\n\n${this.#firmName} has sent you a document to review and sign: "${title}".\n\nReview and sign here:\n${signingUrls[signer.id]}\n\nThis link is personal to you and expires in 14 days. If you weren't expecting this, you can ignore this message.`,
          });
          emailed = true;
        } catch {
          // Recorded only by the absence of `emailed` for this signer's
          // row in the response — the signing link itself still works.
        }
      }
    }

    this.#auditLog.append({
      actor,
      matterId: params.matterId,
      action: "esignature_sent",
      detail: `envelope=${envelope.id} title=${title} source=${params.sourceKind}:${params.sourceId} signers=${envelope.signers
        .map((s) => s.email)
        .join(",")}`,
    });
    return { envelope: this.#summarize(envelope), signingUrls, emailed };
  }

  get(actor: Actor, matterId: string, id: string): EnvelopeSummary {
    requireSigningRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const envelope = this.#requireOnMatter(matterId, id);
    this.#authorizeTier(actor, envelope);
    return this.#summarize(envelope);
  }

  /**
   * A request made from a file or draft now in the high-sensitivity tier
   * is left out for anyone outside it, like the file itself: its title is
   * usually the file's name.
   */
  listByMatter(actor: Actor, matterId: string): EnvelopeSummary[] {
    requireSigningRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const seesTier = this.#accessControl.permits(actor, matterId, "high_sensitivity");
    return this.#store
      .listByMatter(matterId)
      .filter((e) => seesTier || !this.#marks(e).highSensitivity)
      .map((e) => this.#summarize(e));
  }

  /**
   * Every request still out for signature that's on hold, across the
   * matters the caller can open, oldest first — for Home's "Needs your
   * attention". A hold only shows on the Signatures panel otherwise, and
   * the signer waiting on a link that won't open is told nothing about
   * why. A matter the caller can't reach is left out without a word, as
   * in the receivables list, and a request made from a high-sensitivity
   * item is left out for anyone outside the tier, as in `listByMatter`.
   * Checked with `permits()`, not `authorize()`: a list across matters
   * would otherwise write a denial to the audit log per row.
   */
  listOnHold(actor: Actor): EnvelopeSummary[] {
    requireSigningRole(actor);
    const reach = new Map<string, { file: boolean; tier: boolean }>();
    const reachOf = (matterId: string) => {
      let r = reach.get(matterId);
      if (!r) {
        r = {
          file: this.#accessControl.permits(actor, matterId, "case_file"),
          tier: this.#accessControl.permits(actor, matterId, "high_sensitivity"),
        };
        reach.set(matterId, r);
      }
      return r;
    };
    return this.#store
      .listAll()
      .filter((e) => e.status === "sent" && this.#isHeld(e))
      .filter((e) => {
        const r = reachOf(e.matterId);
        return r.file && (r.tier || !this.#marks(e).highSensitivity);
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((e) => this.#summarize(e));
  }

  /**
   * How many requests still out for signature were made from this file or
   * draft — the ones a mark just put on hold. For the marking routes to
   * say so; reads only.
   */
  pendingFromSource(matterId: string, sourceKind: SignatureEnvelope["sourceKind"], sourceId: string): number {
    return this.#store.listByMatter(matterId).filter((e) => e.status === "sent" && e.sourceKind === sourceKind && e.sourceId === sourceId).length;
  }

  /** Attorney-only, same reasoning as voiding an invoice: a paralegal can prepare and send a request, but withdrawing one already out for signature is supervisory. */
  void(actor: Actor, matterId: string, id: string, reason: string): EnvelopeSummary {
    if (actor.role !== "attorney") {
      throw new AccessDeniedError("voiding a signature request is attorney-only");
    }
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    this.#requireOnMatter(matterId, id);
    if (!reason.trim()) throw new EsignatureError("a reason is required to void a signature request");
    assertTextLength(reason, "a reason for voiding", TEXT_LIMITS.reason);
    const updated = this.#store.void(id, actor.id, reason.trim());
    this.#auditLog.append({ actor, matterId, action: "esignature_voided", detail: `envelope=${id} reason=${reason.trim()}` });
    return this.#summarize(updated);
  }

  async downloadFinal(actor: Actor, matterId: string, id: string): Promise<{ filename: string; data: Buffer }> {
    requireSigningRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });
    const envelope = this.#requireOnMatter(matterId, id);
    // The signed copy is the whole document: the tier applies to it as it
    // does to the file it was made from.
    this.#authorizeTier(actor, envelope);
    if (envelope.status !== "completed") {
      throw new EsignatureError(`envelope '${id}' is not yet fully signed`);
    }
    if (!envelope.finalPdfContent) {
      throw new EsignatureError(
        `every signer has signed envelope '${id}', but the signed copy with its certificate couldn't be produced — the audit log has the reason`,
      );
    }
    const safe = envelope.title.replace(/[^\w\-. ]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    return { filename: `${safe || id}.pdf`, data: Buffer.from(envelope.finalPdfContent, "base64") };
  }

  /* ------------------------- signer-facing --------------------------- *
   * No Actor anywhere below — the signer has no Docket session, the same
   * token-is-the-proof shape as AuthService.resetPasswordWithToken.      */

  getForSigner(token: string): SignerSigningStatus {
    const found = this.#store.findSignerByToken(token);
    if (!found) throw new EsignatureError("this signing link is invalid, expired, or has already been used");
    if (this.#isHeld(found.envelope)) {
      return {
        title: "Signature request",
        signerName: found.signer.name,
        signerStatus: found.signer.status,
        envelopeStatus: found.envelope.status,
        onHold: true,
      };
    }
    return {
      title: found.envelope.title,
      signerName: found.signer.name,
      signerStatus: found.signer.status,
      envelopeStatus: found.envelope.status,
    };
  }

  getDocumentForSigner(token: string): Buffer {
    const found = this.#store.findSignerByToken(token);
    if (!found) throw new EsignatureError("this signing link is invalid, expired, or has already been used");
    this.#refuseIfHeld(found, "open the document");
    return Buffer.from(found.envelope.pdfContent, "base64");
  }

  async sign(token: string, params: { signatureText: string; ipAddress?: string; userAgent?: string }): Promise<void> {
    const found = this.#store.findSignerByToken(token);
    if (!found) throw new EsignatureError("this signing link is invalid, expired, or has already been used");
    const signatureText = params.signatureText.trim();
    if (!signatureText) throw new EsignatureError("type your name to sign");
    if (signatureText.length > MAX_NAME_LENGTH) {
      throw new EsignatureError(`type your name to sign — at most ${MAX_NAME_LENGTH} characters`);
    }
    this.#refuseIfHeld(found, "sign");

    const updated = this.#store.recordSignature(found.envelope.id, found.signer.id, {
      signatureText,
      ...(params.ipAddress ? { ipAddress: params.ipAddress } : {}),
      ...(params.userAgent ? { userAgent: params.userAgent } : {}),
    });

    // The signature is recorded, so it is audited now, before anything
    // that could fail. Building the certificate used to come first, and
    // when it threw the signature was on the envelope but in no log.
    const completed = updated.status === "completed";
    this.#auditLog.append({
      actor: { id: found.signer.email, role: "anonymous" },
      matterId: found.envelope.matterId,
      action: "esignature_signed",
      detail: `envelope=${found.envelope.id} signer=${found.signer.id} signedAs=${signatureText}${completed ? " (all signers complete — envelope fully executed)" : ""}`,
    });
    if (!completed) return;

    // A failure here is the firm's to sort out, not the signer's: their
    // signature stands, so they aren't shown an error for it.
    try {
      const final = await stampCertificateOfCompletion(Buffer.from(updated.pdfContent, "base64"), {
        envelopeId: updated.id,
        title: updated.title,
        hash: updated.documentHash,
        signers: updated.signers.map((s) => ({
          name: s.name,
          email: s.email,
          signatureText: s.signatureText,
          signedAt: s.signedAt,
          ipAddress: s.ipAddress,
        })),
      });
      this.#store.setFinalDocument(updated.id, final.toString("base64"));
    } catch (err) {
      this.#auditLog.append({
        actor: { id: found.signer.email, role: "anonymous" },
        matterId: found.envelope.matterId,
        action: "esignature_certificate_failed",
        detail: `envelope=${found.envelope.id} error=${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  decline(token: string, reason: string): void {
    const found = this.#store.findSignerByToken(token);
    if (!found) throw new EsignatureError("this signing link is invalid, expired, or has already been used");
    // Optional, typed by someone with no account, and kept on the envelope
    // and in the audit log for good: a reason of any length used to be
    // stored whole (900 KB, in a test). Declining is what matters, so a long
    // reason is shortened rather than the decline refused.
    const trimmed = reason.trim();
    const note = trimmed.length > MAX_DECLINE_REASON_LENGTH ? `${trimmed.slice(0, MAX_DECLINE_REASON_LENGTH)} … (shortened)` : trimmed;
    this.#store.declineBySigner(found.envelope.id, found.signer.id, note);
    this.#auditLog.append({
      actor: { id: found.signer.email, role: "anonymous" },
      matterId: found.envelope.matterId,
      action: "esignature_declined",
      detail: `envelope=${found.envelope.id} signer=${found.signer.id} reason=${note}`,
    });
  }

  /* ------------------------------------------------------------------ */

  #marks(envelope: SignatureEnvelope): EnvelopeSourceMarks {
    return envelopeSourceMarks(envelope, { documents: this.#documents, workProducts: this.#workProducts });
  }

  #summarize(envelope: SignatureEnvelope): EnvelopeSummary {
    return summarize(envelope, this.#marks(envelope));
  }

  #isHeld(envelope: SignatureEnvelope): boolean {
    return holdReasons(envelope, this.#marks(envelope)).length > 0;
  }

  /** Asking for one request by id goes through authorize(), so a refusal is on the record. */
  #authorizeTier(actor: Actor, envelope: SignatureEnvelope): void {
    if (this.#marks(envelope).highSensitivity) {
      this.#accessControl.authorize({ actor, matterId: envelope.matterId, category: "high_sensitivity" });
    }
  }

  /**
   * Declining is still allowed while a request is held: it narrows, and
   * the signer may simply want to say no. Opening and signing aren't.
   * Each refusal is audited, so "did anyone open it after it was marked?"
   * has an answer.
   */
  #refuseIfHeld(found: { envelope: SignatureEnvelope; signer: Signer }, attempted: string): void {
    const reasons = holdReasons(found.envelope, this.#marks(found.envelope));
    if (reasons.length === 0) return;
    this.#auditLog.append({
      actor: { id: found.signer.email, role: "anonymous" },
      matterId: found.envelope.matterId,
      action: "esignature_on_hold_refused",
      detail: `envelope=${found.envelope.id} signer=${found.signer.id} tried to ${attempted}; held because the source is marked ${reasons.join(" and ").replace(/_/g, " ")}`,
    });
    throw new EsignatureError(SIGNATURE_ON_HOLD_MESSAGE);
  }

  async #resolveSource(
    matterId: string,
    sourceKind: SignatureEnvelope["sourceKind"],
    sourceId: string,
    titleOverride: string,
  ): Promise<{ bytes: Buffer; title: string }> {
    if (sourceKind === "document") {
      const doc = this.#documents.get(sourceId);
      if (!doc || doc.matterId !== matterId) throw new EsignatureError(`no document '${sourceId}' on matter '${matterId}'`);
      if (doc.contentType !== "application/pdf") {
        throw new EsignatureError(`'${doc.fileName}' is not a PDF — only a PDF document can be sent for signature`);
      }
      // Signers are outside the firm and the file is emailed to them: that
      // is distribution, which both marks exist to stop.
      if (doc.highSensitivity) {
        throw new EsignatureError(restrictedMaterialMessage(`'${doc.fileName}'`, "sent out for signature"));
      }
      if (doc.protectiveOrder) {
        throw new EsignatureError(
          `'${doc.fileName}' is marked as protective-order material, so it can't be sent out for signature. An attorney can remove the mark if the order allows it.`,
        );
      }
      const bytes = Buffer.from(doc.content, "base64");
      if (!(await canStampPdf(bytes))) {
        throw new EsignatureError(
          `'${doc.fileName}' couldn't be opened as a PDF — it may be damaged or password-protected. Save an unprotected copy and upload that.`,
        );
      }
      return { bytes, title: titleOverride.trim() || doc.fileName };
    }
    const wp = this.#workProducts.get(sourceId);
    if (!wp || wp.matterId !== matterId) throw new EsignatureError(`no draft '${sourceId}' on matter '${matterId}'`);
    if (wp.highSensitivity) {
      throw new EsignatureError(restrictedMaterialMessage(`draft '${sourceId}'`, "sent out for signature"));
    }
    if (wp.status !== "released") {
      throw new EsignatureError(
        `draft '${sourceId}' must be released by an attorney before it can be sent for signature (status is '${wp.status}')`,
      );
    }
    const title = titleOverride.trim() || `${wp.kind} — ${matterId}`;
    return { bytes: await renderPlainTextPdf(title, wp.content), title };
  }

  #requireOnMatter(matterId: string, id: string): SignatureEnvelope {
    const envelope = this.#store.get(id);
    if (!envelope || envelope.matterId !== matterId) {
      throw new EsignatureError(`no signature envelope '${id}' on matter '${matterId}'`);
    }
    return envelope;
  }
}
