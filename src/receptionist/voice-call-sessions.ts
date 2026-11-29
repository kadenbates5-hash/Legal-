import { ReceptionistChatSession, type ConversationEnding } from "./chat-agent.js";
import { VoiceReceptionistSession, type SpeechToText, type TextToSpeech, type VoiceTurnResult } from "./voice-agent.js";
import { voiceCallbackScript, type VoiceCallbackReason } from "./scripts.js";
import { Router } from "../core/router.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import type { PracticeAreaModule } from "../config/practice-area.js";
import type { Actor } from "../core/types.js";
import type { FirmConfig } from "../config/firm-config.js";
import type { UtilizationTracker } from "../core/utilization.js";
import type { CallFollowUp, CallFollowUpReason, CallFollowUpStore } from "../core/call-follow-ups.js";

/**
 * Real-call analogue of `review-ui/intake-demo.ts`'s `IntakeDemoSessions`:
 * one `VoiceReceptionistSession` per live call, keyed by whatever call
 * identifier the telephony vendor uses (Twilio's `CallSid`, for the one
 * vendor wired in today — see `src/integrations/twilio-voice.ts`). This
 * class knows nothing about Twilio; it's the vendor-agnostic seam a
 * different carrier integration could reuse.
 *
 * The receptionist actor for a real inbound call isn't a logged-in human
 * — it's the voice line itself, fixed to role `"receptionist"` the same
 * way the rest of this system scopes that role.
 *
 * It also decides what the *line* does after each reply, because the
 * chat scripts assume someone is there to take a handoff and a phone line
 * may have no one:
 *
 * - An emergency, crisis or other handoff is put through to the firm's
 *   transfer number when one is configured (`next: "transfer"`). If none
 *   is, or nobody picks up (`transferResult`), the caller hears the honest
 *   version (`voiceCallbackScript`) and the call is written down as a
 *   `CallFollowUp` with their number, so the promise reaches a person.
 * - A finished intake or a left message ends the call and is written down
 *   too, with the answers or the message — otherwise "someone will follow
 *   up" was true of nothing.
 * - A voice server that can't synthesize never loses a reply: the line
 *   gets the text with no audio and the carrier speaks it. One that can't
 *   transcribe (or a recording that won't download) ends the call as
 *   `unheard`, written down, rather than "something went wrong".
 */
const VOICE_LINE_ACTOR: Actor = { id: "voice-line", role: "receptionist" };

/** A call with no turn for this long has ended without telling us (the caller hung up mid-call). */
export const VOICE_CALL_IDLE_MS = 30 * 60 * 1000;
/** How long an ended call is kept, so a retried webhook for its last turn gets the same answer. */
const ENDED_CALL_RETENTION_MS = 5 * 60 * 1000;

export interface VoiceLineReply {
  /** What the caller hears. */
  text: string;
  /** `text` synthesized, or undefined when synthesis failed — the carrier should speak `text` itself. */
  audio: unknown;
  /** Keep listening, hang up, or put the caller through to the firm's transfer number. */
  next: "listen" | "hangup" | "transfer";
}

export interface VoiceLineTurn extends VoiceLineReply {
  /** The receptionist's own turn, when one happened (absent for an unheard turn). */
  turn?: VoiceTurnResult;
  /** The follow-up written for this call, when it ended needing a person. */
  followUp?: CallFollowUp;
}

interface LiveCall {
  session: VoiceReceptionistSession;
  callerNumber: string | undefined;
  lastActivity: number;
  /** The last recording handled and its result, so a retried webhook doesn't answer twice. */
  lastTurnKey: string | undefined;
  lastTurn: Promise<VoiceLineTurn> | undefined;
  /** Set while the caller is being put through: what to write down if nobody answers. */
  pendingTransfer: { reason: "emergency" | "crisis" | "handoff"; summary: string; triggers: string[] } | undefined;
  /** Set once the conversation has ended; kept briefly for retries, then dropped. */
  endedAt: number | undefined;
  /** Every turn's triggers so far, for a call that's interrupted mid-way. */
  triggers: Set<string>;
}

export class VoiceCallSessions {
  #calls = new Map<string, LiveCall>();
  #router: Router;
  #module: PracticeAreaModule;
  #stt: SpeechToText;
  #tts: TextToSpeech;
  #auditLog: AuditLog;
  #utilization: UtilizationTracker | undefined;
  #firmConfig: FirmConfig | undefined;
  #timeZone: string | undefined;
  #followUps: CallFollowUpStore | undefined;
  #canTransfer: boolean;
  #onFollowUp: ((followUp: CallFollowUp) => void) | undefined;
  #now: () => number;

  constructor(params: {
    accessControl: AccessControl;
    auditLog: AuditLog;
    module: PracticeAreaModule;
    stt: SpeechToText;
    tts: TextToSpeech;
    utilization?: UtilizationTracker;
    firmConfig?: FirmConfig;
    /** The firm's zone, for counting a court date the caller names from the firm's day. */
    timeZone?: string;
    /** Where calls that need a person are written down. Without one, nothing is recorded (a test, or a line built before this existed). */
    followUps?: CallFollowUpStore;
    /** Whether the line has a firm number to put a handoff through to (`TWILIO_TRANSFER_NUMBER`). */
    canTransfer?: boolean;
    /**
     * Told about each call once it's written down — how an urgent one
     * pages someone (`integrations/urgent-call-alerts.ts`). Called after
     * the record and its audit entry exist; whatever it does mustn't hold
     * up the caller, and nothing it throws reaches them.
     */
    onFollowUp?: (followUp: CallFollowUp) => void;
    now?: () => Date;
  }) {
    this.#router = new Router(params.accessControl, params.auditLog);
    this.#module = params.module;
    this.#stt = params.stt;
    this.#tts = params.tts;
    this.#auditLog = params.auditLog;
    this.#utilization = params.utilization;
    this.#firmConfig = params.firmConfig;
    this.#timeZone = params.timeZone;
    this.#followUps = params.followUps;
    this.#canTransfer = params.canTransfer ?? false;
    this.#onFollowUp = params.onFollowUp;
    const now = params.now;
    this.#now = now ? () => now().getTime() : () => Date.now();
  }

  /** Answers a new call: the greeting, then listen. */
  async start(callId: string, caller?: { number?: string | undefined }): Promise<VoiceLineReply> {
    this.#prune();
    const existing = this.#calls.get(callId);
    // A second "incoming" for a call already under way (a carrier retry)
    // greets again rather than wiping what the caller has already said.
    if (existing && existing.endedAt === undefined) {
      existing.lastActivity = this.#now();
      return this.#reply(existing.session.greetingText(), "listen");
    }
    const chatSession = new ReceptionistChatSession({
      matterId: `call_${callId}`,
      module: this.#module,
      router: this.#router,
      actor: VOICE_LINE_ACTOR,
      ...(this.#utilization ? { utilization: this.#utilization } : {}),
      ...(this.#firmConfig ? { firmConfig: this.#firmConfig } : {}),
      ...(this.#timeZone ? { timeZone: this.#timeZone } : {}),
    });
    const session = new VoiceReceptionistSession({ chatSession, stt: this.#stt, tts: this.#tts });
    this.#calls.set(callId, {
      session,
      callerNumber: caller?.number,
      lastActivity: this.#now(),
      lastTurnKey: undefined,
      lastTurn: undefined,
      pendingTransfer: undefined,
      endedAt: undefined,
      triggers: new Set(),
    });
    return this.#reply(session.greetingText(), "listen");
  }

  /**
   * One caller utterance in, one reply out. `audio` may be a loader, so a
   * retried webhook for a recording already handled (same `turnKey`, e.g.
   * Twilio's RecordingSid) gets the first answer back without downloading
   * or advancing anything.
   */
  async handleTurn(callId: string, audio: unknown, opts?: { turnKey?: string }): Promise<VoiceLineTurn> {
    const call = this.#calls.get(callId);
    if (!call) throw new Error(`no voice call session '${callId}'`);
    if (opts?.turnKey && call.lastTurnKey === opts.turnKey && call.lastTurn) return call.lastTurn;
    if (call.endedAt !== undefined) throw new Error(`no voice call session '${callId}' — the call has ended`);
    call.lastActivity = this.#now();
    const result = this.#runTurn(callId, call, audio);
    if (opts?.turnKey) {
      call.lastTurnKey = opts.turnKey;
      call.lastTurn = result;
    }
    return result;
  }

  /** After a transfer: nothing more to do if someone answered; otherwise the honest line, written down. */
  async transferResult(callId: string, connected: boolean): Promise<VoiceLineTurn> {
    const call = this.#calls.get(callId);
    const pending = call?.pendingTransfer;
    if (!call || !pending) throw new Error(`no transfer pending for call '${callId}'`);
    call.pendingTransfer = undefined;
    if (connected) return { text: "", audio: undefined, next: "hangup" };
    const followUp = this.#record(callId, call, { reason: pending.reason, summary: pending.summary, triggers: pending.triggers, transfer: "not_answered" });
    const text = voiceCallbackScript(pending.reason, { hasNumber: call.callerNumber !== undefined, transferMissed: true });
    return { ...(await this.#reply(text, "hangup")), ...(followUp ? { followUp } : {}) };
  }

  /**
   * The call broke partway (the line lost track of it, a download or the
   * receptionist threw): end it, write down what's known, and say so
   * plainly. Returns text only — whatever broke may be the voice server.
   */
  interrupted(callId: string, caller?: { number?: string | undefined; reason?: "unheard" | "interrupted" }): VoiceLineTurn {
    const call = this.#calls.get(callId);
    // Already ended and written down: a stray webhook after the goodbye
    // mustn't write the call down twice.
    if (call?.endedAt !== undefined) return { text: "Thank you for calling. Goodbye.", audio: undefined, next: "hangup" };
    const reason = caller?.reason ?? "interrupted";
    const callerNumber = call?.callerNumber ?? caller?.number;
    const followUp = this.#record(callId, call, {
      reason,
      summary: reason === "unheard" ? "Couldn't hear the caller — the call ended" : "The call was interrupted on our side",
      triggers: call ? [...call.triggers] : [],
      transfer: "not_attempted",
      callerNumber,
    });
    if (call) call.endedAt = this.#now();
    return { text: voiceCallbackScript(reason, { hasNumber: callerNumber !== undefined }), audio: undefined, next: "hangup", ...(followUp ? { followUp } : {}) };
  }

  /** Drops a call without writing anything down. */
  end(callId: string): void {
    this.#calls.delete(callId);
  }

  /** Live calls, for tests and diagnostics. */
  get size(): number {
    return this.#calls.size;
  }

  async #runTurn(callId: string, call: LiveCall, audio: unknown): Promise<VoiceLineTurn> {
    let turn: VoiceTurnResult;
    try {
      const bytes = typeof audio === "function" ? await (audio as () => Promise<unknown>)() : audio;
      turn = await call.session.handleAudioTurn(bytes);
    } catch {
      // Nothing was heard (the recording didn't download, or the voice
      // server can't transcribe), so the receptionist's state hasn't moved.
      return this.interrupted(callId, { reason: "unheard" });
    }
    for (const t of this.#lastTriggers(call)) call.triggers.add(t);
    if (!turn.done) return { text: turn.replyText, audio: turn.audioReply, next: "listen", turn };

    call.endedAt = this.#now();
    const ending: ConversationEnding = turn.ending ?? "complete";
    const summary = this.#summary(call);
    const triggers = [...call.triggers];
    if (ending === "emergency" || ending === "crisis" || ending === "handoff") {
      if (this.#canTransfer) {
        call.pendingTransfer = { reason: ending, summary, triggers };
        return { text: turn.replyText, audio: turn.audioReply, next: "transfer", turn };
      }
      const followUp = this.#record(callId, call, { reason: ending, summary, triggers, transfer: "not_configured" });
      const text = voiceCallbackScript(ending as VoiceCallbackReason, { hasNumber: call.callerNumber !== undefined });
      return { ...(await this.#reply(text, "hangup")), turn, ...(followUp ? { followUp } : {}) };
    }
    // A finished intake or a left message: the reply is already true, once
    // it's written down.
    const followUp = this.#record(callId, call, {
      reason: ending,
      summary,
      triggers,
      transfer: "not_attempted",
      ...(turn.message !== undefined ? { message: turn.message } : {}),
    });
    return { text: turn.replyText, audio: turn.audioReply, next: "hangup", turn, ...(followUp ? { followUp } : {}) };
  }

  #lastTriggers(call: LiveCall): string[] {
    return call.session.lastTrace?.triggers ?? [];
  }

  #summary(call: LiveCall): string {
    return call.session.lastTrace?.label ?? "Call ended";
  }

  #record(
    callId: string,
    call: LiveCall | undefined,
    input: {
      reason: CallFollowUpReason;
      summary: string;
      triggers: string[];
      transfer: CallFollowUp["transfer"];
      message?: string;
      callerNumber?: string | undefined;
    },
  ): CallFollowUp | undefined {
    if (!this.#followUps) return undefined;
    const answers = call
      ? [...call.session.answers].map(([id, answer]) => ({
          question: this.#module.intakeQuestions.find((q) => q.id === id)?.prompt ?? id,
          answer,
        }))
      : [];
    const followUp = this.#followUps.record({
      callId,
      callerNumber: input.callerNumber ?? call?.callerNumber,
      reason: input.reason,
      summary: input.summary,
      triggers: input.triggers,
      message: input.message,
      answers,
      transfer: input.transfer,
    });
    this.#auditLog.append({
      actor: VOICE_LINE_ACTOR,
      matterId: `call_${callId}`,
      action: "call_follow_up_recorded",
      detail: `${followUp.id}: ${input.reason}${followUp.urgent ? " (urgent)" : ""}${input.triggers.length ? ` — ${input.triggers.join(", ")}` : ""}; caller number ${followUp.callerNumber ? "on file" : "withheld"}; transfer ${input.transfer.replace(/_/g, " ")}`,
    });
    try {
      this.#onFollowUp?.(followUp);
    } catch {
      // A page that can't even start must not cost the caller their answer.
    }
    return followUp;
  }

  async #reply(text: string, next: VoiceLineReply["next"]): Promise<VoiceLineReply> {
    let audio: unknown;
    try {
      audio = await this.#tts.synthesize(text);
    } catch {
      audio = undefined;
    }
    return { text, audio, next };
  }

  /** Calls that went quiet without ending (a hang-up mid-call) and ended calls past their retry window. */
  #prune(): void {
    const now = this.#now();
    for (const [id, call] of this.#calls) {
      const ended = call.endedAt !== undefined && now - call.endedAt > ENDED_CALL_RETENTION_MS;
      const idle = call.endedAt === undefined && call.pendingTransfer === undefined && now - call.lastActivity > VOICE_CALL_IDLE_MS;
      const staleTransfer = call.pendingTransfer !== undefined && now - call.lastActivity > VOICE_CALL_IDLE_MS;
      if (ended || idle || staleTransfer) this.#calls.delete(id);
    }
  }
}
