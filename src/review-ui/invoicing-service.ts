import { AccessDeniedError, type Actor } from "../core/types.js";
import { todayIn } from "../core/calendar-date.js";
import type { AccessControl } from "../core/access-control.js";
import type { AuditLog } from "../core/audit.js";
import { billsRestrictedTime, type BillingHoursStore } from "../core/billing-hours.js";
import type { TrustLedger } from "../core/trust-ledger.js";
import {
  InvoicingError,
  type Invoice,
  type InvoiceStore,
  type InvoiceTotals,
  type LineItemSource,
  type Payment,
  type PaymentMethod,
  type UnappliedReason,
  type UnappliedReceipt,
} from "../core/invoicing.js";
import type { PaymentProcessor } from "../integrations/payment-processor.js";
import type { CheckoutProvider } from "../integrations/checkout-provider.js";
import type { StripeCheckoutCompletedEvent } from "../integrations/stripe-checkout.js";
import { assertSafeEmailAddress, type EmailSender } from "../integrations/email-sender.js";
import {
  renderInvoice,
  renderReminder,
  type RenderInvoiceParams,
  type RenderableFirm,
  type RenderedInvoice,
} from "../core/invoice-render.js";
import { invoicePdfFilename, type InvoicePdfRenderer } from "../integrations/invoice-pdf.js";
import { billingEmailFor, type MatterStore } from "../core/matters.js";
import type { AuthService } from "../core/auth.js";

function requireLegalStaff(actor: Actor): void {
  if (actor.role !== "paralegal" && actor.role !== "attorney") {
    throw new AccessDeniedError(`invoicing is paralegal/attorney-only (got role '${actor.role}')`);
  }
}

export interface InvoiceView extends Invoice {
  totals: InvoiceTotals;
  payments: Payment[];
}

/** An unpaid invoice, with the context needed to chase it without opening the matter. */
export interface OutstandingInvoice extends InvoiceView {
  /** 0 when not yet due, or when the invoice carries no due date at all. */
  daysOverdue: number;
  matterTitle: string | undefined;
  clientName: string | undefined;
  /**
   * When this client was last chased about this invoice, so nobody sends
   * a third reminder in a week without meaning to. Surfaced rather than
   * enforced — how hard to press is the firm's call, not the software's.
   */
  lastRemindedAt: string | undefined;
  reminderCount: number;
}

/** Whole days between two ISO dates, using UTC so a timezone can't produce an off-by-one. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Backs the "Invoices" panel.
 *
 * Matter-scoped through `AccessControl`'s `billing_internal` category,
 * like billing hours and the trust ledger. Two things are attorney-only
 * on top of that, both because they're the points where a bill becomes
 * real: **sending** an invoice to a client, and **voiding** one. A
 * paralegal can build the draft; committing it is a supervisory act.
 *
 * The most important method here is `payFromTrust`. Applying money the
 * firm already holds for a client is not a payment in the ordinary
 * sense — it's the firm transferring client funds to itself, which is
 * only permissible for fees actually earned. So it does two things
 * atomically-in-intent: writes an `earned_fee_transfer` to the trust
 * ledger (where the no-overdraw rule applies) *and* records the
 * corresponding payment against the invoice. The trust movement is
 * attempted first, so if the client doesn't have the funds, nothing is
 * recorded anywhere.
 */
export class InvoicingService {
  #store: InvoiceStore;
  #accessControl: AccessControl;
  #auditLog: AuditLog;
  #trust: TrustLedger;
  #billingHours: BillingHoursStore;
  #processor: PaymentProcessor;
  #email: EmailSender | undefined;
  #pdf: InvoicePdfRenderer | undefined;
  #matters: MatterStore | undefined;
  #auth: AuthService | undefined;
  #firm: RenderableFirm;
  #checkout: CheckoutProvider | undefined;
  #publicBaseUrl: string | undefined;

  constructor(params: {
    store: InvoiceStore;
    accessControl: AccessControl;
    auditLog: AuditLog;
    trust: TrustLedger;
    billingHours: BillingHoursStore;
    processor: PaymentProcessor;
    /** Absent means the Invoices panel offers download-and-send-yourself instead of an Email button. */
    email?: EmailSender;
    /** Absent means no PDF download and an email carrying only the message body. */
    pdf?: InvoicePdfRenderer;
    /** Supplies the matter caption and the client's address; absent means the caller must pass `to` explicitly. */
    matters?: MatterStore;
    /** Turns a timekeeper's actorId into a name on the invoice. */
    auth?: AuthService;
    firm?: RenderableFirm;
    /** Absent means the client portal offers no "Pay now" button — see "Client document uploads"-style degradation elsewhere in this project. */
    checkout?: CheckoutProvider;
    /** Where `createCheckoutSession`'s success/cancel redirects point back to. Required if `checkout` is passed. */
    publicBaseUrl?: string;
  }) {
    this.#store = params.store;
    this.#accessControl = params.accessControl;
    this.#auditLog = params.auditLog;
    this.#trust = params.trust;
    this.#billingHours = params.billingHours;
    this.#processor = params.processor;
    this.#email = params.email;
    this.#pdf = params.pdf;
    this.#matters = params.matters;
    this.#auth = params.auth;
    this.#firm = params.firm ?? { name: "This Firm" };
    this.#checkout = params.checkout;
    this.#publicBaseUrl = params.publicBaseUrl;
  }

  /** Whether a real processor is wired up, so the UI can say "record payment" rather than offering to charge a card that will fail. */
  processorInfo(actor: Actor): { name: string; canCharge: boolean } {
    requireLegalStaff(actor);
    return { name: this.#processor.name, canCharge: this.#processor.canCharge };
  }

  /**
   * Every unpaid issued invoice the caller is allowed to see, most
   * overdue first — the accounts-receivable view.
   *
   * Deliberately cross-matter, because "who owes us money" is a
   * question about the firm, not about one file, and answering it by
   * opening matters one at a time is how a receivable quietly ages past
   * collectability. Access is still per-matter: each invoice's matter
   * goes through the same `authorize()` check as everywhere else, and
   * one that fails is silently omitted rather than raising — a
   * paralegal scoped to a single matter gets that matter's receivables
   * and no hint that others exist.
   *
   * Drafts are excluded: a draft is not money anyone owes yet. So are
   * voided invoices, for the same reason.
   */
  listOutstanding(actor: Actor, asOf: Date = new Date()): OutstandingInvoice[] {
    requireLegalStaff(actor);
    const today = todayIn(this.#firm.timeZone, asOf);
    const rows: OutstandingInvoice[] = [];

    for (const invoice of this.#store.listAll()) {
      if (invoice.status !== "sent" && invoice.status !== "partially_paid") continue;
      const totals = this.#store.totals(invoice.id);
      if (totals.balanceCents <= 0) continue;
      try {
        this.#accessControl.authorize({ actor, matterId: invoice.matterId, category: "billing_internal" });
      } catch {
        continue;
      }
      if (!this.#listable(actor, invoice)) continue;
      const daysOverdue = invoice.dueDate && invoice.dueDate < today ? daysBetween(invoice.dueDate, today) : 0;
      const reminders = invoice.deliveries.filter((d) => d.kind === "reminder");
      rows.push({
        ...this.#view(invoice),
        daysOverdue,
        lastRemindedAt: reminders.at(-1)?.at,
        reminderCount: reminders.length,
        matterTitle: this.#matters?.get(invoice.matterId)?.title,
        clientName: this.#matters?.get(invoice.matterId)?.parties.find((p) => p.role === "client")?.name,
      });
    }

    // Most overdue first, then largest balance — the order someone
    // chasing payment would work through them in.
    return rows.sort((a, b) => b.daysOverdue - a.daysOverdue || b.totals.balanceCents - a.totals.balanceCents);
  }

  listForMatter(actor: Actor, matterId: string): InvoiceView[] {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    return this.#store
      .listByMatter(matterId)
      .filter((i) => this.#listable(actor, i))
      .map((i) => this.#view(i));
  }

  get(actor: Actor, matterId: string, invoiceId: string): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    return this.#view(this.#requireReachable(actor, matterId, invoiceId));
  }

  createDraft(actor: Actor, matterId: string, params: { dueDate?: string; note?: string }): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#store.createDraft({
      matterId,
      issuedBy: actor.id,
      ...(params.dueDate ? { dueDate: params.dueDate } : {}),
      ...(params.note ? { note: params.note } : {}),
    });
    this.#audit(actor, matterId, "invoice_created", `invoice=${invoice.number}`);
    return this.#view(invoice);
  }

  addLineItem(
    actor: Actor,
    matterId: string,
    invoiceId: string,
    params: { description: string; source: LineItemSource; quantityMilli: number; unitAmountCents: number },
  ): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    this.#store.addLineItem(invoice.id, params);
    return this.#view(invoice);
  }

  removeLineItem(actor: Actor, matterId: string, invoiceId: string, lineItemId: string): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    this.#store.removeLineItem(invoice.id, lineItemId);
    return this.#view(invoice);
  }

  /**
   * Pulls this matter's logged billable hours onto the draft as `time`
   * lines at a rate the caller supplies. The rate isn't stored on the
   * time entries themselves because the same work can be billed at
   * different rates (a courtesy discount, a fee agreement cap) and the
   * invoice is where that decision belongs.
   */
  addTimeFromBillingHours(actor: Actor, matterId: string, invoiceId: string, hourlyRateCents: number): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    // Time in the high-sensitivity tier is billed only by someone in it:
    // its description goes onto the bill, and someone outside the tier
    // doesn't see the entry at all.
    const seesTier = this.#accessControl.permits(actor, matterId, "high_sensitivity");
    const all = this.#billingHours.listByMatter(matterId).filter((e) => seesTier || !e.highSensitivity);
    if (all.length === 0) throw new InvoicingError(`no logged billable hours on matter '${matterId}'`);

    // Hours already billed on another live invoice are skipped rather
    // than silently added again. Double-billing a client is a fee
    // violation, and "remember not to press the button twice" is not a
    // control. Voiding an invoice releases its hours back.
    const alreadyBilled = this.#store.billedEntryIds(matterId);
    const entries = all
      .filter((e) => !alreadyBilled.has(e.id))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (entries.length === 0) {
      throw new InvoicingError(
        `every logged hour on matter '${matterId}' is already on an invoice — void the earlier invoice if you meant to re-bill it`,
      );
    }

    for (const entry of entries) {
      this.#store.addLineItem(invoice.id, {
        // The date and timekeeper travel as their own fields rather than
        // being mashed into the description, so the rendered invoice can
        // put them in their own columns.
        description: entry.description,
        source: "time",
        quantityMilli: Math.round(entry.hours * 1000),
        unitAmountCents: hourlyRateCents,
        workedOn: entry.date,
        timekeeperId: entry.actorId,
        sourceEntryId: entry.id,
        // The line repeats the entry's description, so it carries the
        // mark itself and keeps it if the entry is later deleted.
        highSensitivity: entry.highSensitivity === true,
      });
    }
    this.#audit(
      actor,
      matterId,
      "invoice_time_added",
      `invoice=${invoice.number} entries=${entries.length} skippedAlreadyBilled=${all.length - entries.length}`,
    );
    return this.#view(invoice);
  }

  send(actor: Actor, matterId: string, invoiceId: string): InvoiceView {
    requireLegalStaff(actor);
    if (actor.role !== "attorney") {
      throw new AccessDeniedError("sending an invoice to a client is attorney-only — a paralegal can prepare the draft");
    }
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#store.send(this.#requireReachable(actor, matterId, invoiceId).id);
    this.#audit(actor, matterId, "invoice_sent", `invoice=${invoice.number} totalCents=${this.#store.subtotal(invoice.id)}`);
    return this.#view(invoice);
  }

  void(actor: Actor, matterId: string, invoiceId: string, reason: string): InvoiceView {
    requireLegalStaff(actor);
    if (actor.role !== "attorney") throw new AccessDeniedError("voiding an invoice is attorney-only");
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#store.void(this.#requireReachable(actor, matterId, invoiceId).id, reason);
    this.#audit(actor, matterId, "invoice_voided", `invoice=${invoice.number} reason=${reason}`);
    return this.#view(invoice);
  }

  /** Records money received outside the app (check, cash, an existing card terminal). */
  recordPayment(
    actor: Actor,
    matterId: string,
    invoiceId: string,
    params: { amountCents: number; method: PaymentMethod; reference?: string },
  ): InvoiceView {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    if (params.method === "trust_application") {
      throw new InvoicingError("applying trust funds must go through payFromTrust so the trust ledger is updated too");
    }
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    const payment = this.#store.recordPayment({
      invoiceId: invoice.id,
      amountCents: params.amountCents,
      method: params.method,
      ...(params.reference ? { reference: params.reference } : {}),
      recordedBy: actor.id,
    });
    this.#audit(
      actor,
      matterId,
      "invoice_payment_recorded",
      `invoice=${invoice.number} amountCents=${payment.amountCents} method=${payment.method}`,
    );
    return this.#view(invoice);
  }

  /**
   * Charges a card/ACH through the configured processor, then records
   * the resulting payment. Only ever touches the *operating* side —
   * client funds already in trust are applied via `payFromTrust`, never
   * round-tripped through a processor, which is what keeps processor
   * fees off the trust account.
   */
  async chargePayment(
    actor: Actor,
    matterId: string,
    invoiceId: string,
    params: { amountCents: number; instrumentToken?: string },
  ): Promise<InvoiceView> {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    const result = await this.#processor.charge({
      amountCents: params.amountCents,
      description: `Invoice ${invoice.number}`,
      reference: invoice.number,
      ...(params.instrumentToken ? { instrumentToken: params.instrumentToken } : {}),
    });
    this.#store.recordPayment({
      invoiceId: invoice.id,
      amountCents: params.amountCents,
      method: "card",
      reference: result.processorRef,
      recordedBy: actor.id,
    });
    this.#audit(
      actor,
      matterId,
      "invoice_payment_charged",
      `invoice=${invoice.number} amountCents=${params.amountCents} processor=${this.#processor.name} ref=${result.processorRef}`,
    );
    return this.#view(invoice);
  }

  /**
   * Applies funds already held in trust to an invoice. Attorney-only:
   * moving client money to the firm is only permissible for fees
   * actually earned, and that determination is an attorney's.
   *
   * The trust withdrawal is attempted **first**. If the client's trust
   * balance can't cover it, `TrustLedger` throws and no payment is
   * recorded — the two records can't disagree about whether the money
   * moved.
   */
  payFromTrust(actor: Actor, matterId: string, invoiceId: string, amountCents: number): InvoiceView {
    requireLegalStaff(actor);
    if (actor.role !== "attorney") {
      throw new AccessDeniedError(
        "applying trust funds to an invoice is attorney-only — it moves client money to the firm and requires the fees to have been earned",
      );
    }
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);

    // Check the invoice side before touching trust, so a rejected payment
    // can't leave an orphaned withdrawal behind.
    const { balanceCents } = this.#store.totals(invoice.id);
    if (invoice.status === "draft") throw new InvoicingError("send the invoice before applying trust funds to it");
    if (invoice.status === "void") throw new InvoicingError("cannot apply funds to a voided invoice");
    if (amountCents > balanceCents) {
      throw new InvoicingError(`amount exceeds the ${balanceCents}-cent balance on ${invoice.number}`);
    }

    const trustEntry = this.#trust.record({
      matterId,
      type: "earned_fee_transfer",
      amountCents,
      description: `Applied to invoice ${invoice.number}`,
      reference: invoice.number,
      recordedBy: actor.id,
    });
    this.#store.recordPayment({
      invoiceId: invoice.id,
      amountCents,
      method: "trust_application",
      reference: trustEntry.id,
      recordedBy: actor.id,
    });
    this.#audit(
      actor,
      matterId,
      "invoice_paid_from_trust",
      `invoice=${invoice.number} amountCents=${amountCents} trustEntry=${trustEntry.id} trustBalanceAfterCents=${trustEntry.balanceAfterCents}`,
    );
    return this.#view(invoice);
  }

  /** Whether mail is wired up, so the panel can offer "Email to client" or say why it can't. */
  emailInfo(actor: Actor): { name: string; canSend: boolean; fromAddress: string } {
    requireLegalStaff(actor);
    return {
      name: this.#email?.name ?? "unconfigured",
      canSend: this.#email?.canSend ?? false,
      fromAddress: this.#email?.fromAddress ?? "",
    };
  }

  /**
   * The client-facing document, exactly as it would be emailed. Backs
   * the panel's preview so an attorney reads the real thing before
   * sending it — not an approximation of it.
   */
  preview(actor: Actor, matterId: string, invoiceId: string): RenderedInvoice & { suggestedTo: string | undefined } {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    return { ...this.#render(invoice), suggestedTo: this.#clientEmail(matterId) };
  }

  /**
   * Emails the invoice to the client, sending it first if it's still a
   * draft.
   *
   * **Ordering matters here.** The mail goes out *before* `send()` locks
   * the line items, so a transport failure leaves an editable draft
   * rather than an invoice permanently marked as issued that the client
   * never received — the same reasoning as `payFromTrust` attempting the
   * trust side first. The conditions `send()` would reject on are
   * checked up front so the two can't disagree about whether the invoice
   * was fit to issue.
   *
   * Attorney-only, because this *is* sending a bill to a client, which
   * is the supervisory act `send()` is already gated on.
   */
  async emailInvoice(actor: Actor, matterId: string, invoiceId: string, to?: string): Promise<InvoiceView> {
    requireLegalStaff(actor);
    if (actor.role !== "attorney") {
      throw new AccessDeniedError("emailing an invoice to a client is attorney-only — a paralegal can prepare the draft");
    }
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    if (!this.#email?.canSend) {
      throw new InvoicingError(
        "no email transport is configured — preview the invoice and send it from your own mail client instead",
      );
    }
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    if (invoice.status === "void") throw new InvoicingError(`invoice ${invoice.number} is void`);
    if (invoice.lineItems.length === 0) throw new InvoicingError("refusing to send an invoice with no line items");

    // A bad address surfaces as an InvoicingError (a 400) rather than an
    // unhandled 500 — this is user input, not an internal fault.
    const recipient = this.#resolveRecipient(matterId, to);
    // Rendered as *issued*, even though the status transition happens
    // below: the copy in the client's inbox must not say "draft — not
    // yet issued". Only the date is printed, so the sub-second gap
    // between this stamp and the one `send()` records is invisible.
    const asIssued = invoice.sentAt ? invoice : { ...invoice, sentAt: new Date().toISOString() };
    const params = this.#renderParams(asIssued);
    const rendered = renderInvoice(params);

    // The PDF is the copy the client files or forwards to their
    // accountant, so it is attached whenever a renderer is configured.
    // A failure to produce it aborts the send rather than quietly
    // mailing a bill without the document the message body refers to.
    const attachments = this.#pdf
      ? [
          {
            filename: invoicePdfFilename(invoice.number, params.matterTitle ?? invoice.matterId),
            contentType: "application/pdf",
            content: await this.#pdf.render(params),
          },
        ]
      : [];

    const result = await this.#email.send({
      to: recipient,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      ...(attachments.length ? { attachments } : {}),
    });

    // Only now is the invoice committed as issued.
    if (invoice.status === "draft") this.#store.send(invoice.id);
    this.#store.recordDelivery(invoice.id, {
      to: recipient,
      by: actor.id,
      ...(result.messageId ? { messageId: result.messageId } : {}),
    });
    this.#audit(
      actor,
      matterId,
      "invoice_emailed",
      `invoice=${invoice.number} to=${recipient} totalCents=${this.#store.subtotal(invoice.id)} messageId=${
        result.messageId ?? "none"
      }`,
    );
    return this.#view(invoice);
  }

  /**
   * The invoice as a PDF, for download or attachment. Same access shape
   * as `preview` — a paralegal preparing the bill needs to be able to
   * look at it; only an attorney can send it.
   */
  async renderPdf(
    actor: Actor,
    matterId: string,
    invoiceId: string,
  ): Promise<{ filename: string; data: Buffer }> {
    requireLegalStaff(actor);
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    if (!this.#pdf) throw new InvoicingError("PDF rendering is not configured on this server");
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    const params = this.#renderParams(invoice);
    return {
      filename: invoicePdfFilename(invoice.number, params.matterTitle ?? invoice.matterId),
      data: await this.#pdf.render(params),
    };
  }

  /**
   * Emails a payment reminder for an unpaid issued invoice.
   *
   * Attorney-only, like sending the bill: chasing a client for money is
   * a decision about the relationship, not a clerical act.
   *
   * Deliberately **not automated**. The infrastructure to run this on a
   * schedule exists — the receivables query and the mail transport are
   * both here — and it is left as a button on purpose. Automated dunning
   * mails a client who is disputing the bill, or who agreed terms with a
   * partner last week, or whose relative died; a firm's judgement about
   * when to chase is not a cron expression. What the software does
   * instead is make the decision easy to make well: show what's overdue,
   * show when this client was last chased, and send in one click.
   */
  async emailReminder(actor: Actor, matterId: string, invoiceId: string, to?: string): Promise<InvoiceView> {
    requireLegalStaff(actor);
    if (actor.role !== "attorney") {
      throw new AccessDeniedError("sending a payment reminder is attorney-only — it is a decision about the client relationship");
    }
    this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
    if (!this.#email?.canSend) {
      throw new InvoicingError(
        "no email transport is configured — preview the invoice and send a reminder from your own mail client instead",
      );
    }
    const invoice = this.#requireReachable(actor, matterId, invoiceId);
    if (invoice.status === "draft") throw new InvoicingError("send the invoice before reminding anyone about it");
    if (invoice.status === "void") throw new InvoicingError(`invoice ${invoice.number} is void`);

    const totals = this.#store.totals(invoice.id);
    // Chasing a client for money they don't owe is the single worst
    // outcome here, so it's refused outright rather than left to the UI.
    if (totals.balanceCents <= 0) {
      throw new InvoicingError(`invoice ${invoice.number} is paid in full — there is nothing to remind anyone about`);
    }

    const recipient = this.#resolveRecipient(matterId, to);
    const params = this.#renderParams(invoice);
    const rendered = renderReminder({ ...params, daysOverdue: this.#daysOverdue(invoice.dueDate) });

    const attachments = this.#pdf
      ? [
          {
            filename: invoicePdfFilename(invoice.number, params.matterTitle ?? invoice.matterId),
            contentType: "application/pdf",
            content: await this.#pdf.render(params),
          },
        ]
      : [];

    const result = await this.#email.send({
      to: recipient,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      ...(attachments.length ? { attachments } : {}),
    });

    this.#store.recordDelivery(invoice.id, {
      to: recipient,
      by: actor.id,
      kind: "reminder",
      ...(result.messageId ? { messageId: result.messageId } : {}),
    });
    this.#audit(
      actor,
      matterId,
      "invoice_reminder_sent",
      `invoice=${invoice.number} to=${recipient} balanceCents=${totals.balanceCents} daysOverdue=${this.#daysOverdue(invoice.dueDate)}`,
    );
    return this.#view(invoice);
  }

  #daysOverdue(dueDate: string | undefined, asOf: Date = new Date()): number {
    if (!dueDate) return 0;
    const today = todayIn(this.#firm.timeZone, asOf);
    return dueDate < today ? daysBetween(dueDate, today) : 0;
  }

  /** Shared by `emailInvoice` and `emailReminder` so both fail the same way on a bad or missing address. */
  #resolveRecipient(matterId: string, to?: string): string {
    try {
      return assertSafeEmailAddress(to ?? this.#clientEmail(matterId) ?? "");
    } catch (err) {
      throw new InvoicingError(
        to
          ? (err as Error).message
          : `no client email is on record for matter '${matterId}' — add one to the client party on the Conflicts panel, or type an address here`,
      );
    }
  }

  #clientEmail(matterId: string): string | undefined {
    return billingEmailFor(this.#matters?.get(matterId));
  }

  /**
   * Everything both renderers need. Shared deliberately: the plain-text
   * body, the HTML alternative and the PDF must agree to the cent, and
   * the only way to guarantee that is for them to be three views of one
   * set of numbers.
   */
  #renderParams(invoice: Invoice): RenderInvoiceParams {
    const matter = this.#matters?.get(invoice.matterId);
    const names: Record<string, string> = {};
    for (const line of invoice.lineItems) {
      if (!line.timekeeperId || names[line.timekeeperId]) continue;
      const user = this.#auth?.listUsers().find((u) => u.actorId === line.timekeeperId);
      if (user) names[line.timekeeperId] = user.displayName;
    }
    const clientName = matter?.parties.find((party) => party.role === "client")?.name;
    return {
      invoice,
      totals: this.#store.totals(invoice.id),
      payments: this.#store.paymentsFor(invoice.id),
      firm: this.#firm,
      timekeeperNames: names,
      ...(matter?.title ? { matterTitle: matter.title } : {}),
      ...(clientName ? { clientName } : {}),
    };
  }

  #render(invoice: Invoice): RenderedInvoice {
    return renderInvoice(this.#renderParams(invoice));
  }

  #view(invoice: Invoice): InvoiceView {
    return {
      ...invoice,
      lineItems: invoice.lineItems.map((l) => ({ ...l })),
      deliveries: invoice.deliveries.map((d) => ({ ...d })),
      totals: this.#store.totals(invoice.id),
      payments: this.#store.paymentsFor(invoice.id),
    };
  }

  /**
   * An invoice billing time in the high-sensitivity tier: a line marked
   * as repeating it, or one whose time entry is marked now (read live, so
   * marking time already on a bill takes the bill into the tier too). Its
   * lines say what that work was, so staff outside the tier don't get it
   * at all.
   */
  #isRestricted(invoice: Invoice): boolean {
    return billsRestrictedTime(invoice.lineItems, this.#billingHours);
  }

  /** The invoice for a staff member, through `authorize()` for the tier when it bills restricted time, so a refusal is on the record. */
  #requireReachable(actor: Actor, matterId: string, invoiceId: string): Invoice {
    const invoice = this.#requireOnMatter(matterId, invoiceId);
    if (this.#isRestricted(invoice)) this.#accessControl.authorize({ actor, matterId, category: "high_sensitivity" });
    return invoice;
  }

  /** Whether a listing shows this invoice to `actor`: left out, without a word, for anyone outside the tier. */
  #listable(actor: Actor, invoice: Invoice): boolean {
    return !this.#isRestricted(invoice) || this.#accessControl.permits(actor, invoice.matterId, "high_sensitivity");
  }

  #requireOnMatter(matterId: string, invoiceId: string): Invoice {
    const invoice = this.#store.get(invoiceId);
    if (!invoice || invoice.matterId !== matterId) {
      throw new InvoicingError(`no invoice '${invoiceId}' on matter '${matterId}'`);
    }
    return invoice;
  }

  /**
   * The same lookup `#requireOnMatter` does, plus refusing a still-draft
   * invoice — a client seeing a paralegal's in-progress guess before an
   * attorney has committed it is exactly the "not final" leak the review
   * gate exists to prevent everywhere else in this system.
   */
  #requireIssuedOnMatter(matterId: string, invoiceId: string): Invoice {
    const invoice = this.#requireOnMatter(matterId, invoiceId);
    if (invoice.status === "draft") {
      throw new InvoicingError(`no invoice '${invoiceId}' on matter '${matterId}'`);
    }
    return invoice;
  }

  #audit(actor: Actor, matterId: string, action: string, detail: string): void {
    this.#auditLog.append({ actor, matterId, action, detail });
  }

  /* ------------------------------------------------------------------ *
   * Client portal — read-only except for `createCheckoutSession` below,
   * and only ever the same document that was already emailed. Nothing
   * here can send, void, directly record, or edit an invoice; those
   * remain firm-side acts on `requireLegalStaff` methods above. A client
   * can only *initiate* a hosted Stripe Checkout session for an
   * invoice's own current balance — the resulting payment is recorded
   * exclusively by `recordCheckoutPayment`, reachable only by the
   * `"system"` role (Stripe's webhook, after signature verification),
   * never by the client directly. Gated through `AccessControl`'s
   * `client_portal` category rather than `billing_internal`, since that
   * category also reaches internal billing-hours detail a client-safe
   * view has not filtered.
   * ------------------------------------------------------------------ */

  #requireClient(actor: Actor): void {
    if (actor.role !== "client") {
      throw new AccessDeniedError(`this is the client-portal invoice view (got role '${actor.role}')`);
    }
  }

  /** Every non-draft invoice on a matter the client is granted — a void invoice still appears, so the record of it isn't silently erased. */
  listForClient(actor: Actor, matterId: string): InvoiceView[] {
    this.#requireClient(actor);
    this.#accessControl.authorize({ actor, matterId, category: "client_portal" });
    return this.#store
      .listByMatter(matterId)
      .filter((invoice) => invoice.status !== "draft")
      .map((invoice) => {
        // The tier is about who on staff reads a line. It's the firm's
        // own bookkeeping, not something the client's copy says.
        const view = this.#view(invoice);
        return { ...view, lineItems: view.lineItems.map(({ highSensitivity: _restricted, ...line }) => line) };
      });
  }

  /** The exact document that was emailed — see `preview()`'s staff-facing counterpart. */
  previewForClient(actor: Actor, matterId: string, invoiceId: string): RenderedInvoice {
    this.#requireClient(actor);
    this.#accessControl.authorize({ actor, matterId, category: "client_portal" });
    return this.#render(this.#requireIssuedOnMatter(matterId, invoiceId));
  }

  /** The exact PDF that was emailed — see `renderPdf()`'s staff-facing counterpart. */
  async renderPdfForClient(actor: Actor, matterId: string, invoiceId: string): Promise<{ filename: string; data: Buffer }> {
    this.#requireClient(actor);
    this.#accessControl.authorize({ actor, matterId, category: "client_portal" });
    if (!this.#pdf) throw new InvoicingError("PDF rendering is not configured on this server");
    const invoice = this.#requireIssuedOnMatter(matterId, invoiceId);
    const params = this.#renderParams(invoice);
    return {
      filename: invoicePdfFilename(invoice.number, params.matterTitle ?? invoice.matterId),
      data: await this.#pdf.render(params),
    };
  }

  /**
   * Creates a hosted Stripe Checkout session for an invoice's own
   * *current* balance — never the original total, so a partially paid
   * invoice can't be charged twice for the already-paid portion. The
   * session carries `matterId`/`invoiceId` as structured metadata (never
   * encoded in the description) so the webhook can reconcile it back to
   * exactly one invoice without guessing.
   */
  async createCheckoutSession(actor: Actor, matterId: string, invoiceId: string): Promise<{ url: string }> {
    this.#requireClient(actor);
    this.#accessControl.authorize({ actor, matterId, category: "client_portal" });
    if (!this.#checkout) throw new InvoicingError("online payment is not configured on this server");
    const invoice = this.#requireIssuedOnMatter(matterId, invoiceId);
    const { balanceCents } = this.#store.totals(invoice.id);
    if (balanceCents <= 0) throw new InvoicingError("this invoice has no balance due");
    const base = (this.#publicBaseUrl ?? "").replace(/\/+$/, "");
    const session = await this.#checkout.createSession({
      amountCents: balanceCents,
      description: `Invoice ${invoice.number}`,
      successUrl: `${base}/?invoicePaid=1&matterId=${encodeURIComponent(matterId)}`,
      cancelUrl: `${base}/?invoicePaymentCancelled=1&matterId=${encodeURIComponent(matterId)}`,
      metadata: { matterId, invoiceId: invoice.id },
    });
    this.#audit(
      actor,
      matterId,
      "invoice_checkout_session_created",
      `invoice=${invoice.number} sessionId=${session.id} amountCents=${balanceCents}`,
    );
    return { url: session.url };
  }

  /**
   * The one way a Checkout-initiated payment actually lands on the
   * invoice — reached only from the Stripe webhook route, only after
   * `verifyStripeSignature` has passed, with the `"system"` role as the
   * credential (the same role `confirmDeadline`'s `calendar_system`
   * source and `recordCalendarSync` already use for "a verified machine
   * event, not a human request").
   *
   * **Money Stripe took is never dropped.** What the invoice still owes is
   * recorded as a payment; anything beyond that — the client paid from
   * two tabs, a check was recorded while the payment page was open, the
   * invoice was voided or never existed — is kept as an
   * `UnappliedReceipt` for an attorney to refund. It used to be capped
   * away silently (or, for a voided invoice, the whole charge went
   * unrecorded), leaving client money in the firm's account that nothing
   * in Docket showed.
   *
   * Idempotent against a retried webhook: a session or payment intent
   * already accounted for, either way, is left alone.
   */
  recordCheckoutPayment(
    actor: Actor,
    event: StripeCheckoutCompletedEvent,
  ): { invoice: InvoiceView | undefined; unapplied: UnappliedReceipt | undefined } {
    if (actor.role !== "system") {
      throw new AccessDeniedError(`recording a Checkout payment requires the system credential (got role '${actor.role}')`);
    }
    const references = [event.paymentIntentId, event.sessionId].filter((r): r is string => Boolean(r));
    const found = this.#store.get(event.invoiceId);
    const invoice = found && found.matterId === event.matterId ? found : undefined;
    if (references.some((r) => this.#store.hasProcessorReference(r))) {
      return { invoice: invoice ? this.#view(invoice) : undefined, unapplied: undefined };
    }

    const keep = (amountCents: number, reason: UnappliedReason): UnappliedReceipt => {
      const receipt = this.#store.recordUnappliedReceipt({
        matterId: event.matterId,
        invoiceId: event.invoiceId,
        amountCents,
        receivedCents: event.amountTotalCents,
        reason,
        references,
      });
      this.#audit(
        actor,
        event.matterId,
        "online_payment_unapplied",
        `receipt=${receipt.id} invoice=${receipt.invoiceNumber ?? event.invoiceId} amountCents=${amountCents} ` +
          `receivedCents=${event.amountTotalCents} reason=${reason} (stripe checkout session=${event.sessionId})`,
      );
      return receipt;
    };

    if (!invoice) return { invoice: undefined, unapplied: keep(event.amountTotalCents, "invoice_missing") };
    if (invoice.status === "void") return { invoice: this.#view(invoice), unapplied: keep(event.amountTotalCents, "invoice_void") };

    const { balanceCents } = this.#store.totals(invoice.id);
    const applied = Math.min(event.amountTotalCents, Math.max(balanceCents, 0));
    if (applied > 0) {
      const payment = this.#store.recordPayment({
        invoiceId: invoice.id,
        amountCents: applied,
        method: event.method,
        reference: event.paymentIntentId ?? event.sessionId,
        recordedBy: actor.id,
      });
      this.#audit(
        actor,
        event.matterId,
        "invoice_payment_recorded",
        `invoice=${invoice.number} amountCents=${payment.amountCents} method=${event.method} (stripe checkout session=${event.sessionId})`,
      );
    }
    const excess = event.amountTotalCents - applied;
    const unapplied = excess > 0 ? keep(excess, applied > 0 ? "overpaid" : "nothing_owed") : undefined;
    return { invoice: this.#view(invoice), unapplied };
  }

  /**
   * Money received online that isn't on a bill, newest first — for the
   * Invoices panel's "needs a refund" card. Matter-scoped like
   * `listOutstanding()`: one the caller can't reach is silently left out.
   * `includeResolved` shows the ones already dealt with too.
   */
  listUnappliedReceipts(actor: Actor, options: { includeResolved?: boolean } = {}): UnappliedReceipt[] {
    requireLegalStaff(actor);
    const reachable = new Map<string, boolean>();
    const canReach = (matterId: string): boolean => {
      if (!reachable.has(matterId)) {
        try {
          this.#accessControl.authorize({ actor, matterId, category: "billing_internal" });
          reachable.set(matterId, true);
        } catch {
          reachable.set(matterId, false);
        }
      }
      return reachable.get(matterId)!;
    };
    return this.#store
      .unappliedReceipts()
      .filter((r) => (options.includeResolved || !r.resolvedAt) && canReach(r.matterId))
      .reverse();
  }

  /**
   * Records what was done with an unapplied receipt. Attorney-only: it
   * says what happened to client money, the same reason sending a refund
   * from trust is. Audited, and final — a second resolution is refused.
   */
  resolveUnappliedReceipt(actor: Actor, receiptId: string, resolution: string): UnappliedReceipt {
    if (actor.role !== "attorney") {
      throw new AccessDeniedError(`resolving money received online is attorney-only (got role '${actor.role}')`);
    }
    const receipt = this.#store.unappliedReceipts().find((r) => r.id === receiptId);
    if (!receipt) throw new InvoicingError(`no unapplied receipt '${receiptId}'`);
    this.#accessControl.authorize({ actor, matterId: receipt.matterId, category: "billing_internal" });
    const resolved = this.#store.resolveUnappliedReceipt(receiptId, { by: actor.id, resolution });
    this.#audit(
      actor,
      receipt.matterId,
      "online_payment_unapplied_resolved",
      `receipt=${receipt.id} amountCents=${receipt.amountCents} resolution=${resolved.resolution}`,
    );
    return resolved;
  }
}
