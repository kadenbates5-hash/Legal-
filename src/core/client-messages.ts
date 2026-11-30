import { checkedMessageBody } from "./messaging.js";
/**
 * A message thread between a firm and a client, one per matter.
 *
 * Deliberately not part of `core/messaging.ts` — that store is staff-only
 * (a client is denied it by name, see `messaging-service.ts`) and models
 * direct/group/announcement conversations that make no sense for a
 * client relationship. This is simpler on purpose: exactly one thread
 * per matter, open to whichever client accounts are granted that matter
 * (see `AccessControl`'s `client_portal` category) and whichever staff
 * can reach the matter's `case_file` — access is enforced one layer up
 * in `review-ui/client-messaging-service.ts`, the same split as every
 * other store in this project.
 *
 * A co-client (two client accounts both granted the same matter) shares
 * one thread rather than getting a private line to the firm each — the
 * same reasoning `core/matters.ts` uses for parties: this is a
 * conversation about the matter, not about the individual account.
 */
export interface ClientMessage {
  id: string;
  matterId: string;
  /** The actorId of whoever posted — a client's or a staff member's. */
  authorId: string;
  /** Recorded so the thread can show "you"/"the firm" without a lookup, and so a role change later doesn't rewrite history. */
  authorRole: "attorney" | "paralegal" | "client";
  body: string;
  sentAt: string;
  /**
   * In the high-sensitivity tier (core/high-sensitivity.ts): a client
   * often writes about the very thing the tier protects ("I met the agent
   * again about the deal"). Staff outside the tier don't see the message;
   * the client's own thread is unchanged, since they wrote or were sent
   * it. Set by staff only, when sending or afterwards, and never taken
   * off.
   */
  highSensitivity?: true;
}

/** A refused change to a client message: one that isn't on that matter. */
export class ClientMessageError extends Error {
  readonly kind = "not_found" as const;
  constructor(message: string) {
    super(message);
    this.name = "ClientMessageError";
  }
}

export class ClientMessageStore {
  #byId = new Map<string, ClientMessage>();
  #nextId = 1;

  post(params: {
    matterId: string;
    authorId: string;
    authorRole: ClientMessage["authorRole"];
    body: string;
    highSensitivity?: boolean;
  }): ClientMessage {
    const body = checkedMessageBody(params.body);
    const message: ClientMessage = {
      id: `cmsg_${this.#nextId++}`,
      matterId: params.matterId,
      authorId: params.authorId,
      authorRole: params.authorRole,
      body,
      sentAt: new Date().toISOString(),
      ...(params.highSensitivity === true ? { highSensitivity: true as const } : {}),
    };
    this.#byId.set(message.id, message);
    return { ...message };
  }

  get(id: string): ClientMessage | undefined {
    const message = this.#byId.get(id);
    return message ? { ...message } : undefined;
  }

  /** Puts a message in the high-sensitivity tier. Marking twice is harmless; there's no unmarking. */
  markHighSensitivity(id: string): ClientMessage {
    const message = this.#byId.get(id);
    if (!message) throw new ClientMessageError(`no client message '${id}'`);
    message.highSensitivity = true;
    return { ...message };
  }

  /** Oldest first — a thread reads top-to-bottom like any chat. */
  listForMatter(matterId: string): ClientMessage[] {
    return [...this.#byId.values()]
      .filter((m) => m.matterId === matterId)
      .sort((a, b) => a.sentAt.localeCompare(b.sentAt) || a.id.localeCompare(b.id))
      .map((m) => ({ ...m }));
  }

  toSnapshot(): ClientMessage[] {
    return [...this.#byId.values()].map((m) => ({ ...m }));
  }

  static fromSnapshot(snapshot: readonly ClientMessage[]): ClientMessageStore {
    const store = new ClientMessageStore();
    let maxId = 0;
    for (const message of snapshot) {
      store.#byId.set(message.id, { ...message });
      const num = Number(message.id.replace(/^cmsg_/, ""));
      if (Number.isFinite(num) && num > maxId) maxId = num;
    }
    store.#nextId = maxId + 1;
    return store;
  }
}
