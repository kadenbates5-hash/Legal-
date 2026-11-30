import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import { BillingHoursStore, type BillingHoursEntry } from "../core/billing-hours.js";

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

  constructor(params: { accessControl: AccessControl; store: BillingHoursStore; auditLog?: AuditLog }) {
    this.#accessControl = params.accessControl;
    this.#store = params.store;
    this.#auditLog = params.auditLog;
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
    this.#auditMarked(actor, marked);
    return marked;
  }

  deleteEntry(actor: Actor, matterId: string, id: string): void {
    requireBillingRole(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const entry = this.#requireOnMatter(matterId, id);
    // By id, a restricted entry goes through authorize(), so a refusal is on the record.
    if (entry.highSensitivity) this.#accessControl.authorize({ actor, matterId, category: "high_sensitivity" });
    this.#store.delete(id);
  }

  #requireOnMatter(matterId: string, id: string): BillingHoursEntry {
    const entry = this.#store.get(id);
    if (!entry || entry.matterId !== matterId) {
      throw new Error(`no billing entry '${id}' on matter '${matterId}'`);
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
