import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import { BillingHoursError, BillingHoursStore, type BillingHoursEntry } from "../core/billing-hours.js";
import type { InvoiceStore } from "../core/invoicing.js";

function requireBillingRole(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`billing hours are paralegal/attorney-only (got role '${actor.role}')`);
  }
}

/**
 * The "Billing" panel's backend: lawyers and paralegals log billable
 * hours against a matter. Same shape as `DocumentsService` — every
 * method authorizes the matter via `AccessControl`'s existing
 * `"billing_internal"` category before touching the store, since an
 * entry is exposed over HTTP by matter id/entry id that any
 * authenticated caller could otherwise name arbitrarily. Deliberately
 * distinct from `core/utilization.ts` (internal AI-utilization
 * telemetry) — this is the human timekeeping record.
 */
export class BillingHoursService {
  #accessControl: AccessControl;
  #store: BillingHoursStore;
  #auditLog: AuditLog | undefined;
  #invoices: Pick<InvoiceStore, "billedEntryIds" | "markLinesFromEntry" | "listByMatter"> | undefined;

  /**
   * `invoices` is the bills this time goes onto. With it, marking an
   * entry marks the invoice lines made from it, so a bill stays in the
   * tier after its entry is gone, and time a live bill rests on can't be
   * deleted.
   */
  constructor(params: {
    accessControl: AccessControl;
    store: BillingHoursStore;
    auditLog?: AuditLog;
    invoices?: Pick<InvoiceStore, "billedEntryIds" | "markLinesFromEntry" | "listByMatter">;
  }) {
    this.#accessControl = params.accessControl;
    this.#store = params.store;
    this.#auditLog = params.auditLog;
    this.#invoices = params.invoices;
  }

  /**
   * `highSensitivity` puts the entry in the tier from the start. Anyone
   * who can reach the matter may mark time, even out of their own reach,
   * since marking only narrows who reads it.
   */
  logHours(
    actor: Actor,
    matterId: string,
    params: { date: string; hours: number; description: string; highSensitivity?: boolean },
  ): BillingHoursEntry {
    requireBillingRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const entry = this.#store.log({
      matterId,
      actorId: actor.id,
      date: params.date,
      hours: params.hours,
      description: params.description,
      highSensitivity: params.highSensitivity === true,
    });
    if (entry.highSensitivity) this.#auditMarked(actor, entry);
    return entry;
  }

  /**
   * A matter's time, without the entries in the high-sensitivity tier
   * for anyone outside it. Left out, not marked as withheld: a row saying
   * "restricted" tells the reader there's cooperation work on the matter.
   */
  listMatterHours(actor: Actor, matterId: string): BillingHoursEntry[] {
    requireBillingRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const seesTier = this.#accessControl.permits(actor, matterId, "high_sensitivity");
    return this.#store.listByMatter(matterId).filter((e) => seesTier || !e.highSensitivity);
  }

  /**
   * Every entry the calling actor logged, across matters, less any in the
   * tier on a matter where they aren't — someone who marks their own time
   * out of their reach doesn't keep reading it here either.
   */
  listMyHours(actor: Actor): BillingHoursEntry[] {
    requireBillingRole(actor);
    return this.#store
      .listByActor(actor.id)
      .filter((e) => !e.highSensitivity || this.#accessControl.permits(actor, e.matterId, "high_sensitivity"));
  }

  /** Puts an entry in the tier. Audited; there's no taking it out. */
  markHighSensitivity(actor: Actor, matterId: string, id: string): BillingHoursEntry {
    requireBillingRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const entry = this.#requireOnMatter(matterId, id);
    if (entry.highSensitivity) return { ...entry };
    const marked = this.#store.markHighSensitivity(entry.id);
    // Any bill it's already on repeats the description, so its lines are
    // marked too: the bill then stays in the tier even once this entry
    // is deleted.
    this.#invoices?.markLinesFromEntry(entry.id);
    this.#auditMarked(actor, marked);
    return marked;
  }

  /**
   * Time a draft or issued bill rests on can't be deleted: the bill would
   * charge for hours the timekeeping record no longer shows. Take the
   * line off the draft, or void the invoice, first. Time on a void
   * invoice is free again, as it is for re-billing.
   */
  deleteEntry(actor: Actor, matterId: string, id: string): void {
    requireBillingRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const entry = this.#requireOnMatter(matterId, id);
    // By id, a restricted entry goes through authorize(), so a refusal is on the record.
    if (entry.highSensitivity) this.#accessControl.authorize({ actor, matterId, category: "high_sensitivity" });
    if (this.#invoices?.billedEntryIds(matterId).has(entry.id)) {
      const on = this.#invoices
        .listByMatter(matterId)
        .find((i) => i.status !== "void" && i.lineItems.some((l) => l.sourceEntryId === entry.id));
      throw new BillingHoursError(
        `this time is billed on invoice ${on?.number ?? "(unknown)"} — remove the line from the draft, or void the invoice, before deleting it`,
        "conflict",
      );
    }
    // A void invoice can still carry a line made from this entry. If the
    // entry is in the tier, the line keeps the mark the entry took with it.
    if (entry.highSensitivity) this.#invoices?.markLinesFromEntry(entry.id);
    this.#store.delete(id);
  }

  #requireOnMatter(matterId: string, id: string): BillingHoursEntry {
    const entry = this.#store.get(id);
    if (!entry || entry.matterId !== matterId) {
      throw new BillingHoursError(`no billing entry '${id}' on matter '${matterId}'`, "not_found");
    }
    return entry;
  }

  #auditMarked(actor: Actor, entry: BillingHoursEntry): void {
    this.#auditLog?.append({
      actor,
      matterId: entry.matterId,
      action: "billing_hours_marked_high_sensitivity",
      detail: `entry=${entry.id} date=${entry.date} hours=${entry.hours}`,
    });
  }
}
