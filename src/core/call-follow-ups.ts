import { randomBytes } from "node:crypto";

/**
 * Calls on the real phone line that a person has to return.
 *
 * The receptionist ends a call in one of a few ways (see
 * `ConversationEnding` in `receptionist/chat-agent.ts`), and most of them
 * promise a person: "I'm connecting you with someone", "someone from our
 * team will follow up". On the phone line nothing kept that promise. The
 * line hung up, and the only trace was an escalation entry in the audit
 * log with no phone number on it. A caller whose relative was in custody
 * was told to stay on the line and then disconnected, and nobody at the
 * firm could have called them back.
 *
 * Now every call that ends needing a person, and isn't put straight
 * through to one, leaves a record here: the number it came from, why it
 * ended the way it did (the triggers, not the caller's account of events),
 * the intake answers a finished call gave, and a message if one was left.
 * Staff work through the list on the Home panel and mark each one done.
 *
 * Practice-area-agnostic, like the rest of core. Nothing here decides
 * anything: the receptionist's routing already did, and this only writes
 * down what it decided so it reaches a human.
 */
export type CallFollowUpReason = "emergency" | "crisis" | "handoff" | "message" | "complete" | "unheard" | "interrupted";

/**
 * One attempt to page someone about an urgent call (see
 * `integrations/urgent-call-alerts.ts`): who, how, when, and whether the
 * carrier took it. A failed page is kept, not dropped, so the Home card
 * can say nobody was reached.
 */
export interface CallFollowUpAlert {
  readonly at: string;
  readonly channel: "email" | "sms";
  readonly to: string;
  readonly ok: boolean;
  /** Why it failed, for a failed page. */
  readonly detail?: string;
  /**
   * Which page this was: the first, a retry of one that failed, or an
   * escalation because nobody marked the call done in time. Absent on
   * pages sent before retries existed, which were all first pages.
   */
  readonly round?: "first" | "retry" | "escalation";
}

export interface CallFollowUp {
  readonly id: string;
  /** The carrier's id for the call (Twilio's CallSid). */
  readonly callId: string;
  readonly receivedAt: string;
  /** E.164, when the carrier gave one; a withheld number is left out, never guessed. */
  readonly callerNumber: string | undefined;
  readonly reason: CallFollowUpReason;
  /** An emergency or crisis call, listed first and marked urgent. */
  readonly urgent: boolean;
  /** What the receptionist's trace called the ending ("Emergency escalation", "Message taken"). */
  readonly summary: string;
  readonly triggers: readonly string[];
  readonly message: string | undefined;
  readonly answers: readonly { question: string; answer: string }[];
  /** Whether the line tried to put the caller through first, and what happened. */
  readonly transfer: "not_configured" | "not_answered" | "not_attempted";
  /** Pages sent about this call, if urgent-call alerts are set up. */
  readonly alerts: CallFollowUpAlert[];
  /** When failed pages were sent again, once (`integrations/urgent-call-alerts.ts`). */
  retriedAt?: string;
  /** When the call was escalated because nobody had marked it done, once. */
  escalatedAt?: string;
  status: "open" | "done";
  resolvedAt: string | undefined;
  resolvedBy: string | undefined;
  note: string | undefined;
}

export type CallFollowUpInput = Omit<CallFollowUp, "id" | "receivedAt" | "status" | "resolvedAt" | "resolvedBy" | "note" | "urgent" | "alerts">;

export const MAX_FOLLOW_UP_NOTE_LENGTH = 1000;

export class CallFollowUpError extends Error {
  constructor(
    message: string,
    readonly kind: "invalid" | "not_found" | "conflict",
  ) {
    super(message);
    this.name = "CallFollowUpError";
  }
}

const E164 = /^\+[1-9]\d{6,14}$/;
/** What Twilio sends as `From` for an anonymous, restricted, blocked, unavailable or unknown caller. */
const TWILIO_WITHHELD = new Set(["+266696687", "+7378742833", "+2562533", "+8656696", "+86282452253"]);

/** The caller's number as the carrier gave it, if it's a real one. Twilio sends "anonymous", "+266696687" (blocked) or a client id otherwise. */
export function callerNumberFrom(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  if (!E164.test(value)) return undefined;
  // Twilio's stand-ins for a withheld number.
  if (TWILIO_WITHHELD.has(value)) return undefined;
  return value;
}

export class CallFollowUpStore {
  #items = new Map<string, CallFollowUp>();
  #now: () => Date;

  constructor(params?: { now?: () => Date }) {
    this.#now = params?.now ?? (() => new Date());
  }

  record(input: CallFollowUpInput): CallFollowUp {
    const followUp: CallFollowUp = {
      ...input,
      id: `fu_${randomBytes(8).toString("hex")}`,
      receivedAt: this.#now().toISOString(),
      urgent: input.reason === "emergency" || input.reason === "crisis",
      triggers: [...input.triggers],
      answers: input.answers.map((a) => ({ ...a })),
      alerts: [],
      status: "open",
      resolvedAt: undefined,
      resolvedBy: undefined,
      note: undefined,
    };
    this.#items.set(followUp.id, followUp);
    return followUp;
  }

  get(id: string): CallFollowUp | undefined {
    return this.#items.get(id);
  }

  /** Open ones first, urgent before the rest, oldest first within each — the order someone returning calls works in. Done ones newest first. */
  list(status: "open" | "done" | "all" = "open"): CallFollowUp[] {
    const items = [...this.#items.values()].filter((f) => status === "all" || f.status === status);
    return items.sort((a, b) => {
      if (a.status !== b.status) return a.status === "open" ? -1 : 1;
      if (a.status === "open") {
        if (a.urgent !== b.urgent) return a.urgent ? -1 : 1;
        return a.receivedAt.localeCompare(b.receivedAt);
      }
      return (b.resolvedAt ?? "").localeCompare(a.resolvedAt ?? "");
    });
  }

  /** Records a page sent (or not) about a call. Pages keep arriving after a call is marked done, and are kept then too. */
  recordAlert(id: string, alert: Omit<CallFollowUpAlert, "at">): CallFollowUp {
    const item = this.#items.get(id);
    if (!item) throw new CallFollowUpError(`no call follow-up '${id}'`, "not_found");
    item.alerts.push({ ...alert, at: this.#now().toISOString() });
    return item;
  }

  /** Records that a call's failed pages were retried. Once only, so a sweep can't page the same people twice over. */
  markRetried(id: string): CallFollowUp {
    const item = this.#items.get(id);
    if (!item) throw new CallFollowUpError(`no call follow-up '${id}'`, "not_found");
    item.retriedAt ??= this.#now().toISOString();
    return item;
  }

  /** Records that a call was escalated. Once only. */
  markEscalated(id: string): CallFollowUp {
    const item = this.#items.get(id);
    if (!item) throw new CallFollowUpError(`no call follow-up '${id}'`, "not_found");
    item.escalatedAt ??= this.#now().toISOString();
    return item;
  }

  resolve(id: string, actorId: string, note: unknown): CallFollowUp {
    const item = this.#items.get(id);
    if (!item) throw new CallFollowUpError(`no call follow-up '${id}'`, "not_found");
    if (item.status === "done") throw new CallFollowUpError("this call has already been marked done", "conflict");
    if (note !== undefined && typeof note !== "string") throw new CallFollowUpError("a note must be text", "invalid");
    const trimmed = typeof note === "string" ? note.trim() : "";
    if (trimmed.length > MAX_FOLLOW_UP_NOTE_LENGTH) {
      throw new CallFollowUpError(`a note can be at most ${MAX_FOLLOW_UP_NOTE_LENGTH} characters`, "invalid");
    }
    item.status = "done";
    item.resolvedAt = this.#now().toISOString();
    item.resolvedBy = actorId;
    item.note = trimmed || undefined;
    return item;
  }

  toSnapshot(): CallFollowUp[] {
    return [...this.#items.values()].map((f) => ({
      ...f,
      triggers: [...f.triggers],
      answers: f.answers.map((a) => ({ ...a })),
      alerts: f.alerts.map((a) => ({ ...a })),
    }));
  }

  static fromSnapshot(snapshot: CallFollowUp[], params?: { now?: () => Date }): CallFollowUpStore {
    const store = new CallFollowUpStore(params);
    for (const item of snapshot) {
      store.#items.set(item.id, {
        ...item,
        triggers: [...item.triggers],
        answers: item.answers.map((a) => ({ ...a })),
        // Records written before paging existed had none.
        alerts: (item.alerts ?? []).map((a) => ({ ...a })),
      });
    }
    return store;
  }
}
