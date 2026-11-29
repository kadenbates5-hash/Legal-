import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AuditLog } from "../core/audit.js";
import type { CallFollowUp, CallFollowUpStore } from "../core/call-follow-ups.js";

/**
 * Backs the Home panel's "Calls to return" card: calls on the real phone
 * line that ended needing a person (see `core/call-follow-ups.ts`).
 *
 * Receptionists and attorneys only. Returning calls is the front desk's
 * job, and an attorney has to be able to see an urgent one; a paralegal's
 * access is scoped to one matter, and these are callers who aren't
 * matters yet, so a firm-wide list of them is outside it. What's on a
 * record is what intake collects — a number, why the call ended, the
 * intake answers, a message — which is the receptionist's scope already.
 *
 * Reading the list isn't audited (it's polled, and would drown the log).
 * Marking a call done is, with who and the note, because "did anyone call
 * back the person whose son was in custody?" is the question this exists
 * to answer.
 */
function requireCallStaff(actor: Actor): void {
  if (actor.role !== "attorney" && actor.role !== "receptionist") {
    throw new AccessDeniedError(`calls to return are for receptionists and attorneys (got role '${actor.role}')`);
  }
}

export class CallFollowUpService {
  #store: CallFollowUpStore;
  #auditLog: AuditLog;

  constructor(params: { store: CallFollowUpStore; auditLog: AuditLog }) {
    this.#store = params.store;
    this.#auditLog = params.auditLog;
  }

  list(actor: Actor, status: unknown): CallFollowUp[] {
    requireCallStaff(actor);
    const which = status === "done" || status === "all" ? status : "open";
    return this.#store.list(which);
  }

  resolve(actor: Actor, id: string, note: unknown): CallFollowUp {
    requireCallStaff(actor);
    const resolved = this.#store.resolve(id, actor.id, note);
    this.#auditLog.append({
      actor,
      matterId: `call_${resolved.callId}`,
      action: "call_follow_up_resolved",
      detail: `${resolved.id}: ${resolved.reason}${resolved.urgent ? " (urgent)" : ""}${resolved.note ? ` — ${resolved.note}` : ""}`,
    });
    return resolved;
  }
}
