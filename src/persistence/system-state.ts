import { AuditLog, type AuditAnchorRecord, type AuditEntry } from "../core/audit.js";
import { UtilizationTracker, type UtilizationSnapshot } from "../core/utilization.js";
import { WorkProductStore } from "../core/work-product-store.js";
import type { WorkProductSnapshot } from "../core/review-gate.js";
import { DocumentStore, type CaseDocument } from "../core/document-store.js";
import { ResearchLibrary, type SavedReference } from "../core/research-library.js";
import { DeadlineTracker, type DeadlineCalculation } from "../core/deadline.js";
import { SchedulingService, type Appointment } from "../core/scheduling.js";
import { AuthService, type AuthSnapshot } from "../core/auth.js";
import { AccessControl, type ParalegalAssignment, type ClientMatterGrant } from "../core/access-control.js";
import { MessagingStore, type MessagingSnapshot } from "../core/messaging.js";
import { StaffScheduleStore, type StaffScheduleEntry } from "../core/staff-schedule.js";
import { BillingHoursStore, type BillingHoursEntry } from "../core/billing-hours.js";
import { LoginThrottle, type LoginThrottleSnapshot } from "../core/login-throttle.js";
import { MatterStore, type Matter } from "../core/matters.js";
import { TrustLedger, type TrustLedgerSnapshot } from "../core/trust-ledger.js";
import { InvoiceStore, type InvoiceSnapshot } from "../core/invoicing.js";
import { PayrollStore, type PayrollSnapshot } from "../core/payroll.js";
import { TimeClock, type TimeClockSnapshot } from "../core/time-clock.js";
import { ClientMessageStore, type ClientMessage } from "../core/client-messages.js";
import { CalendarConnectionStore, type CalendarConnection } from "../core/calendar-connections.js";
import { ESignatureStore, type SignatureEnvelope } from "../core/esignature.js";
import { BookingRequestStore, type BookingRequest } from "../core/booking-requests.js";
import { CallFollowUpStore, type CallFollowUp } from "../core/call-follow-ups.js";
import { OnCallRota, type OnCallShift } from "../core/on-call.js";
import type { FirmConfig } from "../config/firm-config.js";
import { fileStateStore, type StateStore } from "./state-store.js";

/**
 * Bundles the stateful core stores (audit log, utilization tracker,
 * work-product store, deadline tracker, scheduling service, auth) into
 * one persisted JSON document, read/written through a `StateStore` (see
 * `state-store.ts`) — file-backed by default, or a real database (see
 * `postgres-store.ts`) when one is configured. Either way this is a
 * single JSON blob, not a normalized schema — every domain object already
 * reduces to plain data via `toSnapshot()`/`fromSnapshot()`, so the
 * storage backend never needs to know what's inside it.
 */
export interface SystemStateSnapshot {
  version: 1;
  auditLog: AuditEntry[];
  /**
   * Locally recorded audit anchors. Deliberately *also* published
   * externally — a copy kept beside the log it vouches for proves
   * nothing on its own (see `core/audit-anchor.ts`); this copy exists so
   * the UI can show what was anchored and when.
   */
  auditAnchors?: AuditAnchorRecord[];
  utilization: UtilizationSnapshot;
  workProducts: WorkProductSnapshot[];
  /** Optional so state files saved before these fields existed still load. */
  deadlines?: DeadlineCalculation[];
  appointments?: Appointment[];
  /** User accounts, sessions ("remember me" survives a restart), and the calendar-integration system key. */
  auth?: AuthSnapshot;
  /** Paralegal-to-matter assignments (see core/access-control.ts) — without this they'd vanish on every restart. */
  paralegalAssignments?: ParalegalAssignment[];
  /** Client-account matter grants (see core/access-control.ts) — a separate key so a snapshot predating client accounts round-trips unchanged. */
  clientMatterAccess?: ClientMatterGrant[];
  /** Uploaded case documents (see core/document-store.ts), backing the Cases panel. */
  documents?: CaseDocument[];
  /** Saved statute/case-law references (see core/research-library.ts), backing the Research panel's "quick access" list. */
  savedReferences?: SavedReference[];
  /** Direct/group/announcement conversations and their messages (see core/messaging.ts), backing the Messages panel. */
  messaging?: MessagingSnapshot;
  /** Per-staff-member, per-date in-office/remote/out entries (see core/staff-schedule.ts), backing the Schedule panel's staff-availability view. */
  staffSchedule?: StaffScheduleEntry[];
  /** Billable-hours entries logged against a matter (see core/billing-hours.ts), backing the Billing panel. */
  billingHours?: BillingHoursEntry[];
  /** Recent failed-login counters (see core/login-throttle.ts) — persisted so a restart can't be used to clear a lockout. */
  loginThrottle?: LoginThrottleSnapshot;
  /** Matter records: client/adverse parties, status, responsible attorney (see core/matters.ts). The input to conflicts screening. */
  matters?: Matter[];
  /** Client trust (IOLTA) ledger entries (see core/trust-ledger.ts). Append-only; corrections are reversing entries. */
  trustLedger?: TrustLedgerSnapshot;
  /** Client invoices and payments received (see core/invoicing.ts). */
  invoices?: InvoiceSnapshot;
  /** Staff pay rates and worked hours (see core/payroll.ts) — what the firm pays its people, distinct from billable time. */
  payroll?: PayrollSnapshot;
  /** Clock in/out punches (see core/time-clock.ts) — the capture side of payroll. */
  timeClock?: TimeClockSnapshot;
  /** The per-matter client/firm message threads (see core/client-messages.ts), backing the My Matters and Cases panels' "Messages" cards. */
  clientMessages?: ClientMessage[];
  /** Who has connected their own Google Calendar (see core/calendar-connections.ts), backing the Security panel's calendar card. */
  calendarConnections?: CalendarConnection[];
  /** E-signature envelopes (see core/esignature.ts), backing the Signatures panel and the public signer-facing /api/sign/:token routes. */
  esignatures?: SignatureEnvelope[];
  /** Self-service booking requests from the public booking page (see core/booking-requests.ts). */
  bookingRequests?: BookingRequest[];
  callFollowUps?: CallFollowUp[];
  /** Who is on call for urgent calls, and when (see core/on-call.ts). */
  onCall?: OnCallShift[];
}

export interface SystemState {
  auditLog: AuditLog;
  auditAnchors: AuditAnchorRecord[];
  utilization: UtilizationTracker;
  workProductStore: WorkProductStore;
  deadlineTracker: DeadlineTracker;
  scheduling: SchedulingService;
  auth: AuthService;
  /** The canonical, persisted AccessControl instance — shared by DraftingService, AccountsService's matter-assignment feature, and (by default) SchedulingService. */
  accessControl: AccessControl;
  documentStore: DocumentStore;
  researchLibrary: ResearchLibrary;
  messaging: MessagingStore;
  staffSchedule: StaffScheduleStore;
  billingHours: BillingHoursStore;
  loginThrottle: LoginThrottle;
  matters: MatterStore;
  trustLedger: TrustLedger;
  invoices: InvoiceStore;
  payroll: PayrollStore;
  timeClock: TimeClock;
  clientMessages: ClientMessageStore;
  calendarConnections: CalendarConnectionStore;
  esignatures: ESignatureStore;
  bookingRequests: BookingRequestStore;
  callFollowUps: CallFollowUpStore;
  onCall: OnCallRota;
}

export interface LoadSystemStateOptions {
  firmConfig?: FirmConfig;
  /** Overrides the `AccessControl` `scheduling` is built with — mainly for tests that want an isolated instance. Production wiring defaults to the canonical, persisted one below, so paralegal/client grants apply to scheduling the same as everywhere else. */
  accessControl?: AccessControl;
}

function emptySnapshot(): SystemStateSnapshot {
  return {
    version: 1,
    auditLog: [],
    auditAnchors: [],
    utilization: { entries: [], nextId: 1 },
    workProducts: [],
    deadlines: [],
    appointments: [],
    auth: { users: [], sessions: [] },
    paralegalAssignments: [],
    clientMatterAccess: [],
    documents: [],
    savedReferences: [],
    messaging: { conversations: [], messages: [] },
    staffSchedule: [],
    billingHours: [],
    loginThrottle: { failures: [] },
    matters: [],
    trustLedger: { entries: [], nextId: 1 },
    invoices: { invoices: [], payments: [], nextInvoiceNumber: 1, nextId: 1 },
    payroll: { rates: [], workedHours: [], nextId: 1 },
    timeClock: { shifts: [], nextId: 1 },
    clientMessages: [],
    calendarConnections: [],
    esignatures: [],
    bookingRequests: [],
    callFollowUps: [],
    onCall: [],
  };
}

function resolveStore(source: string | StateStore): StateStore {
  return typeof source === "string" ? fileStateStore(source) : source;
}

export async function loadSystemState(source: string | StateStore, options?: LoadSystemStateOptions): Promise<SystemState> {
  const snapshot = await resolveStore(source).read<SystemStateSnapshot>(emptySnapshot());
  const auditLog = AuditLog.fromSnapshot(snapshot.auditLog);
  const utilization = UtilizationTracker.fromSnapshot(snapshot.utilization);
  const workProductStore = WorkProductStore.fromSnapshot(snapshot.workProducts, auditLog);
  const deadlineTracker = DeadlineTracker.fromSnapshot(snapshot.deadlines ?? []);
  const auth = AuthService.fromSnapshot(snapshot.auth ?? { users: [], sessions: [] });
  const accessControl = AccessControl.fromSnapshot(auditLog, snapshot.paralegalAssignments ?? [], snapshot.clientMatterAccess ?? []);
  // Built before `scheduling` specifically so it can be wired in below —
  // the same canonical, persisted instance every other service uses,
  // not a separate one that would miss real paralegal/client grants.
  const scheduling = SchedulingService.fromSnapshot(snapshot.appointments ?? [], { ...options, accessControl: options?.accessControl ?? accessControl });
  const documentStore = DocumentStore.fromSnapshot(snapshot.documents ?? []);
  const researchLibrary = ResearchLibrary.fromSnapshot(snapshot.savedReferences ?? []);
  const messaging = MessagingStore.fromSnapshot(snapshot.messaging ?? { conversations: [], messages: [] });
  const staffSchedule = StaffScheduleStore.fromSnapshot(snapshot.staffSchedule ?? []);
  const billingHours = BillingHoursStore.fromSnapshot(snapshot.billingHours ?? []);
  const loginThrottle = LoginThrottle.fromSnapshot(snapshot.loginThrottle ?? { failures: [] });
  const matters = MatterStore.fromSnapshot(snapshot.matters ?? []);
  const trustLedger = TrustLedger.fromSnapshot(snapshot.trustLedger ?? { entries: [], nextId: 1 });
  const invoices = InvoiceStore.fromSnapshot(
    snapshot.invoices ?? { invoices: [], payments: [], nextInvoiceNumber: 1, nextId: 1 },
  );
  const payroll = PayrollStore.fromSnapshot(snapshot.payroll ?? { rates: [], workedHours: [], nextId: 1 });
  const timeClock = TimeClock.fromSnapshot(snapshot.timeClock ?? { shifts: [], nextId: 1 });
  const clientMessages = ClientMessageStore.fromSnapshot(snapshot.clientMessages ?? []);
  const calendarConnections = CalendarConnectionStore.fromSnapshot(snapshot.calendarConnections ?? []);
  const esignatures = ESignatureStore.fromSnapshot(snapshot.esignatures ?? []);
  const bookingRequests = BookingRequestStore.fromSnapshot(snapshot.bookingRequests ?? []);
  const callFollowUps = CallFollowUpStore.fromSnapshot(snapshot.callFollowUps ?? []);
  const onCall = OnCallRota.fromSnapshot(snapshot.onCall ?? []);
  return {
    auditLog,
    auditAnchors: (snapshot.auditAnchors ?? []).map((a) => ({ ...a })),
    utilization,
    workProductStore,
    deadlineTracker,
    scheduling,
    auth,
    accessControl,
    documentStore,
    researchLibrary,
    messaging,
    staffSchedule,
    billingHours,
    loginThrottle,
    matters,
    trustLedger,
    invoices,
    payroll,
    timeClock,
    clientMessages,
    calendarConnections,
    esignatures,
    bookingRequests,
    callFollowUps,
    onCall,
  };
}

export async function saveSystemState(source: string | StateStore, state: SystemState): Promise<void> {
  const snapshot: SystemStateSnapshot = {
    version: 1,
    auditLog: state.auditLog.toSnapshot(),
    auditAnchors: state.auditAnchors.map((a) => ({ ...a })),
    utilization: state.utilization.toSnapshot(),
    workProducts: state.workProductStore.toSnapshot(),
    deadlines: state.deadlineTracker.toSnapshot(),
    appointments: state.scheduling.toSnapshot(),
    auth: state.auth.toSnapshot(),
    paralegalAssignments: state.accessControl.toSnapshot(),
    clientMatterAccess: state.accessControl.clientAccessSnapshot(),
    documents: state.documentStore.toSnapshot(),
    savedReferences: state.researchLibrary.toSnapshot(),
    messaging: state.messaging.toSnapshot(),
    staffSchedule: state.staffSchedule.toSnapshot(),
    billingHours: state.billingHours.toSnapshot(),
    loginThrottle: state.loginThrottle.toSnapshot(),
    matters: state.matters.toSnapshot(),
    trustLedger: state.trustLedger.toSnapshot(),
    invoices: state.invoices.toSnapshot(),
    payroll: state.payroll.toSnapshot(),
    timeClock: state.timeClock.toSnapshot(),
    clientMessages: state.clientMessages.toSnapshot(),
    calendarConnections: state.calendarConnections.toSnapshot(),
    esignatures: state.esignatures.toSnapshot(),
    bookingRequests: state.bookingRequests.toSnapshot(),
    callFollowUps: state.callFollowUps.toSnapshot(),
    onCall: state.onCall.toSnapshot(),
  };
  await resolveStore(source).write(snapshot);
}
