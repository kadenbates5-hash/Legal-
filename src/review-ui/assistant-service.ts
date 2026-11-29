import { randomBytes } from "node:crypto";
import { AccessDeniedError, type Actor } from "../core/types.js";
import type { AuditLog } from "../core/audit.js";
import type { ClaudeClient } from "../integrations/anthropic.js";
import { AssistantSession, firmClockContext } from "../assistant/assistant-session.js";
import { createAssistantTools, type AssistantToolDependencies } from "../assistant/tools.js";

/**
 * Backs Docket's "Assistant" panel — an internal AI assistant for
 * attorneys/paralegals, distinct from the client-facing receptionist
 * agent. Not receptionist-accessible: the receptionist's job is the
 * separate, hard-coded receptionist chat agent that handles callers.
 *
 * Sessions are in-memory and ephemeral, keyed by a random session id and
 * bound to the actor that created them (checked on every message) so one
 * authenticated user can't guess another's session id and read or
 * continue their conversation — a real risk here specifically because a
 * conversation can touch multiple matters' content over its lifetime,
 * unlike a single-purpose demo session.
 */
function requireAssistantRole(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`the assistant is paralegal/attorney-only (got role '${actor.role}')`);
  }
}

interface StoredSession {
  actorId: string;
  session: AssistantSession;
  lastUsedAt: number;
}

/**
 * One message's length. A signed-in request can be ~34 MB (sized for a
 * document upload), and every message is resent to the provider with
 * each later turn, so a pasted brief would make every turn after it slow,
 * costly, and eventually too big to send. Anything longer belongs in a
 * document.
 */
export const MAX_ASSISTANT_MESSAGE_LENGTH = 20_000;

/**
 * Conversations are scratch space held in memory, and nothing ended them
 * but "end" — which a closed tab never sends — so every reload kept one
 * alive, its whole history included, until the server restarted. An idle
 * one is dropped after this long, and starting a new one drops the
 * person's oldest beyond the cap.
 */
export const ASSISTANT_IDLE_MS = 2 * 60 * 60 * 1000;
export const MAX_ASSISTANT_SESSIONS_PER_PERSON = 5;

export class AssistantService {
  #sessions = new Map<string, StoredSession>();
  #client: ClaudeClient;
  #auditLog: AuditLog;
  #toolDeps: AssistantToolDependencies;
  #timeZone: string;
  #now: () => Date;

  constructor(params: {
    client: ClaudeClient;
    auditLog: AuditLog;
    toolDeps: AssistantToolDependencies;
    /** The firm's IANA zone, so "tomorrow at 10" means the firm's tomorrow and 10am. */
    timeZone?: string;
    now?: () => Date;
  }) {
    this.#client = params.client;
    this.#auditLog = params.auditLog;
    this.#toolDeps = params.toolDeps;
    this.#timeZone = params.timeZone ?? "UTC";
    this.#now = params.now ?? (() => new Date());
  }

  start(actor: Actor): { sessionId: string } {
    requireAssistantRole(actor);
    this.#prune(actor.id);
    const sessionId = randomBytes(16).toString("hex");
    const session = new AssistantSession({
      client: this.#client,
      tools: createAssistantTools(this.#toolDeps),
      actor,
      auditLog: this.#auditLog,
      context: () => firmClockContext(this.#timeZone, this.#now()),
    });
    this.#sessions.set(sessionId, { actorId: actor.id, session, lastUsedAt: this.#now().getTime() });
    return { sessionId };
  }

  /** How many conversations are held for `actorId` (or everyone). For tests and diagnostics. */
  sessionCount(actorId?: string): number {
    return [...this.#sessions.values()].filter((s) => actorId === undefined || s.actorId === actorId).length;
  }

  /**
   * Drops idle conversations, then `actorId`'s oldest beyond the cap, to
   * leave room for the one about to start. One being answered right now is
   * never dropped mid-turn.
   */
  #prune(actorId: string): void {
    const now = this.#now().getTime();
    for (const [id, stored] of this.#sessions) {
      if (!stored.session.busy && now - stored.lastUsedAt > ASSISTANT_IDLE_MS) this.#sessions.delete(id);
    }
    const mine = [...this.#sessions.entries()]
      .filter(([, stored]) => stored.actorId === actorId && !stored.session.busy)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt);
    while (mine.length >= MAX_ASSISTANT_SESSIONS_PER_PERSON) {
      const [id] = mine.shift()!;
      this.#sessions.delete(id);
    }
  }

  async sendMessage(actor: Actor, sessionId: string, text: string): Promise<{ reply: string }> {
    requireAssistantRole(actor);
    const stored = this.#sessions.get(sessionId);
    const now = this.#now().getTime();
    if (!stored || stored.actorId !== actor.id || (!stored.session.busy && now - stored.lastUsedAt > ASSISTANT_IDLE_MS)) {
      if (stored && stored.actorId === actor.id) this.#sessions.delete(sessionId);
      throw new Error(`no assistant session '${sessionId}' — it may have ended after a while unused; start a new conversation`);
    }
    const trimmed = text.trim();
    if (!trimmed) throw new Error("type a message for the assistant first");
    if (trimmed.length > MAX_ASSISTANT_MESSAGE_LENGTH) {
      throw new Error(
        `a message to the assistant can be at most ${MAX_ASSISTANT_MESSAGE_LENGTH.toLocaleString("en-US")} characters (this one is ${trimmed.length.toLocaleString("en-US")}); upload anything longer as a document`,
      );
    }
    stored.lastUsedAt = now;
    try {
      const reply = await stored.session.sendMessage(trimmed);
      return { reply };
    } finally {
      stored.lastUsedAt = this.#now().getTime();
    }
  }

  end(actor: Actor, sessionId: string): void {
    requireAssistantRole(actor);
    const stored = this.#sessions.get(sessionId);
    if (stored && stored.actorId === actor.id) {
      this.#sessions.delete(sessionId);
    }
  }
}
