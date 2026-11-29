import { assertListLength, assertTextLength, LIST_LIMITS, TEXT_LIMITS } from "../core/text-limits.js";
import { AccessControl } from "../core/access-control.js";
import { renderRiskMemo, type RiskAssessmentInput } from "../core/risk-assessment.js";
import type { AuditLog } from "../core/audit.js";
import { WorkProduct } from "../core/review-gate.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import {
  DEADLINE_REQUIRES_REDUNDANT_VERIFICATION_FLAG,
  checkDeadlineInput,
  type DeadlineTracker,
  type DeadlineType,
} from "../core/deadline.js";
import type { PracticeAreaModule } from "../config/practice-area.js";
import type { Actor } from "../core/types.js";
import { PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG } from "../core/protective-order.js";
import type { UtilizationTracker } from "../core/utilization.js";

/**
 * Paralegal agent drafting functions (§3, §8 build order step 4). This is
 * the practice-area-agnostic drafting engine — it owns no legal-content
 * knowledge itself, only the hard-coded behaviors §3 requires of every
 * practice area:
 *
 *  - every draft is access-controlled via `AccessControl` before creation
 *  - every draft is a `WorkProduct`, so nothing it produces can leave the
 *    system without the review-gate's attorney checkpoint
 *  - legal research summaries always carry a mandatory attorney-
 *    verification flag — not module-configurable, not optional
 *  - deadline-referencing drafts always carry a mandatory redundant-
 *    verification flag, since §3 calls agent-calculated deadlines "the top
 *    malpractice risk in criminal defense" (§7 open item #1 is the full
 *    calendar-redundancy system; this is the enforced stopgap until that
 *    exists — an attorney must clear it before approval either way)
 *  - practice-area-specific hard triggers (e.g. Padilla) are still applied,
 *    via `PracticeAreaModule.deriveWorkProductFlags`
 */
export const RESEARCH_REQUIRES_VERIFICATION_FLAG = "research_requires_attorney_verification";
/**
 * Unconditional, like the research-verification flag above: text
 * extracted from an uploaded PDF (via `integrations/pdf-text.ts`) can be
 * wrong or incomplete — a scanned/image-only page yields no text at all,
 * and even a real text layer can carry OCR artifacts or lose layout
 * (tables, multi-column text). A drafted report built from it is never
 * more reliable than that extraction, so it always needs the same
 * attorney sign-off before it can be treated as accurate.
 */
export const PDF_EXTRACTION_REQUIRES_VERIFICATION_FLAG = "pdf_extraction_requires_attorney_verification";
/**
 * Unconditional, like the two above: a risk memo's severity and
 * likelihood are professional judgments, and the score is only as good as
 * those two inputs. The review gate already requires an attorney to
 * approve any draft; this flag additionally makes the approving attorney
 * explicitly clear it, so a memo whose rating nobody actually looked at
 * can't be approved by reflex.
 */
export const RISK_ASSESSMENT_REQUIRES_ATTORNEY_JUDGMENT_FLAG = "risk_assessment_requires_attorney_judgment";
/** Re-exported from core/deadline.ts, where it conceptually belongs, for backward compatibility. */
export { DEADLINE_REQUIRES_REDUNDANT_VERIFICATION_FLAG };

export interface DraftFromTemplateRequest {
  templateId: string;
  content: string;
  /** Passed through to the module's deriveWorkProductFlags (e.g. { clientIsNoncitizen: true }). */
  context?: Record<string, unknown>;
  /** If this draft references a calculated deadline, it's flagged for redundant verification. */
  deadlineDate?: string;
  /** Defaults to "other" if a deadlineDate is given without a type. */
  deadlineType?: DeadlineType;
  /** Cooperating-witness/informant material: the draft goes in the high-sensitivity tier (see `core/high-sensitivity.ts`). */
  highSensitivity?: boolean;
}

export interface ResearchSummaryRequest {
  content: string;
  citations: string[];
}

export interface BillingNarrativeRequest {
  content: string;
}

export interface DocumentReportRequest {
  /** The uploaded PDF this report was generated from — see core/document-store.ts. */
  sourceDocumentId: string;
  sourceFileName: string;
  /** Raw text pulled from the PDF (see integrations/pdf-text.ts) — never edited by this method, only wrapped in a report header. */
  extractedText: string;
  pageCount: number;
  /**
   * The source file is marked "protective order — no distribution"
   * (`CaseDocument.protectiveOrder`). The report repeats what's in it, so
   * it arrives carrying the protective-order review flag.
   */
  protectiveOrderMaterial?: boolean;
  /** The source file is in the high-sensitivity tier, so the report repeating it is too. */
  highSensitivityMaterial?: boolean;
}

let workProductSequence = 0;
function nextWorkProductId(kind: string): string {
  workProductSequence += 1;
  return `wp_${kind}_${workProductSequence}`;
}

export class ParalegalDraftingSession {
  #actor: Actor;
  #matterId: string;
  #accessControl: AccessControl;
  #auditLog: AuditLog;
  #module: PracticeAreaModule;
  #utilization: UtilizationTracker | undefined;
  #store: WorkProductStore | undefined;
  #deadlineTracker: DeadlineTracker | undefined;
  #utilizationEntryByWorkProduct = new Map<string, string>();

  constructor(params: {
    actor: Actor;
    matterId: string;
    accessControl: AccessControl;
    auditLog: AuditLog;
    module: PracticeAreaModule;
    utilization?: UtilizationTracker;
    store?: WorkProductStore;
    deadlineTracker?: DeadlineTracker;
  }) {
    this.#actor = params.actor;
    this.#matterId = params.matterId;
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
    this.#module = params.module;
    this.#utilization = params.utilization;
    this.#store = params.store;
    this.#deadlineTracker = params.deadlineTracker;
  }

  /** §3: "Draft from templates: engagement letters, discovery requests, correspondence, motions." */
  draftFromTemplate(request: DraftFromTemplateRequest): WorkProduct {
    const template = this.#module.templates.find((t) => t.id === request.templateId);
    if (!template) {
      throw new Error(`unknown document template '${request.templateId}' for module '${this.#module.id}'`);
    }
    // Checked before the draft exists: refusing the date afterwards would
    // leave a draft flagged for a deadline nobody recorded.
    if (request.deadlineDate !== undefined) {
      checkDeadlineInput({ matterId: this.#matterId, type: request.deadlineType ?? "other", date: request.deadlineDate });
    }

    const workProduct = this.#startDraft(request.templateId, request.content, `draft ${template.name}`);

    const flags = [
      ...template.requiredFlags,
      ...this.#module.deriveWorkProductFlags(request.templateId, request.context ?? {}),
    ];
    for (const flag of flags) workProduct.addFlag(flag);

    if (request.highSensitivity) workProduct.markHighSensitivity(this.#actor, "marked when drafted");

    if (request.deadlineDate !== undefined) {
      const type = request.deadlineType ?? "other";
      workProduct.addFlag(DEADLINE_REQUIRES_REDUNDANT_VERIFICATION_FLAG);
      workProduct.attachDeadline({ type, date: request.deadlineDate });
      this.#deadlineTracker?.record({
        matterId: this.#matterId,
        type,
        date: request.deadlineDate,
        source: "agent",
        note: `calculated while drafting ${request.templateId} (${workProduct.id})`,
      });
    }

    return workProduct;
  }

  /**
   * §3: "Legal research summaries, with citations, explicitly flagged as
   * needing attorney verification." Unlike template drafts, this flag is
   * unconditional — there is no context under which a research summary
   * skips it.
   */
  draftResearchSummary(request: ResearchSummaryRequest): WorkProduct {
    if (request.citations.length === 0) {
      throw new Error("a research summary must include at least one citation");
    }
    assertListLength(request.citations, "a research summary", LIST_LIMITS.citations);
    for (const citation of request.citations) assertTextLength(citation, "a citation", TEXT_LIMITS.line);
    const content = `${request.content}\n\nCitations:\n${request.citations.map((c) => `- ${c}`).join("\n")}`;
    const workProduct = this.#startDraft("research_summary", content, "draft legal research summary");
    workProduct.addFlag(RESEARCH_REQUIRES_VERIFICATION_FLAG);
    return workProduct;
  }

  /**
   * A report drafted from a previously uploaded PDF's extracted text
   * (§3's "draft from templates" family, extended to PDF intake). Unlike
   * `draftFromTemplate`, this always carries
   * `PDF_EXTRACTION_REQUIRES_VERIFICATION_FLAG` unconditionally — see
   * that flag's doc comment for why.
   */
  draftDocumentReport(request: DocumentReportRequest): WorkProduct {
    if (!request.extractedText.trim()) {
      throw new Error("no extractable text was found in this PDF — it may be a scanned/image-only document");
    }
    const heading = `Document analysis report — ${request.sourceFileName} (${request.pageCount} page${request.pageCount === 1 ? "" : "s"})`;
    const marking = request.protectiveOrderMaterial ? "\nSource is protective-order material — no distribution.\n" : "";
    const content = `${heading}\n${marking}\n${request.extractedText}`;
    const workProduct = this.#startDraft("document_report", content, `draft report from ${request.sourceFileName}`);
    workProduct.addFlag(PDF_EXTRACTION_REQUIRES_VERIFICATION_FLAG);
    if (request.protectiveOrderMaterial) workProduct.addFlag(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG);
    if (request.highSensitivityMaterial) {
      workProduct.markHighSensitivity(this.#actor, `drafted from high-sensitivity document ${request.sourceDocumentId}`);
    }
    return workProduct;
  }

  /**
   * A risk memo (see `core/risk-assessment.ts`): the caller supplies the
   * severity/likelihood and their reasoning, the score and level are
   * computed, and the result is an ordinary draft carrying
   * `RISK_ASSESSMENT_REQUIRES_ATTORNEY_JUDGMENT_FLAG`.
   */
  draftRiskAssessment(request: RiskAssessmentInput): WorkProduct {
    const { content, risk } = renderRiskMemo(request);
    const workProduct = this.#startDraft("risk_assessment", content, `draft risk assessment (${risk.level}, score ${risk.score})`);
    workProduct.addFlag(RISK_ASSESSMENT_REQUIRES_ATTORNEY_JUDGMENT_FLAG);
    return workProduct;
  }

  /**
   * §3/§4: billing/time-entry narrative drafts — internal only, but still a
   * `WorkProduct` since a narrative that reaches an invoice is exactly the
   * case §1's non-negotiable rule names explicitly. Access-scoped to
   * `billing_internal` rather than `case_file`.
   */
  draftBillingNarrative(request: BillingNarrativeRequest): WorkProduct {
    return this.#startDraft("billing_narrative", request.content, "draft billing narrative", "billing_internal");
  }

  /** Marks the paralegal's part of a draft done and submits it into the review gate. */
  submitForReview(workProduct: WorkProduct): void {
    workProduct.submitForReview(this.#actor);
    const utilizationEntryId = this.#utilizationEntryByWorkProduct.get(workProduct.id);
    if (this.#utilization && utilizationEntryId) {
      this.#utilization.finish(utilizationEntryId, "completed");
    }
  }

  /** Revise a draft still in `draft`/`revision_requested` — throws otherwise (see review-gate.ts). */
  reviseDraft(workProduct: WorkProduct, newContent: string): void {
    workProduct.reviseDraft(this.#actor, newContent);
  }

  #startDraft(
    kind: string,
    content: string,
    utilizationDescription: string,
    category: "case_file" | "billing_internal" = "case_file",
  ): WorkProduct {
    this.#accessControl.authorize({ actor: this.#actor, matterId: this.#matterId, category });
    // Every draft, of every kind, is created here.
    assertTextLength(content, "a draft", TEXT_LIMITS.draft);

    const utilizationEntryId = this.#utilization?.start({
      matterId: this.#matterId,
      agentRole: "paralegal",
      taskType: category === "billing_internal" ? "other" : "drafting",
      description: utilizationDescription,
    }).id;

    const workProduct = new WorkProduct(
      { id: nextWorkProductId(kind), matterId: this.#matterId, kind, content },
      this.#auditLog,
    );

    if (utilizationEntryId) {
      this.#utilizationEntryByWorkProduct.set(workProduct.id, utilizationEntryId);
    }

    this.#store?.register(workProduct);

    return workProduct;
  }
}
