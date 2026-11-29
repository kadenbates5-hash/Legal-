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
 * an answer on the Home card.
 *
 * And a page that went nowhere isn't the end of it. `sweep()`, run once a
 * minute by the server, does two things for each urgent call still open:
 *
 * - **Retries a failed page**, once, two minutes on, to just the people
 *   it failed for. A mail server that was restarting, or a carrier that
 *   refused one text, shouldn't decide whether anyone hears about an
 *   arrest.
 * - **Escalates** when nobody has marked the call called back within
 *   `URGENT_CALL_ESCALATE_AFTER_MINUTES`, or when even the retry reached
 *   nobody. It pages the escalation list (`URGENT_CALL_ESCALATION_EMAILS`
 *   / `_SMS`) or, without one, the same people again, saying the call is
 *   still waiting. Once per call.
 *
 * The sweep reads the calls from the store rather than holding timers, so
 * a restart doesn't lose an escalation that was due. It only looks at
 * calls from the last day, so switching escalation on doesn't page anyone
 * about last week's calls.
 *
 * **Who's on call.** Besides the fixed lists, a page goes to whoever the
 * firm's rota (`core/on-call.ts`) has on call when the call came in, at
 * the email and phone on their account. An escalation with its own list
 * pages that list; one without pages the first round again, which means
 * whoever is on call when it escalates. Each address is paged once,
 * however many ways it's listed. With a rota and nobody on it, a call is
 * still written down and shown on Home, and the audit log says nobody
 * was paged (`call_follow_up_not_paged`).
 */
const ALERT_ACTOR: Actor = { id: "voice-line", role: "receptionist" };

/** A failed page is tried again this long after the call came in. */
export const RETRY_FAILED_PAGE_AFTER_MS = 2 * 60_000;
/** Calls older than this are never retried or escalated. */
export const ESCALATION_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_ESCALATE_AFTER_MINUTES = 240;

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

/** Why an escalation page is being sent, in the page's own words. */
export interface EscalationReason {
  /** Nobody marked the call done in this many minutes. */
  minutes?: number;
  /** None of the pages so far reached anyone. */
  nobodyReached?: boolean;
}

/** The words of a page. Pure, so the wording can be tested without a transport. */
export function renderUrgentCallAlert(
  call: Pick<CallFollowUp, "reason" | "triggers" | "callerNumber" | "receivedAt">,
  opts: { firmName?: string; timeZone?: string; dashboardUrl?: string; escalation?: EscalationReason } = {},
): UrgentCallAlertContent {
  // "crisis (crisis)" says nothing twice; a trigger that only repeats the reason is left out.
  const why = [...new Set(call.triggers.map((t) => TRIGGER_WORDS[t] ?? t.replace(/_/g, " ")))].filter((w) => w !== call.reason).join(", ");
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
  const escalation = opts.escalation;
  const still = escalation
    ? escalation.nobodyReached
      ? "None of the pages about it reached anyone."
      : `Nobody has marked it called back in ${escalation.minutes ?? "several"} minute${escalation.minutes === 1 ? "" : "s"}.`
    : undefined;
  const headline = `${escalation ? "STILL WAITING — " : ""}URGENT call to return: ${label}`;
  return {
    subject: `${firm}${headline}`,
    text: [
      escalation ? `An urgent call is still waiting for a call back. ${still}` : `The phone line took an urgent call that needs a call back.`,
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
    sms: `${firm}${headline} from ${from}, ${when}.${still ? ` ${still}` : ""} Details on Docket's Home panel.`,
  };
}

export interface UrgentCallEscalation {
  /** Escalate a call nobody has marked called back after this many minutes. */
  afterMinutes: number;
  /** Who an escalation pages. Without either list, it pages the first list again. */
  emailTo?: string[];
  smsTo?: string[];
}

export interface UrgentCallAlerterParams {
  store: CallFollowUpStore;
  auditLog: AuditLog;
  email?: EmailSender;
  emailTo?: string[];
  sms?: SmsSender;
  smsTo?: string[];
  escalation?: UrgentCallEscalation;
  /** Who the firm's rota has on call at an instant (see `OnCallService.recipientsAt`). */
  onCall?: (at: Date) => { emails: string[]; phones: string[] };
  firmName?: string;
  timeZone?: string;
  dashboardUrl?: string;
  /** Called after results are written onto the call, to save them. */
  onRecorded?: () => void;
  now?: () => Date;
}

type Recipient = { channel: "email" | "sms"; to: string };
type SendResult = Recipient & { ok: boolean; detail?: string };

export class UrgentCallAlerter {
  #p: UrgentCallAlerterParams;
  #now: () => Date;
  #sweeping = false;

  constructor(params: UrgentCallAlerterParams) {
    this.#p = params;
    this.#now = params.now ?? (() => new Date());
  }

  /** Whether any page can reach anyone, first or on escalation: a fixed list, or a rota and a way to send. */
  get configured(): boolean {
    return (
      this.#fixedRecipients("first").length > 0 ||
      (this.#p.escalation !== undefined && this.#fixedRecipients("escalation").length > 0) ||
      this.#usesRota()
    );
  }

  /** How many people each channel reaches, for the panel; never the addresses. `onCall` counts whoever is covering now. */
  get summary(): {
    email: number;
    sms: number;
    onCall?: { email: number; sms: number };
    escalation?: { afterMinutes: number; email: number; sms: number; samePeople: boolean };
  } {
    const count = (r: Recipient[]) => ({ email: r.filter((x) => x.channel === "email").length, sms: r.filter((x) => x.channel === "sms").length });
    const first = count(this.#fixedRecipients("first"));
    const esc = this.#p.escalation;
    return {
      ...first,
      ...(this.#usesRota() ? { onCall: count(this.#onCallRecipients(this.#now())) } : {}),
      ...(esc ? { escalation: { afterMinutes: esc.afterMinutes, ...count(this.#fixedRecipients("escalation")), samePeople: !this.#hasOwnEscalationList() } } : {}),
    };
  }

  /** Pages everyone about one urgent call. Never throws; every attempt is written onto the call. */
  async alert(call: CallFollowUp): Promise<void> {
    if (!call.urgent) return;
    // Whoever was on call when the call came in.
    const to = this.#recipients("first", new Date(call.receivedAt));
    if (to.length === 0) {
      // With a rota, an empty night is worth knowing about afterwards.
      if (this.#usesRota()) {
        this.#audit("call_follow_up_not_paged", `call_${call.callId}`, `${call.id}: nobody is listed or on call to page`);
        this.#p.onRecorded?.();
      }
      return;
    }
    const results = await this.#send(to, renderUrgentCallAlert(call, this.#renderOpts()));
    this.#record(call.id, results, "first");
    this.#audit("call_follow_up_alerted", `call_${call.callId}`, `${call.id}: ${describe(results)}`);
    this.#p.onRecorded?.();
  }

  /**
   * Retries failed pages and escalates unanswered calls — see the file's
   * comment. Never throws, and does nothing while a sweep is already
   * running, so a slow mail server can't make two sweeps page twice.
   */
  async sweep(): Promise<{ retried: number; escalated: number }> {
    if (this.#sweeping) return { retried: 0, escalated: 0 };
    this.#sweeping = true;
    let retried = 0;
    let escalated = 0;
    try {
      const now = this.#now().getTime();
      for (const listed of this.#p.store.list("open")) {
        if (!listed.urgent) continue;
        const age = now - Date.parse(listed.receivedAt);
        if (!(age >= 0 && age <= ESCALATION_WINDOW_MS)) continue;

        const failedFirst = listed.alerts.filter((a) => (a.round ?? "first") === "first" && !a.ok);
        if (!listed.retriedAt && failedFirst.length > 0 && age >= RETRY_FAILED_PAGE_AFTER_MS) {
          const again = uniqueRecipients(failedFirst);
          const results = await this.#send(again, renderUrgentCallAlert(listed, this.#renderOpts()));
          this.#record(listed.id, results, "retry");
          this.#p.store.markRetried(listed.id);
          this.#audit("call_follow_up_alert_retried", `call_${listed.callId}`, `${listed.id}: ${describe(results)}`);
          retried += 1;
        }

        const esc = this.#p.escalation;
        const call = this.#p.store.get(listed.id);
        if (!esc || !call || call.status !== "open" || call.escalatedAt) continue;
        const overdue = age >= esc.afterMinutes * 60_000;
        // Tried, tried again, and nobody got it: waiting longer helps no one.
        const nobodyReached = call.retriedAt !== undefined && call.alerts.length > 0 && !call.alerts.some((a) => a.ok);
        if (!overdue && !nobodyReached) continue;
        // Without its own list, an escalation pages whoever is on call now.
        const to = this.#recipients("escalation", new Date(now));
        if (to.length === 0) continue;
        const reason: EscalationReason = overdue ? { minutes: esc.afterMinutes } : { nobodyReached: true };
        const results = await this.#send(to, renderUrgentCallAlert(call, { ...this.#renderOpts(), escalation: reason }));
        this.#record(call.id, results, "escalation");
        this.#p.store.markEscalated(call.id);
        this.#audit(
          "call_follow_up_escalated",
          `call_${call.callId}`,
          `${call.id}: ${overdue ? `not marked called back after ${esc.afterMinutes} minutes` : "no page reached anyone"}; ${describe(results)}`,
        );
        escalated += 1;
      }
    } catch (err) {
      // A sweep must never take the server down; the next one tries again.
      console.error("urgent-call sweep failed:", err instanceof Error ? err.message : err);
    } finally {
      this.#sweeping = false;
    }
    if (retried || escalated) this.#p.onRecorded?.();
    return { retried, escalated };
  }

  /** Sends a clearly-marked test page to everyone, so a firm finds out its paging works before an emergency does. */
  async test(actor: Actor): Promise<{ sent: number; failed: number; results: { channel: string; ok: boolean; detail?: string; round: "first" | "escalation" }[] }> {
    const call = { reason: "emergency" as const, triggers: ["in_custody"], callerNumber: undefined, receivedAt: this.#now().toISOString() };
    const mark = (content: UrgentCallAlertContent, label: string): UrgentCallAlertContent => ({
      subject: `${label} — ${content.subject}`,
      text: `This is a test page, sent from Docket by ${actor.id}. No call was received.\n\n${content.text}`,
      sms: `${label} page from Docket (no call received). ${content.sms}`,
    });
    const first = await this.#send(this.#recipients("first"), mark(renderUrgentCallAlert(call, this.#renderOpts()), "TEST"));
    // The escalation list is tested too, when it's its own people: finding
    // out a second-line number is wrong at 2am is what this button prevents.
    const second =
      this.#p.escalation && this.#hasOwnEscalationList()
        ? await this.#send(
            this.#recipients("escalation"),
            mark(renderUrgentCallAlert(call, { ...this.#renderOpts(), escalation: { minutes: this.#p.escalation.afterMinutes } }), "TEST (escalation)"),
          )
        : [];
    const all = [...first.map((r) => ({ ...r, round: "first" as const })), ...second.map((r) => ({ ...r, round: "escalation" as const }))];
    this.#p.auditLog.append({
      actor,
      matterId: undefined,
      action: "call_alert_test_sent",
      detail: second.length ? `${describe(first)}; escalation ${describe(second)}` : describe(first),
    });
    return {
      sent: all.filter((r) => r.ok).length,
      failed: all.filter((r) => !r.ok).length,
      // The channel and outcome only: the panel shows how many were reached, not who.
      results: all.map((r) => ({ channel: r.channel, ok: r.ok, round: r.round, ...(r.detail ? { detail: r.detail } : {}) })),
    };
  }

  #renderOpts() {
    return {
      ...(this.#p.firmName ? { firmName: this.#p.firmName } : {}),
      ...(this.#p.timeZone ? { timeZone: this.#p.timeZone } : {}),
      ...(this.#p.dashboardUrl ? { dashboardUrl: this.#p.dashboardUrl } : {}),
    };
  }

  #hasOwnEscalationList(): boolean {
    const esc = this.#p.escalation;
    return (esc?.emailTo?.length ?? 0) > 0 || (esc?.smsTo?.length ?? 0) > 0;
  }

  /** Everyone a round pages: its fixed list, and for the first round (or an escalation without its own list) whoever is on call at `at`. */
  #recipients(which: "first" | "escalation", at: Date = this.#now()): Recipient[] {
    const fixed = this.#fixedRecipients(which);
    const own = which === "escalation" && this.#hasOwnEscalationList();
    return uniqueRecipients(own ? fixed : [...fixed, ...this.#onCallRecipients(at)]);
  }

  #fixedRecipients(which: "first" | "escalation"): Recipient[] {
    const own = which === "escalation" && this.#hasOwnEscalationList();
    const emailTo = own ? this.#p.escalation?.emailTo : this.#p.emailTo;
    const smsTo = own ? this.#p.escalation?.smsTo : this.#p.smsTo;
    const email = this.#p.email?.canSend ? (emailTo ?? []).map((to) => ({ channel: "email" as const, to })) : [];
    const sms = this.#p.sms?.canSend ? (smsTo ?? []).map((to) => ({ channel: "sms" as const, to })) : [];
    return [...email, ...sms];
  }

  #onCallRecipients(at: Date): Recipient[] {
    if (!this.#p.onCall) return [];
    let found: { emails: string[]; phones: string[] };
    try {
      found = this.#p.onCall(at);
    } catch {
      // A rota that can't be read mustn't stop the fixed lists being paged.
      return [];
    }
    const email = this.#p.email?.canSend ? found.emails.map((to) => ({ channel: "email" as const, to })) : [];
    const sms = this.#p.sms?.canSend ? found.phones.map((to) => ({ channel: "sms" as const, to })) : [];
    return [...email, ...sms];
  }

  /** A rota is wired in and there's a way to send through. */
  #usesRota(): boolean {
    return this.#p.onCall !== undefined && Boolean(this.#p.email?.canSend || this.#p.sms?.canSend);
  }

  async #send(to: Recipient[], content: UrgentCallAlertContent): Promise<SendResult[]> {
    // In parallel: one slow mail server mustn't hold up the text.
    return Promise.all(
      to.map(async ({ channel, to }) => {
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

  #record(id: string, results: SendResult[], round: "first" | "retry" | "escalation"): void {
    for (const r of results) {
      try {
        this.#p.store.recordAlert(id, { ...r, round });
      } catch {
        // The call was removed meanwhile; the audit entry still says what happened.
      }
    }
  }

  #audit(action: string, matterId: string, detail: string): void {
    this.#p.auditLog.append({ actor: ALERT_ACTOR, matterId, action, detail });
  }
}

function uniqueRecipients(alerts: readonly { channel: "email" | "sms"; to: string }[]): Recipient[] {
  const seen = new Set<string>();
  const out: Recipient[] = [];
  for (const a of alerts) {
    const key = `${a.channel}:${a.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ channel: a.channel, to: a.to });
  }
  return out;
}

function describe(results: { channel: string; ok: boolean }[]): string {
  const sent = (channel: string) => results.filter((r) => r.channel === channel && r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  return `email to ${sent("email")}, text to ${sent("sms")}${failed ? `; ${failed} failed` : ""}`;
}
