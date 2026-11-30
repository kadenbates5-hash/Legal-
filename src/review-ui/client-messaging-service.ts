import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import { ClientMessageError, ClientMessageStore, type ClientMessage } from "../core/client-messages.js";

/**
 * Backs the message thread between a firm and a client on one matter —
 * a card in the client's "My Matters" panel and a card in staff's Cases
 * panel, reading and writing the same thread.
 *
 * The one surface in this system two different actor kinds both read
 * *and write*, so it's gated through two different `AccessControl`
 * categories depending on who's asking, rather than one shared check:
 * a client goes through `client_portal` (exactly the matters it's been
 * granted); staff goes through `case_file` (an attorney unconditionally,
 * a paralegal only its one assigned matter) — the same gate the
 * Drafting/Cases panels already use, so a paralegal can't reach a
 * client conversation on a matter it isn't assigned to. Receptionist and
 * every other role are denied outright before either check runs, the
 * same explicit-allow-list pattern `DocumentsService`/`DraftingService`
 * use rather than trusting `AccessControl`'s default-deny alone.
 *
 * There is deliberately no delete/edit here, same as the audit log and
 * the internal staff `MessagingStore` — a client-facing conversation
 * about a matter is exactly the kind of record a firm needs to be able
 * to produce intact later.
 */
export class ClientMessagingService {
  #store: ClientMessageStore;
  #accessControl: AccessControl;
  #auditLog: AuditLog;

  constructor(params: { store: ClientMessageStore; accessControl: AccessControl; auditLog: AuditLog }) {
    this.#store = params.store;
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
  }

  /**
   * The thread. The client gets every message, without the tier's mark,
   * which is the firm's own business. Staff outside the high-sensitivity
   * tier get the thread less the marked messages, left out rather than
   * shown as withheld, the same as every other item in the tier.
   */
  list(actor: Actor, matterId: string): ClientMessage[] {
    this.#authorize(actor, matterId);
    const messages = this.#store.listForMatter(matterId);
    if (actor.role === "client") return messages.map(withoutMark);
    const seesTier = this.#accessControl.permits(actor, matterId, "high_sensitivity");
    return messages.filter((m) => seesTier || !m.highSensitivity);
  }

  /**
   * `highSensitivity` puts a message staff send into the tier from the
   * start. Only staff can: the tier decides who at the firm reads
   * something, and that isn't the client's to set. A client's message
   * goes in unmarked and staff mark it.
   */
  post(actor: Actor, matterId: string, body: string, options: { highSensitivity?: boolean } = {}): ClientMessage {
    this.#authorize(actor, matterId);
    // #authorize has already narrowed actor.role to one of these three —
    // it throws AccessDeniedError for anything else before this line.
    const authorRole = actor.role as ClientMessage["authorRole"];
    const highSensitivity = authorRole !== "client" && options.highSensitivity === true;
    const message = this.#store.post({ matterId, authorId: actor.id, authorRole, body, highSensitivity });
    // A client-facing exchange about a matter is exactly the sort of
    // thing an attorney reviewing an incident (or a bar complaint) needs
    // a record of — logged like every other matter-scoped write in this
    // project, though the body itself isn't duplicated into the detail
    // the way a diff would be: the message store is already the record.
    this.#auditLog.append({ actor, matterId, action: "client_message_posted", detail: `message=${message.id}` });
    if (highSensitivity) this.#auditMarked(actor, message);
    return authorRole === "client" ? withoutMark(message) : message;
  }

  /**
   * Puts a message in the tier, staff only. Anyone on staff who can reach
   * the matter may, even if it takes the message out of their own reach,
   * since marking only narrows who reads it. Audited, and not undone.
   */
  markHighSensitivity(actor: Actor, matterId: string, messageId: string): ClientMessage {
    if (actor.role !== "attorney" && actor.role !== "paralegal") {
      throw new AccessDeniedError("marking a client message high sensitivity is for staff");
    }
    this.#authorize(actor, matterId);
    const message = this.#store.get(messageId);
    if (!message || message.matterId !== matterId) throw new ClientMessageError(`no client message '${messageId}' on matter '${matterId}'`);
    // By id, a message already in the tier is reached only through
    // authorize(), so asking about one from outside it is on the record.
    if (message.highSensitivity) {
      this.#accessControl.authorize({ actor, matterId, category: "high_sensitivity" });
      return message;
    }
    const marked = this.#store.markHighSensitivity(messageId);
    this.#auditMarked(actor, marked);
    return marked;
  }

  #auditMarked(actor: Actor, message: ClientMessage): void {
    this.#auditLog.append({
      actor,
      matterId: message.matterId,
      action: "client_message_marked_high_sensitivity",
      detail: `message=${message.id} from=${message.authorRole}`,
    });
  }

  #authorize(actor: Actor, matterId: string): void {
    if (actor.role === "client") {
      this.#accessControl.authorize({ actor, matterId, category: "client_portal" });
      return;
    }
    if (actor.role === "attorney" || actor.role === "paralegal") {
      this.#accessControl.authorize({ actor, matterId, category: "case_file" });
      return;
    }
    throw new AccessDeniedError(`client messaging is client/paralegal/attorney-only (got role '${actor.role}')`);
  }
}

/** A client's copy of a message: the tier's mark is the firm's own bookkeeping. */
function withoutMark(message: ClientMessage): ClientMessage {
  const { highSensitivity: _mark, ...rest } = message;
  return rest;
}
