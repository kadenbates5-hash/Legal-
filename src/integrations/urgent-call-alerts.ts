import type { AuditLog } from "../core/audit.js";
import type { CallFollowUp, CallFollowUpStore } from "../core/call-follow-ups.js";
import type { Actor } from "../core/types.js";
import type { EmailSender } from "./email-sender.js";
import type { SmsSender } from "./sms-sender.js";

/**
 * Pages someone when the phone line writes down an urgent call.
 *
 * "Calls to return" (see `core/call-follow-ups.ts`) only works when
 * someone opens Home. That's fine for a routine message. It isn't for a
 * caller whose relative was just arrested, at two in the morning, who
 * has been told someone will call back "as soon as possible". So an
 * emergency or crisis call is also sent, the moment it's written down,
 * to the people the firm names: by email (`URGENT_CALL_ALERT_EMAILS`,
 * over the SMTP already set up for invoices) and/or by text
 * (`URGENT_CALL_ALERT_SMS`, over the Twilio SMS sender the reminders
 * use).
 *
 * What a page says, and doesn't. It leaves the firm through a mail or SMS
 * provider, so it carries what's needed to act and no more: that a call
 * needs returning, why in a word or two ("emergency (in custody)"), the
 * caller's number, and when. Never the caller's message, intake answers,
 * or anything else on the record; those stay in Docket, one click away.
 *
 * It never gets in the call's way. It runs after the caller has been
 * answered, it never throws, and each attempt — sent or failed — is kept
 * on the call and in the audit log, so "was anyone actually reached?" has
 * an answer on the Home card. There is no retry: a page that fails shows
 * there, in red, for whoever is looking.
 */
const ALERT_ACTOR: Actor = { id: "voice-line", role: "receptionist" };

const TRIGGER_WORDS: Record<string, string> = {
  in_custody: "in custody",
  imminent_police_questioning: "police questioning",
  court_appearance_imminent: "court within 48 hours",
  active_protective_order: "protective-order issue",
  crisis_risk: "crisis",
};

export interface UrgentCallAlertContent {
  subject: string;
  text: string;
  sms: string;
}

/** The words of a page. Pure, so the wording can be tested without a transport. */
export function renderUrgentCallAlert(
  call: Pick<CallFollowUp, "reason" | "triggers" | "callerNumber" | "receivedAt">,
  opts: { firmName?: string; timeZone?: string; dashboardUrl?: string } = {},
): UrgentCallAlertContent {
  const why = [...new Set(call.triggers.map((t) => TRIGGER_WORDS[t] ?? t.replace(/_/g, " ")))].join(", ");
  const label = `${call.reason}${why ? ` (${why})` : ""}`;
  let when: string;
  try {
    when = new Intl.DateTimeFormat("en-US", {
      ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(new Date(call.receivedAt));
  } catch {
    when = call.receivedAt;
  }
  const from = call.callerNumber ?? "a withheld number";
  const firm = opts.firmName ? `${opts.firmName}: ` : "";
  const where = opts.dashboardUrl ? `${opts.dashboardUrl.replace(/\/+$/, "")}/` : "Docket";
  return {
    subject: `${firm}URGENT call to return: ${label}`,
    text: [
      `The phone line took an urgent call that needs a call back.`,
      ``,
      `Why: ${label}`,
      `From: ${from}`,
      `Received: ${when}`,
      ``,
      call.callerNumber
        ? `The caller was told someone would call back at this number as soon as possible.`
        : `The caller's number was withheld; they were asked to call back.`,
      `Details, and "Mark called back", are on the Home panel under Calls to return: ${where}`,
      ``,
      `This alert deliberately carries no case details.`,
    ].join("\n"),
    sms: `${firm}URGENT call to return: ${label} from ${from}, ${when}. Details on Docket's Home panel.`,
  };
}

export interface UrgentCallAlerterParams {
  store: CallFollowUpStore;
  auditLog: AuditLog;
  email?: EmailSender;
  emailTo?: string[];
  sms?: SmsSender;
  smsTo?: string[];
  firmName?: string;
  timeZone?: string;
  dashboardUrl?: string;
  /** Called after results are written onto the call, to save them. */
  onRecorded?: () => void;
}

export class UrgentCallAlerter {
  #p: UrgentCallAlerterParams;

  constructor(params: UrgentCallAlerterParams) {
    this.#p = params;
  }

  /** Whether any channel is set up to page anyone. */
  get configured(): boolean {
    return this.#recipients().length > 0;
  }

  /** How many people each channel reaches, for the panel; never the addresses. */
  get summary(): { email: number; sms: number } {
    const r = this.#recipients();
    return { email: r.filter((x) => x.channel === "email").length, sms: r.filter((x) => x.channel === "sms").length };
  }

  /** Pages everyone about one urgent call. Never throws; every attempt is written onto the call. */
  async alert(call: CallFollowUp): Promise<void> {
    if (!call.urgent || !this.configured) return;
    const content = renderUrgentCallAlert(call, this.#renderOpts());
    const results = await this.#send(content);
    for (const r of results) {
      try {
        this.#p.store.recordAlert(call.id, r);
      } catch {
        // The call was removed meanwhile; the audit entry below still says what happened.
      }
    }
    this.#audit(`call_follow_up_alerted`, `call_${call.callId}`, `${call.id}: ${describe(results)}`);
    this.#p.onRecorded?.();
  }

  /** Sends a clearly-marked test page to everyone, so a firm finds out its paging works before an emergency does. */
  async test(actor: Actor): Promise<{ sent: number; failed: number; results: { channel: string; ok: boolean; detail?: string }[] }> {
    const content = renderUrgentCallAlert(
      { reason: "emergency", triggers: ["in_custody"], callerNumber: undefined, receivedAt: new Date().toISOString() },
      this.#renderOpts(),
    );
    const test = {
      subject: `TEST — ${content.subject}`,
      text: `This is a test page, sent from Docket by ${actor.id}. No call was received.\n\n${content.text}`,
      sms: `TEST page from Docket (no call received). ${content.sms}`,
    };
    const results = await this.#send(test);
    this.#p.auditLog.append({ actor, matterId: undefined, action: "call_alert_test_sent", detail: describe(results) });
    return {
      sent: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      // The channel and outcome only: the panel shows how many were reached, not who.
      results: results.map((r) => ({ channel: r.channel, ok: r.ok, ...(r.detail ? { detail: r.detail } : {}) })),
    };
  }

  #renderOpts() {
    return {
      ...(this.#p.firmName ? { firmName: this.#p.firmName } : {}),
      ...(this.#p.timeZone ? { timeZone: this.#p.timeZone } : {}),
      ...(this.#p.dashboardUrl ? { dashboardUrl: this.#p.dashboardUrl } : {}),
    };
  }

  #recipients(): { channel: "email" | "sms"; to: string }[] {
    const email = this.#p.email?.canSend ? (this.#p.emailTo ?? []).map((to) => ({ channel: "email" as const, to })) : [];
    const sms = this.#p.sms?.canSend ? (this.#p.smsTo ?? []).map((to) => ({ channel: "sms" as const, to })) : [];
    return [...email, ...sms];
  }

  async #send(content: UrgentCallAlertContent): Promise<{ channel: "email" | "sms"; to: string; ok: boolean; detail?: string }[]> {
    // In parallel: one slow mail server mustn't hold up the text.
    return Promise.all(
      this.#recipients().map(async ({ channel, to }) => {
        try {
          if (channel === "email") await this.#p.email!.send({ to, subject: content.subject, text: content.text });
          else await this.#p.sms!.send({ to, text: content.sms });
          return { channel, to, ok: true };
        } catch (err) {
          return { channel, to, ok: false, detail: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
        }
      }),
    );
  }

  #audit(action: string, matterId: string, detail: string): void {
    this.#p.auditLog.append({ actor: ALERT_ACTOR, matterId, action, detail });
  }
}

function describe(results: { channel: string; ok: boolean }[]): string {
  const sent = (channel: string) => results.filter((r) => r.channel === channel && r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  return `email to ${sent("email")}, text to ${sent("sms")}${failed ? `; ${failed} failed` : ""}`;
}
