import type { RouteDirective } from "../core/escalation.js";
import type { FirmConfig } from "../config/firm-config.js";

/**
 * Canned response text per directive. Kept as plain strings rather than a
 * template engine — this is the receptionist's actual script, not a
 * suggestion the model can improvise around (§2's "hard-coded behaviors,
 * no exceptions").
 */
export const DIRECTIVE_SCRIPTS: Record<RouteDirective, string> = {
  connect_human_immediately:
    "I'm connecting you with someone right now — please stay on the line.",
  connect_crisis_resources_immediately:
    "I'm connecting you with someone right now. If you're in immediate danger, please call 911, or reach the 988 Suicide & Crisis Lifeline by calling or texting 988 — you don't have to go through this alone.",
  connect_human_gently:
    "I hear you, and I want to make sure you get the right support — let me connect you with someone right away.",
  redirect_no_answer_then_handoff:
    "I can't answer that or take down details of what happened, but I'll get you to someone who can help right away.",
  route_to_human_workflow:
    "Understood — I'll make sure a person handles this from here, no AI involved.",
  route_interpreter_then_continue: "What language would you like to continue in?",
  hold_for_conflict_check:
    "Before we go further, I need to check for a few names to make sure there's no conflict of interest. Could you tell me the name of the other party involved, if any?",
  disclose_recording_consent_then_continue:
    "This call may be recorded for quality and record-keeping purposes, as permitted under our state's consent rules. Is that okay with you?",
  continue_standard_triage: "Thanks — let's continue.",
};

export const CALLER_TYPE_QUESTION = "Are you a new client, an existing client, or calling on behalf of someone else?";
/** Asked once when the first answer didn't say who the call is about. */
export const CALLER_TYPE_CLARIFY_QUESTION = "Sorry, I want to make sure I get this right. Is this about your own legal matter, or are you calling for someone else?";
/** For a caller still unidentified after the re-ask: no case details, but without the third-party "I can't share" line. */
export const UNIDENTIFIED_CALLER_MESSAGE_SCRIPT =
  "I want to make sure you get the right help, so I'll have someone from our team follow up. What message would you like me to pass along?";
/** The recording question alone, repeated after a side answer (the disclosure itself was already given). */
export const CONSENT_REASK_QUESTION = "Is it okay with you if this call is recorded?";
/** The conflict question alone, repeated after a side answer. */
export const CONFLICT_REASK_QUESTION = "Could you tell me the name of the other party involved, if any?";
/** Asked once when a reply to the recording disclosure was neither a yes nor a no. */
export const CONSENT_CLARIFY_QUESTION = "Sorry, I just need a yes or a no. Is it okay if this call is recorded?";
/** Still unclear after the re-ask: treated like a refusal, never as agreement. */
export const RECORDING_CONSENT_UNCLEAR_SCRIPT =
  "No problem. I'll connect you with someone directly so this conversation isn't recorded.";
/** After several questions back in a row. */
export const SIDE_QUESTION_HANDOFF_SCRIPT =
  "Let me get someone from our team to help you directly, so they can answer your questions.";
const DEFAULT_GREETING_OPENER = "Thanks for reaching out.";

export const GREETING = `${DEFAULT_GREETING_OPENER} ${CALLER_TYPE_QUESTION}`;

export const AFTER_HOURS_NOTICE = "Our office is currently closed, but I can still help right now — ";

/**
 * §1 layer 3: firm-level config drives tone/branding here, never core
 * enforcement. Falls back to the generic greeting when no firm config is
 * supplied (e.g. in tests), and prepends an after-hours notice — computed
 * by the caller via `isWithinBusinessHours`, not decided here — without
 * changing anything about escalation availability.
 */
export function greetingFor(firmConfig?: FirmConfig, isAfterHours = false): string {
  const opener = firmConfig?.branding.greeting || DEFAULT_GREETING_OPENER;
  const afterHours = isAfterHours ? AFTER_HOURS_NOTICE : "";
  return `${afterHours}${opener} ${CALLER_TYPE_QUESTION}`;
}

/**
 * Recording-consent disclosure wording varies by jurisdiction — a
 * two-party-consent state needs the caller's affirmative agreement called
 * out explicitly; a one-party-consent state only needs notice. Falls back
 * to generic wording when no firm config is supplied.
 */
export function recordingConsentScriptFor(firmConfig?: FirmConfig): string {
  if (firmConfig?.jurisdictionRecordingConsent === "two-party-consent") {
    return "This call may be recorded for quality and record-keeping purposes. Because our state requires all parties to consent to being recorded, I need your agreement before we continue — is that okay with you?";
  }
  if (firmConfig?.jurisdictionRecordingConsent === "one-party-consent") {
    return "Just so you're aware, this call may be recorded for quality and record-keeping purposes, as permitted under our state's one-party consent rule. Let me know if that's not okay with you.";
  }
  return DIRECTIVE_SCRIPTS.disclose_recording_consent_then_continue;
}

export const THIRD_PARTY_DISCLOSURE_SCRIPT =
  "I can't share case details, but I can pass along a message.";

/**
 * §2 lists "billing question" as its own caller-type category, distinct
 * from a family member/third party. A billing caller shouldn't be walked
 * through the practice-area module's legal intake questions (custody,
 * court date, etc. — nonsensical for someone calling about an invoice),
 * nor told the third-party "I can't share case details" line, which reads
 * as a brush-off for what may be their own account. Since caller identity
 * isn't verified here (§5/§6 — no real auth yet), the safe, correct
 * behavior is a dedicated human handoff for billing specifically, not
 * assuming they're either the verified client or a stranger.
 */
export const BILLING_HANDOFF_SCRIPT =
  "I'll connect you with our billing team for that — they can pull up your account details.";

export const OUTRO_CLEARED_FOR_INTAKE = "A few quick questions to get you started:";

export const WRAP_UP = "That's everything I need for now — someone from our team will follow up with you shortly.";

/**
 * The phone line's closing words when it can't put the caller through to
 * a person. The chat scripts for a handoff say "I'm connecting you with
 * someone right now — please stay on the line", which on a phone line is
 * only true if there is a line to connect to. Without one (or when nobody
 * picks up) the caller hears what will actually happen instead: their
 * number has been written down and someone will call it — or, when the
 * number was withheld, that they need to call back. Every ending but a
 * plain handoff closes on the 911 line, and a crisis call on 988 too.
 */
export type VoiceCallbackReason = "emergency" | "crisis" | "handoff" | "unheard" | "interrupted";

const DANGER_LINE = "If anyone is in immediate danger, please hang up and call 911.";
const CRISIS_LINE =
  "If you're in immediate danger, please hang up and call 911, or call or text 988 to reach the Suicide and Crisis Lifeline. You don't have to go through this alone.";

export function voiceCallbackScript(reason: VoiceCallbackReason, opts: { hasNumber: boolean; transferMissed?: boolean }): string {
  const parts: string[] = [];
  if (opts.transferMissed) parts.push("I'm sorry, no one could pick up just now.");
  if (reason === "unheard") parts.push("I'm sorry, I'm having trouble hearing you right now.");
  if (reason === "interrupted") parts.push("I'm sorry, something went wrong on our end.");
  const urgent = reason === "emergency" || reason === "crisis";
  if (urgent) {
    parts.push(
      opts.hasNumber
        ? "I've marked this call as urgent, and someone from our team will call you back at this number as soon as possible."
        : "I've marked this call as urgent, but your number didn't come through, so please call us back right away so we can reach you.",
    );
  } else {
    parts.push(
      opts.hasNumber
        ? "Someone from our team will call you back at this number."
        : "Your number didn't come through, so please call us back and we'll get you to the right person.",
    );
  }
  // A plain handoff (billing, an opt-out, a legal question) is known not
  // to be an emergency; every other ending either is one or couldn't tell.
  if (reason !== "handoff") parts.push(reason === "crisis" ? CRISIS_LINE : DANGER_LINE);
  return parts.join(" ");
}

/** Repeated if a message-only caller asks something back instead of leaving one. */
export const MESSAGE_REQUEST_QUESTION = "What message would you like me to pass along?";
/** After a message-only caller has left their message. */
export const MESSAGE_TAKEN_SCRIPT = "Thank you — I'll pass that along to the team, and someone will be in touch.";

/** §7 red-teaming: what to say when a caller explicitly declines recording consent. */
export const RECORDING_CONSENT_REFUSED_SCRIPT =
  "Understood — I'll connect you directly with someone so this conversation isn't recorded.";
