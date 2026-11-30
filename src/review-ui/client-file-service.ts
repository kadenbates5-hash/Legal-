import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import { withoutRestrictedMaterial, type MatterStore, type Matter } from "../core/matters.js";
import type { WorkProductStore } from "../core/work-product-store.js";
import type { DocumentStore, CaseDocument } from "../core/document-store.js";
import type { ResearchLibrary, SavedReference } from "../core/research-library.js";
import type { BillingHoursStore, BillingHoursEntry } from "../core/billing-hours.js";
import type { TrustLedger, TrustEntry } from "../core/trust-ledger.js";
import { PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG } from "../core/protective-order.js";

/** Why an item's contents aren't in the bundle. Its record is, so the attorney knows it exists. */
const WITHHELD_PROTECTIVE_ORDER =
  "Withheld: marked protective order — no distribution. Check what the order allows before producing it.";

const WITHHELD_HIGH_SENSITIVITY =
  "Withheld: high sensitivity (cooperating witness / informant material). Decide separately whether, and how, any of it is produced.";

/** A document as exported: its record, and its bytes unless they were withheld. */
export type ExportedDocument = Omit<CaseDocument, "content"> & { content: string | null; withheld?: string };

/**
 * Exports everything the firm holds for one matter as a single bundle.
 *
 * This exists because **the client file belongs to the client.** A
 * client who changes firms is entitled to their file, and a firm that
 * can only produce it by manually trawling six different systems tends
 * to produce it late and incomplete. Portability is an ethical duty, not
 * a convenience feature — so it's a first-class operation with an audit
 * trail rather than an afterthought.
 *
 * Two deliberate choices:
 *
 * - **Attorney-only.** Handing over a client file is a disclosure
 *   decision with privilege implications (what's included, what's firm
 *   work product, whether a lien applies). That's a supervisory call,
 *   not a bookkeeping one.
 * - **Every export is audited**, with a count of what left. If a file
 *   was produced, the firm should be able to show when and by whom.
 *
 * What it deliberately does *not* do: decide what a client is legally
 * entitled to. Jurisdictions differ on whether internal firm work
 * product and unbilled drafts form part of the client file, and a
 * retaining lien may apply. The bundle marks the categories so an
 * attorney can withhold rather than pretending the question is settled —
 * see `ClientFileExport.notice`.
 */
export interface ClientFileExport {
  matterId: string;
  exportedAt: string;
  exportedBy: string;
  /** Read this before handing the bundle over — see the class doc comment. */
  notice: string;
  matter: Matter | undefined;
  workProducts: {
    id: string;
    kind: string;
    status: string;
    flags: string[];
    content: string | null;
    withheld?: string;
  }[];
  documents: ExportedDocument[];
  researchReferences: SavedReference[];
  /** Logged time; an entry in the high-sensitivity tier keeps its date and hours, not what the work was. */
  billingHours: (Omit<BillingHoursEntry, "description"> & { description: string | null; withheld?: string })[];
  trustLedger: { entries: TrustEntry[]; balanceCents: number };
  counts: Record<string, number>;
}

const EXPORT_NOTICE =
  "This bundle contains everything Docket holds for this matter, including internal firm work product and drafts " +
  "that were never released to the client. Whether those form part of the client's file — and whether a retaining " +
  "lien applies — varies by jurisdiction. Review and withhold before producing this to anyone. The contents of any " +
  "document marked as protective-order material, and of any draft still carrying the protective-order flag, are " +
  "left out: producing them, even to the client, may break the order. So are the contents of anything in the " +
  "high-sensitivity tier (cooperating witness or informant material), the names of any party in that tier, the " +
  "matter's restricted notes, and what was done in any logged time in that tier (its date and hours are kept).";

export class ClientFileService {
  #accessControl: AccessControl;
  #auditLog: AuditLog;
  #matters: MatterStore;
  #workProducts: WorkProductStore;
  #documents: DocumentStore;
  #research: ResearchLibrary;
  #billing: BillingHoursStore;
  #trust: TrustLedger;

  constructor(params: {
    accessControl: AccessControl;
    auditLog: AuditLog;
    matters: MatterStore;
    workProducts: WorkProductStore;
    documents: DocumentStore;
    research: ResearchLibrary;
    billing: BillingHoursStore;
    trust: TrustLedger;
  }) {
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
    this.#matters = params.matters;
    this.#workProducts = params.workProducts;
    this.#documents = params.documents;
    this.#research = params.research;
    this.#billing = params.billing;
    this.#trust = params.trust;
  }

  export(actor: Actor, matterId: string): ClientFileExport {
    if (actor.role !== "attorney") {
      throw new AccessDeniedError(`exporting a client file is attorney-only (got role '${actor.role}')`);
    }
    // Belt and braces: an attorney passes AccessControl for any matter, but
    // routing the export through the same gate as every other read keeps a
    // single place where matter access is decided.
    this.#accessControl.authorize({ actor, matterId, category: "case_file" });

    // Spec §3: the protective-order mark is checked before any sharing
    // action, and handing over a file is one. A draft whose flag an
    // attorney has cleared was judged fit to go; one still carrying it
    // wasn't.
    // High-sensitivity material (core/high-sensitivity.ts) is held back the
    // same way: a client file goes to the client, and informant material
    // reaching a defendant is the harm the tier exists to prevent.
    const workProducts: ClientFileExport["workProducts"] = this.#workProducts.listByMatter(matterId).map((wp) => {
      const withheld = wp.highSensitivity
        ? WITHHELD_HIGH_SENSITIVITY
        : wp.flags.has(PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG)
          ? WITHHELD_PROTECTIVE_ORDER
          : undefined;
      const base = { id: wp.id, kind: wp.kind, status: wp.status, flags: [...wp.flags] };
      return withheld ? { ...base, content: null, withheld } : { ...base, content: wp.content };
    });
    const documents: ExportedDocument[] = this.#documents.listByMatter(matterId).map((doc) => {
      const withheld = doc.highSensitivity ? WITHHELD_HIGH_SENSITIVITY : doc.protectiveOrder ? WITHHELD_PROTECTIVE_ORDER : undefined;
      return withheld ? { ...doc, content: null, withheld } : { ...doc };
    });
    // A cooperating witness's name on the party list is the tier's most
    // dangerous line, and this file goes to the client. Left off the
    // exported record with the restricted notes, and counted so the
    // attorney knows.
    const record = this.#matters.get(matterId);
    const withheldParties = record?.parties.filter((p) => p.highSensitivity).length ?? 0;
    const withheldNotes = record?.restrictedNotes ? 1 : 0;
    const matter = record ? withoutRestrictedMaterial(record) : undefined;
    const researchReferences = this.#research.listByMatter(matterId);
    // The hours are the bill's basis; the description of time in the tier
    // is the cooperation work itself ("proffer prep with CI-14").
    const billingHours: ClientFileExport["billingHours"] = this.#billing
      .listByMatter(matterId)
      .map((e) => (e.highSensitivity ? { ...e, description: null, withheld: WITHHELD_HIGH_SENSITIVITY } : { ...e }));
    const trustEntries = this.#trust.listForMatter(matterId);

    const counts: Record<string, number> = {
      workProducts: workProducts.length,
      documents: documents.length,
      researchReferences: researchReferences.length,
      billingHours: billingHours.length,
      trustEntries: trustEntries.length,
    };
    const withheldFor = (reason: string) =>
      documents.filter((d) => d.withheld === reason).length + workProducts.filter((wp) => wp.withheld === reason).length;
    const protectiveOrder = withheldFor(WITHHELD_PROTECTIVE_ORDER);
    const highSensitivity = withheldFor(WITHHELD_HIGH_SENSITIVITY);
    if (protectiveOrder > 0) counts.withheldForProtectiveOrder = protectiveOrder;
    if (highSensitivity > 0) counts.withheldForHighSensitivity = highSensitivity;
    if (withheldParties > 0) counts.partiesWithheldForHighSensitivity = withheldParties;
    if (withheldNotes > 0) counts.restrictedNotesWithheld = withheldNotes;
    const withheldTime = billingHours.filter((e) => e.withheld).length;
    if (withheldTime > 0) counts.timeEntriesWithheldForHighSensitivity = withheldTime;

    this.#auditLog.append({
      actor,
      matterId,
      action: "client_file_exported",
      detail: Object.entries(counts)
        .map(([k, v]) => `${k}=${v}`)
        .join(" "),
    });

    return {
      matterId,
      exportedAt: new Date().toISOString(),
      exportedBy: actor.id,
      notice: EXPORT_NOTICE,
      matter,
      workProducts,
      documents,
      researchReferences,
      billingHours,
      trustLedger: { entries: trustEntries, balanceCents: this.#trust.balanceForMatter(matterId) },
      counts,
    };
  }
}
