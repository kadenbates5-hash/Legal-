import { OnCallError } from "../core/on-call.js";
import type { OnCallService } from "./on-call-service.js";
import { MatterIdError } from "../core/matter-id.js";
import { TextTooLongError } from "../core/text-limits.js";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { AccessDeniedError, ReviewGateError, type Actor } from "../core/types.js";
import { AuthError, MfaRequiredError, type AuthService } from "../core/auth.js";
import { LoginThrottle } from "../core/login-throttle.js";
import type { AuditLog } from "../core/audit.js";
import type { DeadlineType } from "../core/deadline.js";
import { SchedulingError, type AppointmentType, type SchedulingService } from "../core/scheduling.js";
import { parseZonedInstant, zonedInstantProblem } from "../core/instant.js";
import { BookingRequestError } from "../core/booking-requests.js";
import type { CallFollowUpService } from "./call-follow-up-service.js";
import type { BookingService } from "./booking-service.js";
import type { ImportService } from "./import-service.js";
import type { CalendarExportService } from "./calendar-export-service.js";
import type { MatterTimelineService } from "./matter-timeline-service.js";
import { DataImportError } from "../core/data-import.js";
import { CsvError } from "../core/csv.js";
import { ReviewGateService } from "./review-service.js";
import type { IntakeDemoSessions } from "./intake-demo.js";
import type { AccountsService } from "./accounts-service.js";
import type { DraftingService } from "./drafting-service.js";
import { DEFAULT_MAX_UPLOAD_BYTES, type DocumentsService } from "./documents-service.js";
import type { CasesService } from "./cases-service.js";
import type { AuditService } from "./audit-service.js";
import type { ResearchService } from "./research-service.js";
import type { AssistantService } from "./assistant-service.js";
import { AssistantBusyError } from "../assistant/assistant-session.js";
import type { SpeechService } from "./speech-service.js";
import type { StaffService } from "./staff-service.js";
import type { MessagingService } from "./messaging-service.js";
import type { StaffScheduleService } from "./staff-schedule-service.js";
import type { StaffScheduleStatus } from "../core/staff-schedule.js";
import type { BillingHoursService } from "./billing-hours-service.js";
import type { PdfReportService } from "./pdf-report-service.js";
import type { MattersService } from "./matters-service.js";
import type { TrustService } from "./trust-service.js";
import type { ClientFileService } from "./client-file-service.js";
import type { InvoicingService } from "./invoicing-service.js";
import type { ClientPortalService } from "./client-portal-service.js";
import type { ClientMessagingService } from "./client-messaging-service.js";
import type { SearchService } from "./search-service.js";
import type { PayrollService } from "./payroll-service.js";
import type { AnalyticsService } from "./analytics-service.js";
import type { TimeClockService } from "./time-clock-service.js";
import { TimeClockError, type BucketKind } from "../core/time-clock.js";
import { InvoicingError, type LineItemSource, type PaymentMethod } from "../core/invoicing.js";
import { PayrollError } from "../core/payroll.js";
import { BillingHoursError } from "../core/billing-hours.js";
import { ClientMessageError } from "../core/client-messages.js";
import { TrustAccountingError, type TrustEntryType } from "../core/trust-ledger.js";
import { EsignatureError } from "../core/esignature.js";
import { ProtectiveOrderError } from "../core/protective-order.js";
import { HighSensitivityError } from "../core/high-sensitivity.js";
import type { ESignatureService } from "./esignature-service.js";
import { INTAKE_SCENARIOS } from "./intake-scenarios.js";
import { partyRoleFrom, type ClientCitizenship, type MatterStatus, type PartyRole } from "../core/matters.js";
import { MatterClosingError } from "./matters-service.js";
import type { VoiceCallSessions, VoiceLineReply } from "../receptionist/voice-call-sessions.js";
import type { AudioClipStore } from "../receptionist/audio-clip-store.js";
import { verifyTwilioSignature, twimlRespond, downloadTwilioRecording, isTwilioRecordingUrl } from "../integrations/twilio-voice.js";
import { CallFollowUpError, callerNumberFrom } from "../core/call-follow-ups.js";
import { verifyStripeSignature, parseCheckoutSessionCompletedEvent } from "../integrations/stripe-checkout.js";
import type { UserRole } from "../core/auth.js";
import type { EmailSender } from "../integrations/email-sender.js";
import { assertSafeEmailAddress } from "../integrations/email-sender.js";
import type { CalendarConnectionService } from "./calendar-connection-service.js";

/**
 * Attorney review-gate UI backend (§8 build order step 5): a small JSON API
 * over `ReviewGateService`, plus the static dashboard page in `public/`.
 * Deliberately dependency-free (Node's built-in `http`, no framework).
 *
 * Actor identity comes from a session cookie issued by `POST /api/login`
 * and validated against `AuthService` on every request — the earlier
 * `x-actor-id`/`x-actor-role` header stand-in is gone. There is no code
 * path to a valid `Actor` that doesn't go through a real login at least
 * once; "remember me" only extends how long that session lasts (see
 * `core/auth.ts`), it never skips authentication.
 *
 * The one exception is `x-system-api-key`: the calendar-integration
 * machine credential (§5's due-diligence item), which authenticates as
 * role `"system"` without a human session — see `handleDeadlineRequest`'s
 * `calendar_system`-source gating and `review-service.ts`.
 *
 * TLS itself is terminated upstream (a reverse proxy / load balancer), not
 * by this Node process — see `review-ui/start.ts`'s `TRUST_PROXY` env var.
 * When `trustProxy` is on, the session cookie gets the `Secure` flag
 * whenever the proxy reports the original request was HTTPS
 * (`X-Forwarded-Proto: https`); when it's off (the default — safe for
 * local `http://localhost` dev), the header is never trusted and the
 * cookie is never marked `Secure`, since an untrusted proxy could forge
 * that header to make a browser send the cookie over plain HTTP anyway.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_COOKIE_NAME = "session_token";

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie;
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    // Tolerant: a cookie Docket didn't set (a "promo=50%off" from another
    // app on the same domain) must not make every request a 400.
    if (key) out[key] = decodeSegment(value);
  }
  return out;
}

/**
 * Only meaningful when `trustProxy` is true — otherwise a request is never
 * considered secure, no matter what headers it carries, since believing
 * `X-Forwarded-Proto` from an untrusted network path would let anyone
 * forge "this was HTTPS" and get a `Secure` cookie set over plain HTTP.
 */
function isSecureRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if (!trustProxy) return false;
  const proto = firstHeader(req.headers["x-forwarded-proto"]);
  if (!proto) return false;
  return proto.split(",")[0]!.trim().toLowerCase() === "https";
}

/**
 * The client's address for throttling purposes. `X-Forwarded-For` is
 * client-controllable and only meaningful when something we trust
 * rewrote it, so it's honoured under exactly the same `trustProxy` flag
 * that gates `X-Forwarded-Proto` — otherwise an attacker would defeat
 * per-IP throttling by varying a header. Falls back to the socket
 * address, and to a fixed bucket if even that is unavailable (better to
 * over-group than to silently stop counting).
 */
function clientIpFor(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = firstHeader(req.headers["x-forwarded-for"]);
    const first = forwarded?.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function sessionCookieHeader(token: string, expiresAt: string, secure: boolean): string {
  const maxAgeSeconds = Math.max(0, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`;
}

/**
 * Resolves the caller's Actor. Checks the system API key first (the
 * calendar integration authenticates as a machine credential, not a human
 * session), then falls back to the session cookie. Throws AuthError if
 * neither is present/valid — callers must catch this and respond 401.
 */
function resolveActor(req: IncomingMessage, auth: AuthService, guard: SystemKeyGuard): Actor {
  const apiKey = firstHeader(req.headers["x-system-api-key"]);
  if (apiKey) {
    // A key already seen to work is a cheap check (see
    // `AuthService.verifySystemApiKey`). Any other value costs a blocking
    // scrypt, and this header needs no session to send, so wrong keys
    // are counted per address and refused before hashing once there
    // have been too many — the same treatment `/api/login` gives a
    // password. Checked after the cheap path, so a stranger hammering
    // from a shared address can't lock out the real integration.
    if (!auth.isRememberedSystemApiKey(apiKey)) {
      const keys = [LoginThrottle.systemKeyKey(guard.ip)];
      const decision = guard.throttle?.check(keys) ?? { allowed: true, retryAfterSeconds: 0 };
      if (!decision.allowed) {
        throw new TooManyAttemptsError(
          `too many wrong system API keys from this address — try again in ${decision.retryAfterSeconds} seconds`,
          decision.retryAfterSeconds,
        );
      }
      if (!auth.verifySystemApiKey(apiKey)) {
        guard.throttle?.recordFailure(keys);
        throw new AuthError("invalid system API key");
      }
      guard.throttle?.recordSuccess(keys);
    }
    return { id: "calendar-integration", role: "system" };
  }

  const token = parseCookies(req)[SESSION_COOKIE_NAME];
  const actor = auth.actorForToken(token);
  if (!actor) {
    throw new AuthError("authentication required");
  }
  return actor as Actor;
}

interface SystemKeyGuard {
  throttle: LoginThrottle | undefined;
  ip: string;
}

/** Refused before any check was made, because this address has failed too often. 429. */
export class TooManyAttemptsError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds: number,
  ) {
    super(message);
    this.name = "TooManyAttemptsError";
  }
}

export class RequestBodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestBodyTooLargeError";
  }
}

/**
 * Every request body is fully buffered in memory before it's parsed, so
 * without a ceiling a single POST can exhaust the process — and the
 * `DocumentsService` upload cap can't help, since it only runs *after*
 * the body has already been read. This is the real bound.
 *
 * The cap has to clear the largest legitimate request, which is a Cases
 * upload: base64 inflates bytes by 4/3, plus a small JSON envelope. See
 * `maxRequestBodyBytesFor` and `ReviewServerOptions.maxRequestBodyBytes`
 * — `start.ts` derives it from whatever per-file upload cap is
 * configured, so raising one raises the other. The default is derived
 * from `DocumentsService`'s own default rather than restated here, so the
 * two caps can't drift apart.
 */
export function maxRequestBodyBytesFor(maxUploadBytes: number): number {
  return Math.ceil((maxUploadBytes * 4) / 3) + 1024 * 1024;
}

const DEFAULT_MAX_REQUEST_BODY_BYTES = maxRequestBodyBytesFor(DEFAULT_MAX_UPLOAD_BYTES);

/**
 * The ceiling until a request has shown a session or the system key. The
 * full ceiling above exists for one thing — a signed-in person uploading
 * a document — but it used to apply from the first byte of every request,
 * so the routes that need no sign-in (login, password reset, the public
 * booking form, a signer's link, the Stripe and Twilio webhooks) each
 * buffered up to ~34 MB for anyone who asked, a few dozen requests from
 * running the process out of memory. None of them takes more than a few
 * kilobytes; 1 MB leaves room for the largest webhook payload.
 */
const UNAUTHENTICATED_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * Set once per request by `handleRequest`/`handleVoiceRequest`, so the
 * body readers can enforce the configured cap without threading it
 * through all ~20 route handlers. A `WeakMap` keeps this per-request and
 * per-server-instance (tests spin up several), with no monkey-patching
 * of `IncomingMessage`.
 */
const requestBodyLimits = new WeakMap<IncomingMessage, number>();

function bodyLimitFor(req: IncomingMessage): number {
  return requestBodyLimits.get(req) ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
}

/**
 * Rejects an oversized body on the declared `Content-Length` before a
 * single byte is buffered. `readBodyBuffer` still counts what actually
 * arrives, since the header is client-supplied and absent entirely on
 * chunked requests.
 */
function enforceContentLength(req: IncomingMessage, maxBytes: number): void {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new RequestBodyTooLargeError(`request body of ${declared} bytes exceeds the ${maxBytes}-byte limit`);
  }
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const maxBytes = bodyLimitFor(req);
  enforceContentLength(req, maxBytes);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > maxBytes) {
      throw new RequestBodyTooLargeError(`request body exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBodyBuffer(req);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error("invalid JSON body");
  }
  // Every route reads named fields off the body. `null` used to reach them
  // and come back as "Cannot read properties of null", and `[]` or `"x"`
  // was quietly read as an empty record (an untitled matter, say).
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** Twilio posts webhook bodies as `application/x-www-form-urlencoded`, not JSON. */
async function readFormBody(req: IncomingMessage): Promise<Record<string, string>> {
  const params = new URLSearchParams((await readBodyBuffer(req)).toString("utf8"));
  return Object.fromEntries(params.entries());
}

function sendXml(res: ServerResponse, status: number, xml: string): void {
  res.writeHead(status, { "Content-Type": "text/xml; charset=utf-8", ...SECURITY_HEADERS });
  res.end(xml);
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...extraHeaders });
  res.end(payload);
}

/**
 * A binary download. Kept separate from `sendJson` because an invoice
 * PDF is the one response in this API that isn't JSON — and because
 * `Content-Disposition` has to carry a filename that came from a matter
 * title, so it is quoted and stripped of anything that could terminate
 * the header.
 */
function sendBinary(
  res: ServerResponse,
  contentType: string,
  filename: string,
  data: Buffer,
  disposition: "attachment" | "inline" = "attachment",
): void {
  const safe = filename.replace(/[\r\n"\\]/g, "").slice(0, 120) || "download";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": String(data.byteLength),
    "Content-Disposition": `${disposition}; filename="${safe}"`,
    ...SECURITY_HEADERS,
  });
  res.end(data);
}

/**
 * A route's path segments after `prefix`, each percent-decoded. The
 * dashboard puts every id into a URL with `encodeURIComponent`, so the
 * server has to decode it back before keying on it: otherwise a matter
 * typed as "Ruiz 2026" was stored as "Ruiz%202026" by every route that
 * takes its id from the path, a different matter from the "Ruiz 2026"
 * that routes taking it from a JSON body store — and the Cases panel,
 * encoding the stored id again, couldn't open either. Split before
 * decoding, so an id containing an encoded "/" stays one segment. A
 * malformed escape is kept as written; it can't name anything that exists.
 */
function pathSegments(url: URL, prefix: RegExp): string[] {
  return url.pathname
    .replace(prefix, "")
    .split("/")
    .filter(Boolean)
    .map(decodeSegment);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * An appointment time from a request body. `new Date(text)` read a time
 * without a zone in the server's own zone, so an API caller or the
 * assistant asking for "2026-11-26T10:00" booked 10am UTC — 5am in New
 * York. The dashboard always sends a zoned instant.
 */
function appointmentInstant(value: unknown, field: string): Date {
  const instant = parseZonedInstant(value);
  if (!instant) throw new SchedulingError(zonedInstantProblem(field, value), "invalid");
  return instant;
}

/**
 * A mark just put on a file or draft holds every request for signature
 * still out from it (see `envelopeSourceMarks`). The response says how
 * many, so whoever marked it knows an attorney has some to void.
 */
function withHeldSignatureRequests<T extends object>(
  result: T,
  esignature: ESignatureService | undefined,
  matterId: string,
  sourceKind: "document" | "work_product",
  sourceId: string,
): T & { signatureRequestsOnHold?: number } {
  const held = esignature?.pendingFromSource(matterId, sourceKind, sourceId) ?? 0;
  return held > 0 ? { ...result, signatureRequestsOnHold: held } : result;
}

function errorStatus(err: unknown): number {
  if (err instanceof RequestBodyTooLargeError) return 413;
  // Too much text for one box (core/text-limits.ts): malformed input, whichever service refused it.
  if (err instanceof TextTooLongError) return 400;
  // A matter ID that can't be one (core/matter-id.ts): empty, too long, or with a line break in it.
  if (err instanceof MatterIdError) return 400;
  if (err instanceof TooManyAttemptsError) return 429;
  if (err instanceof AuthError) {
    // The error says what kind it is. Only a real sign-in failure is a
    // 401, because the dashboard answers every 401 by sending the browser
    // to the sign-in page — a mistyped two-factor code or a blank field
    // from someone already signed in must be an inline error instead
    // (see AuthErrorKind). A wrong *current* password is "forbidden": the
    // session is fine, the proof offered for this one action wasn't.
    return { unauthenticated: 401, invalid: 400, forbidden: 403, conflict: 409, not_found: 404, unavailable: 404 }[err.kind];
  }
  if (err instanceof AccessDeniedError) return 403;
  // An overdraw or a double-reversal is a conflict with the ledger's current
  // state, not a malformed request — 409 says "the world says no", not "you typed it wrong".
  if (err instanceof InvoicingError) {
    if (err.message.startsWith("no invoice") || err.message.startsWith("no unapplied receipt")) return 404;
    // "can't edit a sent invoice", "exceeds the balance", "already sent" are all
    // conflicts with the invoice's current state rather than malformed input.
    return /must be|is required|needs a|does not look like/.test(err.message) ? 400 : 409;
  }
  if (err instanceof MatterClosingError) return 409;
  if (err instanceof ProtectiveOrderError) return 409;
  if (err instanceof HighSensitivityError) return 409;
  if (err instanceof AssistantBusyError) return 409;
  if (err instanceof PayrollError) return 400;
  // "This time is billed on an invoice" is the record saying no.
  if (err instanceof BillingHoursError) return err.kind === "conflict" ? 409 : 404;
  if (err instanceof ClientMessageError) return 404;
  if (err instanceof OnCallError) return { invalid: 400, not_found: 404, conflict: 409 }[err.kind];
  if (err instanceof TimeClockError) {
    // The error says which it is; "already clocked in" / "already posted"
    // are conflicts with the clock's current state, not malformed input.
    return { invalid: 400, not_found: 404, conflict: 409 }[err.kind];
  }
  if (err instanceof TrustAccountingError) {
    if (err.message.startsWith("no trust entry")) return 404;
    return err.kind === "invalid" ? 400 : 409;
  }
  if (err instanceof ReviewGateError) return 409;
  if (err instanceof Error && err.message.startsWith("no work product")) return 404;
  if (err instanceof Error && err.message.startsWith("no intake demo session")) return 404;
  if (err instanceof Error && err.message.startsWith("no user")) return 404;
  if (err instanceof Error && err.message.startsWith("no document")) return 404;
  if (err instanceof Error && err.message.startsWith("no matter")) return 404;
  if (err instanceof Error && err.message === "invoicing is not configured on this server") return 404;
  if (err instanceof Error && err.message.startsWith("no trust entry")) return 404;
  if (err instanceof Error && err.message.startsWith("no worked-hours entry")) return 404;
  if (err instanceof Error && err.message.startsWith("no saved reference")) return 404;
  if (err instanceof Error && err.message.startsWith("no assistant session")) return 404;
  if (err instanceof Error && err.message.startsWith("cannot disable")) return 409;
  if (err instanceof Error && err.message.startsWith("matter assignment only applies")) return 400;
  if (err instanceof Error && err.message.startsWith("matter access only applies")) return 400;
  if (err instanceof SchedulingError) {
    if (err.message.startsWith("no appointment")) return 404;
    return err.kind === "invalid" ? 400 : 409;
  }
  if (err instanceof CallFollowUpError) return { invalid: 400, not_found: 404, conflict: 409 }[err.kind];
  if (err instanceof BookingRequestError) {
    return { invalid: 400, not_found: 404, conflict: 409, busy: 429 }[err.kind];
  }
  // A stale import means the records moved on since the preview — the
  // world says no, so 409; everything else about an import is the file.
  if (err instanceof DataImportError) return err.kind === "stale" ? 409 : 400;
  if (err instanceof CsvError) return 400;
  if (err instanceof EsignatureError) {
    if (
      err.message.startsWith("no signature envelope") ||
      err.message.startsWith("no document") ||
      err.message.startsWith("no draft") ||
      err.message.startsWith("no signer") ||
      err.message.startsWith("this signing link")
    ) {
      return 404;
    }
    // "must be released first", "no longer open for signing", and
    // "already signed/declined"/"not yet fully signed" are all conflicts
    // with the envelope's current state, not malformed input.
    return /is required|not a PDF|type your name|needs a name|needs at least one|at most \d+ characters|couldn't be opened as a PDF/.test(err.message) ? 400 : 409;
  }
  return 400;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

/**
 * Sent on every response. The dashboard's CSS and JS live in real files
 * rather than inline blocks specifically so `script-src 'self'` can be
 * strict here — an inline-script allowance would make the policy little
 * more than decoration, and this is the layer that would contain an XSS
 * bug that slipped past output escaping.
 *
 * `frame-ancestors 'none'` (plus the legacy `X-Frame-Options`) is the
 * clickjacking defense that matters most for this app: the Review Queue
 * has one-click approve/release buttons that release privileged work
 * product, which is exactly what a framed overlay attack would target.
 * `data:` is allowed for images only, since documents download as data
 * URIs.
 */
const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    // Synthesized speech is fetched, then played from a blob: URL the page
    // itself created. Without this, media falls back to default-src 'self',
    // which blob: doesn't satisfy, and every Listen button stays silent.
    "media-src 'self' blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};

/** Static assets other than the dashboard itself are always servable (the login page has to be reachable while logged out). */
async function serveStatic(res: ServerResponse, requestPath: string): Promise<void> {
  const relative = requestPath === "/" ? "index.html" : requestPath.slice(1);
  const resolved = path.normalize(path.join(PUBLIC_DIR, relative));
  // The separator matters: a bare `startsWith(PUBLIC_DIR)` would also accept
  // a sibling directory whose name merely begins with it (`.../public-x`),
  // which `../public-x/secret` would reach.
  if (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }
  try {
    const content = await readFile(resolved);
    const ext = path.extname(resolved);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream", ...SECURITY_HEADERS });
    res.end(content);
  } catch {
    sendJson(res, 404, { error: "not found" });
  }
}

/**
 * `onMutated` fires after any successful state-changing request (approve,
 * reject, request-revision, release, clear-flag, appointment booking/
 * changes, login, logout) — a persistence layer can hook this to save
 * after every mutation without this file knowing anything about how or
 * where state is persisted. See `review-ui/start.ts` for the file-backed
 * wiring. `scheduling` is optional — omit it and `/api/appointments*`
 * 404s.
 */
export interface TwilioVoiceConfig {
  accountSid: string;
  authToken: string;
  /** The externally reachable base URL Twilio calls back to and fetches `<Play>` audio from (e.g. https://docket.example.com) — no trailing slash. */
  publicBaseUrl: string;
  /**
   * The firm's number (E.164) a handoff is put through to — an emergency,
   * a crisis, or anything else the receptionist hands to a person. Without
   * one the caller is told someone will call back, and the call is written
   * down (`TWILIO_TRANSFER_NUMBER`).
   */
  transferNumber?: string;
}

/**
 * Self-service "forgot password" (see `/api/forgot-password` and
 * `/api/reset-password/confirm` below). A plain config object rather
 * than its own service class — same shape as `TwilioVoiceConfig` —
 * since the logic itself is a handful of lines over `AuthService`
 * methods that already do the real work (`requestPasswordReset`/
 * `resetPasswordWithToken`); this is just the vendor-specific bit
 * (where the email goes, what link to put in it).
 */
export interface PasswordResetConfig {
  email: EmailSender;
  /** The externally reachable base URL the reset link points at (e.g. https://docket.example.com) — no trailing slash. */
  baseUrl: string;
  firmName?: string;
}

/** Stripe's webhook signing secret (`whsec_...`, from the Stripe dashboard) — the entire auth story for `POST /api/stripe/webhook`, same role `TwilioVoiceConfig.authToken` plays for the Twilio webhooks. */
export interface StripeWebhookConfig {
  webhookSecret: string;
}

/**
 * `onMutated`/`scheduling`/etc. as an options object rather than a long
 * positional parameter list — this grew past a dozen optional pieces
 * (each gating a `/api/*` surface to 404 when absent) and a positional
 * list that long had already caused real bugs: inserting a new parameter
 * shifted every later positional argument in existing call sites without
 * a type error, since they're all optional. A single object makes an
 * omitted or misplaced piece a missing/misspelled key, not a silent
 * off-by-one.
 */
export interface ReviewServerOptions {
  onMutated?: () => void;
  scheduling?: SchedulingService;
  intake?: IntakeDemoSessions;
  accounts?: AccountsService;
  drafting?: DraftingService;
  documents?: DocumentsService;
  cases?: CasesService;
  audit?: AuditService;
  research?: ResearchService;
  assistant?: AssistantService;
  staff?: StaffService;
  messaging?: MessagingService;
  staffSchedule?: StaffScheduleService;
  /** Enables `/api/on-call` (who is on call for urgent calls; see core/on-call.ts). Absent means 404. */
  onCall?: OnCallService;
  billingHours?: BillingHoursService;
  pdfReports?: PdfReportService;
  matters?: MattersService;
  trust?: TrustService;
  clientFile?: ClientFileService;
  invoicing?: InvoicingService;
  clientPortal?: ClientPortalService;
  clientMessaging?: ClientMessagingService;
  search?: SearchService;
  payroll?: PayrollService;
  timeClock?: TimeClockService;
  analytics?: AnalyticsService;
  /** Enables `/api/esignature/*` (staff) and the public `/api/sign/:token*` routes (the signer, no Docket session). Absent means both 404, same "absent config means the surface doesn't exist" pattern as everything else optional here. */
  esignature?: ESignatureService;
  /** Enables the public booking page's `/api/public/booking/*` routes (no session) and staff `/api/booking-requests*`. Absent means both 404. */
  booking?: BookingService;
  /** Calls on the phone line that ended needing a person (`/api/call-follow-ups*`). Absent means 404. */
  callFollowUps?: CallFollowUpService;
  /** Enables `/api/import/*` (the attorney-only Import panel). Absent means 404. */
  dataImport?: ImportService;
  /** Enables `GET /api/calendar/export.ics` (deadlines and appointments as a calendar file). Absent means 404. */
  calendarExport?: CalendarExportService;
  /** Enables `GET /api/cases/:matterId/timeline` (one matter's history across every panel). Absent means 404. */
  matterTimeline?: MatterTimelineService;
  /** Hard ceiling on any buffered request body — see `maxRequestBodyBytesFor`. Defaults to what a 25 MB upload needs. */
  maxRequestBodyBytes?: number;
  /** Brute-force protection for `POST /api/login`. Absent = unthrottled (tests that don't care); `start.ts` always supplies one. */
  loginThrottle?: LoginThrottle;
  /** Records login success/failure/lockout. The same log the Audit Log panel reads. */
  auditLog?: AuditLog;
  /** Real-call telephony voice channel (see `receptionist/voice-call-sessions.ts`) — `voiceCalls`/`audioClips`/`twilio` must all be set together for `/api/voice/*` to be configured. */
  voiceCalls?: VoiceCallSessions;
  audioClips?: AudioClipStore;
  twilio?: TwilioVoiceConfig;
  /** Powers the dashboard's "Listen" buttons (a draft's content, a chat message, a Live Intake Demo script reply) — a second, much lower-stakes consumer of the same TextToSpeech seam the real voice channel uses. Absent means those buttons 404, same "absent config means the surface doesn't exist" pattern as everything else optional here. */
  speech?: SpeechService;
  /** Absent means `/api/forgot-password` tells the requester self-service reset isn't set up, rather than silently failing — see `handleForgotPassword`. */
  passwordReset?: PasswordResetConfig;
  calendarConnection?: CalendarConnectionService;
  /** Enables `POST /api/stripe/webhook` — absent means that route 404s, same "absent config means the surface doesn't exist" pattern as every other optional integration. Requires `invoicing` to also be set, since the webhook's only job is calling `invoicing.recordCheckoutPayment`. */
  stripeWebhook?: StripeWebhookConfig;
  /** See the module doc comment above — off by default, only enable behind a real TLS-terminating proxy. */
  trustProxy?: boolean;
  /** Names the firm inside an authenticator app's entry (`otpauth://` issuer). Cosmetic; falls back to "Docket". */
  firmName?: string;
  /**
   * Roles that must have a second factor enrolled before reaching
   * anything beyond `/api/me`, `/api/mfa/*`, `/api/logout`, and
   * `/api/change-password`. Absent (the default) means MFA stays
   * opt-in for everyone — see `MFA_SETUP_ALLOWED_PATHS` below for what
   * "enrolling" itself still has to reach while blocked.
   *
   * Deliberately never blocks *login* — only what a session can do
   * afterward. Refusing the password step itself would mean the only
   * way back in for someone who lost their phone is an attorney's
   * `resetMfa`, and that path requires an attorney to already be able
   * to log in and act. This way the account can always sign in and is
   * routed straight to enrolling, with no one else's help needed
   * unless they've also lost their recovery codes.
   */
  mfaRequiredRoles?: ReadonlySet<UserRole>;
}

/**
 * The only routes an account under a firm-wide MFA requirement can
 * reach before it has enrolled: checking/starting/confirming a factor,
 * signing out, and fixing a password that needs changing first (an
 * attorney-reset password shouldn't have to wait on MFA setup to be
 * replaced). Everything else in `/api/*` is refused with a clear reason
 * rather than a generic 403, so the dashboard can say exactly what to
 * do next instead of just failing.
 */
const MFA_SETUP_ALLOWED_PATHS: readonly string[] = ["/api/me", "/api/mfa", "/api/webauthn", "/api/logout", "/api/change-password"];

/** A passkey satisfies the firm-wide policy exactly as TOTP does — both are "a second factor is enrolled," and the policy doesn't care which. */
function needsMfaSetup(
  user: { mfa?: unknown; passkeys?: unknown[]; role: UserRole } | undefined,
  mfaRequiredRoles: ReadonlySet<UserRole> | undefined,
): boolean {
  return !!user && !!mfaRequiredRoles?.has(user.role) && user.mfa === undefined && (user.passkeys?.length ?? 0) === 0;
}

export function createReviewServer(service: ReviewGateService, auth: AuthService, options?: ReviewServerOptions): Server {
  return createServer((req, res) => {
    // Last-resort guard: `handleRequest` catches per-route errors itself, but
    // the paths that run before its try block (the Twilio webhook body read,
    // URL parsing) would otherwise reject with nothing attached — and an
    // unhandled rejection terminates the process on modern Node. A request
    // that fails in an unexpected place should fail that one request.
    void handleRequest(service, auth, req, res, options ?? {}).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
      } else {
        res.end();
      }
    });
  });
}

async function handleRequest(
  service: ReviewGateService,
  auth: AuthService,
  req: IncomingMessage,
  res: ServerResponse,
  options: ReviewServerOptions,
): Promise<void> {
  const {
    onMutated,
    scheduling,
    intake,
    accounts,
    drafting,
    documents,
    cases,
    audit,
    research,
    assistant,
    staff,
    messaging,
    staffSchedule,
    onCall,
    billingHours,
    pdfReports,
    matters,
    trust,
    clientFile,
    invoicing,
    clientPortal,
    clientMessaging,
    search,
    payroll,
    timeClock,
    analytics,
    esignature,
    booking,
    callFollowUps,
    dataImport,
    calendarExport,
    matterTimeline,
    voiceCalls,
    audioClips,
    twilio,
    speech,
    passwordReset,
    calendarConnection,
    stripeWebhook,
    trustProxy = false,
    maxRequestBodyBytes = DEFAULT_MAX_REQUEST_BODY_BYTES,
    loginThrottle,
    auditLog,
    firmName,
    mfaRequiredRoles,
  } = options;
  // Bound every buffered body for this request before any route runs — see
  // `readBodyBuffer`. Small until the caller is identified (see
  // UNAUTHENTICATED_BODY_LIMIT_BYTES); raised once `resolveActor` succeeds.
  requestBodyLimits.set(req, Math.min(maxRequestBodyBytes, UNAUTHENTICATED_BODY_LIMIT_BYTES));
  const url = new URL(req.url ?? "/", "http://localhost");
  const systemKeyGuard: SystemKeyGuard = { throttle: loginThrottle, ip: clientIpFor(req, trustProxy) };

  if (url.pathname.startsWith("/api/voice/")) {
    await handleVoiceRequest({ voiceCalls, audioClips, twilio }, req, res, url);
    // A call's turns write to the audit log (every escalation) and may
    // write a call to return. None of that was saved until some later
    // request changed something, so a restart in between lost the record
    // of an emergency call. A webhook is a mutation like any other.
    if (req.method === "POST") onMutated?.();
    return;
  }

  /**
   * Public, unauthenticated — Stripe calls this directly, not through a
   * Docket session, same bucket as the Twilio webhooks above.
   * `verifyStripeSignature` against the raw body bytes (never the
   * re-parsed-and-re-serialized JSON, which wouldn't byte-for-byte match
   * what Stripe signed) is the entire auth story here.
   */
  if (url.pathname === "/api/stripe/webhook" && req.method === "POST") {
    if (!stripeWebhook || !invoicing) {
      sendJson(res, 404, { error: "Stripe payments are not configured on this server" });
      return;
    }
    const rawBody = (await readBodyBuffer(req)).toString("utf8");
    const signature = req.headers["stripe-signature"];
    if (!verifyStripeSignature(rawBody, typeof signature === "string" ? signature : undefined, stripeWebhook.webhookSecret)) {
      sendJson(res, 400, { error: "invalid Stripe signature" });
      return;
    }
    const event = parseCheckoutSessionCompletedEvent(rawBody);
    if (event) {
      try {
        invoicing.recordCheckoutPayment({ id: "system", role: "system" }, event);
        onMutated?.();
      } catch (err) {
        // A voided or unknown invoice no longer lands here — that money is
        // kept as an unapplied receipt — so this is for the truly
        // unexpected. Stripe retries on a non-2xx, and retrying a bad event
        // forever accomplishes nothing; logged so it doesn't vanish.
        console.error("stripe webhook: failed to record checkout payment:", err instanceof Error ? err.message : err);
      }
    }
    sendJson(res, 200, { received: true });
    return;
  }

  if (url.pathname === "/api/login" && req.method === "POST") {
    await handleLogin(auth, req, res, { throttle: loginThrottle, auditLog }, onMutated, trustProxy);
    return;
  }

  /**
   * The passkey half of login — same unauthenticated bucket as
   * `/api/login` itself, and the same throttle keys/accounting, since
   * `beginPasskeyLogin` re-proves the password exactly like `login()`
   * does and a wrong one here is just as much a guessing attempt. `begin`
   * returns the WebAuthn challenge for `navigator.credentials.get()`;
   * `complete` takes the browser's assertion and, on success, issues a
   * session the same way a successful `/api/login` does.
   */
  if (url.pathname === "/api/login/passkey/begin" && req.method === "POST") {
    const ip = clientIpFor(req, trustProxy);
    try {
      const body = await readJsonBody(req);
      const username = String(body["username"] ?? "");
      const password = String(body["password"] ?? "");
      const keys = [LoginThrottle.usernameKey(username), LoginThrottle.ipKey(ip)];
      const decision = loginThrottle?.check(keys) ?? { allowed: true, retryAfterSeconds: 0 };
      if (!decision.allowed) {
        sendJson(res, 429, { error: `too many failed login attempts — try again in ${decision.retryAfterSeconds} seconds` }, { "Retry-After": String(decision.retryAfterSeconds) });
        return;
      }
      try {
        const options = await auth.beginPasskeyLogin(username, password);
        sendJson(res, 200, options);
      } catch (err) {
        if (err instanceof AuthError) {
          loginThrottle?.recordFailure(keys);
          auditLog?.append({ actor: { id: username || "unknown", role: "anonymous" }, matterId: undefined, action: "login_failed", detail: `ip=${ip} passkey-begin` });
        }
        throw err;
      }
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "invalid request" });
    }
    return;
  }

  if (url.pathname === "/api/login/passkey/complete" && req.method === "POST") {
    const ip = clientIpFor(req, trustProxy);
    let username = "";
    try {
      const body = await readJsonBody(req);
      username = String(body["username"] ?? "");
      const remember = body["remember"] === true;
      const keys = [LoginThrottle.usernameKey(username), LoginThrottle.ipKey(ip)];
      try {
        const session = await auth.completePasskeyLogin(username, body["response"], remember);
        const user = auth.userForToken(session.token);
        loginThrottle?.recordSuccess(keys);
        auditLog?.append({ actor: { id: user?.actorId ?? username, role: user?.role ?? "anonymous" }, matterId: undefined, action: "login_succeeded", detail: `ip=${ip} via=passkey` });
        sendJson(
          res,
          200,
          { id: user?.actorId, role: user?.role, username: user?.username },
          { "Set-Cookie": sessionCookieHeader(session.token, session.expiresAt, isSecureRequest(req, trustProxy)) },
        );
      } catch (err) {
        if (err instanceof AuthError) {
          loginThrottle?.recordFailure(keys);
          auditLog?.append({ actor: { id: username || "unknown", role: "anonymous" }, matterId: undefined, action: "login_failed", detail: `ip=${ip} passkey-complete` });
        }
        throw err;
      }
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "invalid request" });
    }
    return;
  }

  /**
   * Self-service "forgot password" — step one. Public, unauthenticated,
   * same bucket as `/api/login` itself. Always responds with the exact
   * same message whether or not the username exists or has an email on
   * file, same no-enumeration reasoning `handleLogin` already follows —
   * the distinction is something `AuthService.requestPasswordReset()`
   * itself knows, not something this route is allowed to leak.
   */
  if (url.pathname === "/api/forgot-password" && req.method === "POST") {
    const body = await readJsonBody(req);
    const username = String(body["username"] ?? "");
    const GENERIC_MESSAGE = "If that account exists and has an email on file, a password reset link has been sent.";
    if (!passwordReset) {
      sendJson(res, 200, { message: "Self-service password reset isn't set up for this firm — ask an attorney to reset your password instead." });
      return;
    }
    const result = auth.requestPasswordReset(username);
    if (result?.user.email) {
      const link = `${passwordReset.baseUrl}/reset-password.html?token=${encodeURIComponent(result.token)}`;
      const firmName = passwordReset.firmName ?? "Docket";
      auditLog?.append({
        actor: { id: result.user.actorId, role: "anonymous" },
        matterId: undefined,
        action: "password_reset_requested",
        detail: `user=${result.user.id} username=${result.user.username}`,
      });
      // Sent after the reply, not before it. Waiting on the mail server
      // made a real account with an email answer a second or more later
      // than any other username, which told whoever was asking exactly
      // which usernames exist — the thing the identical message is for.
      const userId = result.user.id;
      void Promise.resolve()
        .then(() =>
          passwordReset.email.send({
            to: assertSafeEmailAddress(result.user.email!),
            subject: `${firmName} password reset`,
            text: [
              "Hello,",
              "",
              `A password reset was requested for your ${firmName} account.`,
              "",
              `${link}`,
              "",
              "This link expires in an hour and can only be used once. If you didn't request this, you can ignore this message — your password hasn't changed.",
            ].join("\n"),
          }),
        )
        .catch((err: unknown) => {
          // The link was already issued — not sending the email isn't a
          // reason to invent a different response, but it is worth a
          // loud server-side log, since the account holder now thinks
          // one is coming.
          console.error(`password reset email failed for user ${userId}:`, err);
        });
    }
    sendJson(res, 200, { message: GENERIC_MESSAGE });
    onMutated?.();
    return;
  }

  /**
   * Step two: redeems the token from the emailed link. Public — the
   * token itself is the authentication, same reasoning a password-reset
   * link always has.
   */
  if (url.pathname === "/api/reset-password/confirm" && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const user = auth.resetPasswordWithToken(String(body["token"] ?? ""), String(body["newPassword"] ?? ""));
      auditLog?.append({
        actor: { id: user.actorId, role: "anonymous" },
        matterId: undefined,
        action: "password_reset_completed",
        detail: `user=${user.id} username=${user.username}`,
      });
      sendJson(res, 200, { ok: true });
      onMutated?.();
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Google redirects the browser here after the consent screen — a
   * top-level navigation, not a JSON call this app's own `fetch`
   * wrapper makes, so it has to end in a redirect rather than a JSON
   * body. Public, same bucket as `/api/login` — there is no Docket
   * session cookie Google's redirect is obligated to carry, so the
   * `state` param (verified inside `completeConnect`, bound to the
   * actor who began the flow) is the entire authentication story here,
   * the same role a password-reset token plays on that flow's own
   * callback-shaped route.
   */
  if (url.pathname === "/api/calendar-connection/callback" && req.method === "GET") {
    if (!calendarConnection) {
      res.writeHead(302, { Location: "/?calendarError=not-configured", ...SECURITY_HEADERS });
      res.end();
      return;
    }
    try {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) throw new Error("missing code or state");
      await calendarConnection.completeConnect(code, state);
      res.writeHead(302, { Location: "/?calendarConnected=1", ...SECURITY_HEADERS });
      onMutated?.();
    } catch (err) {
      res.writeHead(302, { Location: `/?calendarError=${encodeURIComponent(err instanceof Error ? err.message : "unknown error")}`, ...SECURITY_HEADERS });
    }
    res.end();
    return;
  }

  /**
   * The public booking page — no session, the same bucket as the signer
   * routes below. `BookingService.submitPublic` does the validation, rate
   * limiting and conflicts screen; its answer never reveals what the
   * screen found.
   */
  if (url.pathname.startsWith("/api/public/booking/")) {
    if (!booking) {
      sendJson(res, 404, { error: "online booking is not available" });
      return;
    }
    try {
      if (url.pathname === "/api/public/booking/config" && req.method === "GET") {
        sendJson(res, 200, booking.publicConfig());
        return;
      }
      if (url.pathname === "/api/public/booking/requests" && req.method === "POST") {
        const body = await readJsonBody(req);
        const str = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : "");
        const result = booking.submitPublic(
          {
            name: str("name"),
            email: str("email"),
            phone: str("phone"),
            matterType: str("matterType"),
            otherPartyName: str("otherPartyName"),
            preferredDate: str("preferredDate"),
            preferredTime: str("preferredTime"),
          },
          { ip: clientIpFor(req, trustProxy), honeypot: str("website") },
        );
        sendJson(res, 200, result);
        onMutated?.();
        return;
      }
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
      return;
    }
    sendJson(res, 404, { error: "not found" });
    return;
  }

  /**
   * The signer's side of e-signature — public, unauthenticated, same
   * "the token itself is the authentication" reasoning as the password-
   * reset link above. A signer is deliberately not assumed to be a
   * Docket user of any kind (a client, a witness, opposing counsel on a
   * stipulation), so there is no session to check here at all.
   */
  if (url.pathname.startsWith("/api/sign/")) {
    if (!esignature) {
      sendJson(res, 404, { error: "e-signature is not configured on this server" });
      return;
    }
    const segments = pathSegments(url, /^\/api\/sign\/?/);
    const token = segments[0] ?? "";
    if (!token) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    try {
      if (segments.length === 1 && req.method === "GET") {
        sendJson(res, 200, esignature.getForSigner(token));
        return;
      }
      if (segments.length === 2 && segments[1] === "document" && req.method === "GET") {
        sendBinary(res, "application/pdf", "document.pdf", esignature.getDocumentForSigner(token), "inline");
        return;
      }
      if (segments.length === 1 && req.method === "POST") {
        const body = await readJsonBody(req);
        await esignature.sign(token, {
          signatureText: String(body["signatureText"] ?? ""),
          ipAddress: clientIpFor(req, trustProxy),
          ...(typeof req.headers["user-agent"] === "string" ? { userAgent: req.headers["user-agent"] } : {}),
        });
        sendJson(res, 200, { ok: true });
        onMutated?.();
        return;
      }
      if (segments.length === 2 && segments[1] === "decline" && req.method === "POST") {
        const body = await readJsonBody(req);
        esignature.decline(token, String(body["reason"] ?? ""));
        sendJson(res, 200, { ok: true });
        onMutated?.();
        return;
      }
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
      return;
    }
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    const token = parseCookies(req)[SESSION_COOKIE_NAME];
    if (token) auth.logout(token);
    sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookieHeader() });
    onMutated?.();
    return;
  }

  if (url.pathname === "/api/me" && req.method === "GET") {
    try {
      const actor = resolveActor(req, auth, systemKeyGuard);
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      sendJson(res, 200, {
        id: actor.id,
        role: actor.role,
        username: user?.username,
        mustChangePassword: user?.mustChangePassword ?? false,
        mfaSetupRequired: needsMfaSetup(user, mfaRequiredRoles),
      });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Which optional features this server was started with, so the
   * dashboard can say "not set up here, and here's what turns it on"
   * before anyone clicks, rather than a raw 404 after. Booleans only —
   * whether a feature exists, never how it's configured — and staff only,
   * since a client's portal has nothing to switch on. Every surface it
   * describes still enforces its own access server-side; this decides
   * nothing, it only spares people a dead end.
   */
  if (url.pathname === "/api/capabilities" && req.method === "GET") {
    try {
      const actor = resolveActor(req, auth, systemKeyGuard);
      if (actor.role !== "attorney" && actor.role !== "paralegal" && actor.role !== "receptionist") {
        throw new AccessDeniedError(`capabilities are for staff (got role '${actor.role}')`);
      }
      sendJson(res, 200, {
        assistant: Boolean(assistant),
        esignature: Boolean(esignature),
        publicBooking: Boolean(booking),
        speech: Boolean(speech),
        calendarConnection: Boolean(calendarConnection),
        callFollowUps: Boolean(callFollowUps),
      });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Self-service password change — available to any logged-in user, any
   * role, no separate service/gate needed since it only ever acts on the
   * caller's own account. Changing a password revokes every live session
   * (see `AuthService.changePassword`), including the one making this
   * very request, so the response clears the cookie too and the client
   * has to log back in with the new password.
   */
  if (url.pathname === "/api/change-password" && req.method === "POST") {
    try {
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      if (!user) throw new AuthError("authentication required");
      const body = await readJsonBody(req);
      auth.changePassword(user.id, String(body["currentPassword"] ?? ""), String(body["newPassword"] ?? ""));
      sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookieHeader() });
      onMutated?.();
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Self-service second factor. Deliberately *not* on `AccountsService`:
   * enrolling a second factor onto someone else's account would be a way
   * to lock them out of it, so every route here acts only on the caller's
   * own account and takes no user id at all — the same reasoning that
   * puts `/api/change-password` here rather than behind the attorney
   * gate. Turning MFA *off* for someone else is the one MFA action an
   * attorney can take, and it lives on `/api/accounts/:id/reset-mfa`
   * where the rest of the overrides are.
   */
  if (url.pathname.startsWith("/api/mfa")) {
    try {
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      if (!user) throw new AuthError("authentication required");

      if (url.pathname === "/api/mfa" && req.method === "GET") {
        sendJson(res, 200, auth.mfaStatus(user.id));
        return;
      }
      if (url.pathname === "/api/mfa/begin" && req.method === "POST") {
        // Re-proves the password, same as disable/regenerate below — a
        // session alone must not be enough to plant a factor either,
        // only to use one already agreed on. See `beginMfaEnrollment`.
        const body = await readJsonBody(req);
        const result = auth.beginMfaEnrollment(user.id, String(body["password"] ?? ""), { issuer: firmName ?? "Docket" });
        sendJson(res, 200, result);
        onMutated?.();
        return;
      }
      if (url.pathname === "/api/mfa/confirm" && req.method === "POST") {
        const body = await readJsonBody(req);
        const result = auth.confirmMfaEnrollment(user.id, String(body["code"] ?? ""));
        auditLog?.append({
          actor: { id: user.actorId, role: user.role },
          matterId: undefined,
          action: "mfa_enabled",
          detail: `user=${user.id}`,
        });
        sendJson(res, 200, result);
        onMutated?.();
        return;
      }
      // Both of the below re-prove the password first. A session alone
      // isn't enough to weaken the factor that protects it — otherwise a
      // borrowed unlocked laptop is a full account takeover.
      if (url.pathname === "/api/mfa/disable" && req.method === "POST") {
        const body = await readJsonBody(req);
        auth.verifyPassword(user.id, String(body["password"] ?? ""));
        auth.disableMfa(user.id);
        auditLog?.append({
          actor: { id: user.actorId, role: user.role },
          matterId: undefined,
          action: "mfa_disabled",
          detail: `user=${user.id} self-service`,
        });
        // disableMfa revokes every session, this one included.
        sendJson(res, 200, { ok: true }, { "Set-Cookie": clearSessionCookieHeader() });
        onMutated?.();
        return;
      }
      if (url.pathname === "/api/mfa/recovery-codes" && req.method === "POST") {
        const body = await readJsonBody(req);
        auth.verifyPassword(user.id, String(body["password"] ?? ""));
        const recoveryCodes = auth.regenerateRecoveryCodes(user.id);
        auditLog?.append({
          actor: { id: user.actorId, role: user.role },
          matterId: undefined,
          action: "mfa_recovery_codes_regenerated",
          detail: `user=${user.id}`,
        });
        sendJson(res, 200, { recoveryCodes });
        onMutated?.();
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Self-service passkey management — same shape as `/api/mfa` above:
   * no attorney gate, acts only on the caller's own account, no user id
   * in any route. `begin`/`complete` cover registering a new passkey;
   * `remove` re-proves the password the same way `/api/mfa/disable`
   * does, since this is weakening a factor.
   */
  if (url.pathname.startsWith("/api/webauthn")) {
    try {
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      if (!user) throw new AuthError("authentication required");

      if (url.pathname === "/api/webauthn" && req.method === "GET") {
        sendJson(res, 200, auth.listPasskeys(user.id));
        return;
      }
      if (url.pathname === "/api/webauthn/register/begin" && req.method === "POST") {
        const body = await readJsonBody(req);
        const options = await auth.beginPasskeyRegistration(user.id, String(body["password"] ?? ""));
        sendJson(res, 200, options);
        return;
      }
      if (url.pathname === "/api/webauthn/register/complete" && req.method === "POST") {
        const body = await readJsonBody(req);
        const record = await auth.completePasskeyRegistration(user.id, body["response"], String(body["nickname"] ?? ""));
        auditLog?.append({
          actor: { id: user.actorId, role: user.role },
          matterId: undefined,
          action: "passkey_added",
          detail: `user=${user.id} passkey=${record.id} nickname=${record.nickname}`,
        });
        // Same sanitized shape as listPasskeys() — no public key over the wire.
        sendJson(res, 200, { id: record.id, nickname: record.nickname, createdAt: record.createdAt });
        onMutated?.();
        return;
      }
      const segments = pathSegments(url, /^\/api\/webauthn\/?/);
      if (segments.length === 1 && req.method === "DELETE") {
        const body = await readJsonBody(req);
        const passkeyId = segments[0]!;
        auth.removePasskey(user.id, String(body["password"] ?? ""), passkeyId);
        auditLog?.append({
          actor: { id: user.actorId, role: user.role },
          matterId: undefined,
          action: "passkey_removed",
          detail: `user=${user.id} passkey=${passkeyId} self-service`,
        });
        sendJson(res, 200, { ok: true });
        onMutated?.();
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  /**
   * Self-service Google Calendar connect/disconnect — same reasoning
   * as `/api/mfa` above: no attorney gate, acts only on the caller's
   * own connection, takes no user id at all. `begin` hands back a
   * Google consent URL for the browser to navigate to directly; the
   * flow finishes at the public `/api/calendar-connection/callback`
   * route above, not here.
   */
  if (url.pathname.startsWith("/api/calendar-connection") && !url.pathname.startsWith("/api/calendar-connection/actor/")) {
    if (!calendarConnection) {
      sendJson(res, 404, { error: "Google Calendar connection isn't configured on this server" });
      return;
    }
    try {
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      if (!user) throw new AuthError("authentication required");
      const actor = { id: user.actorId, role: user.role };

      if (url.pathname === "/api/calendar-connection" && req.method === "GET") {
        sendJson(res, 200, calendarConnection.status(actor));
        return;
      }
      if (url.pathname === "/api/calendar-connection/begin" && req.method === "POST") {
        sendJson(res, 200, calendarConnection.beginConnect(actor));
        return;
      }
      if (url.pathname === "/api/calendar-connection/disconnect" && req.method === "POST") {
        calendarConnection.disconnect(actor);
        sendJson(res, 200, { ok: true });
        onMutated?.();
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
    }
    return;
  }

  if (!url.pathname.startsWith("/api/")) {
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    if (url.pathname === "/" || url.pathname === "/index.html") {
      const token = parseCookies(req)[SESSION_COOKIE_NAME];
      if (!auth.actorForToken(token)) {
        res.writeHead(302, { Location: "/login.html", ...SECURITY_HEADERS });
        res.end();
        return;
      }
    }
    await serveStatic(res, url.pathname);
    return;
  }

  try {
    const actor = resolveActor(req, auth, systemKeyGuard);
    // Signed in (or the system key): a document upload may now arrive.
    requestBodyLimits.set(req, maxRequestBodyBytes);

    if (mfaRequiredRoles?.has(actor.role as UserRole)) {
      const user = auth.userForToken(parseCookies(req)[SESSION_COOKIE_NAME]);
      if (needsMfaSetup(user, mfaRequiredRoles) && !MFA_SETUP_ALLOWED_PATHS.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) {
        sendJson(res, 403, {
          error: "two-factor authentication is required by firm policy — set it up in the Security panel before continuing",
          mfaSetupRequired: true,
        });
        return;
      }
    }

    if (url.pathname.startsWith("/api/deadlines")) {
      await handleDeadlineRequest(service, matters, staff, req, res, actor, url, onMutated);
      return;
    }

    /**
     * System-only: resolves a fresh access token for one attorney's
     * connected Google Calendar — see `CalendarConnectionService
     * .accessTokenFor()`'s doc comment for why only a short-lived
     * access token ever crosses this boundary, never the refresh
     * token behind it.
     */
    if (url.pathname.startsWith("/api/calendar-connection/actor/") && url.pathname.endsWith("/token") && req.method === "GET") {
      if (!calendarConnection) {
        sendJson(res, 404, { error: "Google Calendar connection isn't configured on this server" });
        return;
      }
      const attorneyActorId = decodeSegment(url.pathname.slice("/api/calendar-connection/actor/".length, -"/token".length));
      try {
        sendJson(res, 200, await calendarConnection.accessTokenFor(actor, attorneyActorId));
      } catch (err) {
        sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
      }
      return;
    }

    if (url.pathname === "/api/booking-requests" || url.pathname.startsWith("/api/booking-requests/")) {
      if (!booking) {
        sendJson(res, 404, { error: "online booking is not configured on this server" });
        return;
      }
      try {
        if (url.pathname === "/api/booking-requests" && req.method === "GET") {
          sendJson(res, 200, booking.list(actor));
          return;
        }
        const segments = pathSegments(url, /^\/api\/booking-requests\/?/);
        if (segments.length === 2 && req.method === "POST") {
          const id = segments[0]!;
          const body = await readJsonBody(req);
          if (segments[1] === "accept") {
            const duration = Number(body["durationMinutes"]);
            sendJson(
              res,
              200,
              booking.accept(actor, id, {
                startTime: appointmentInstant(body["startTime"], "startTime"),
                ...(Number.isFinite(duration) && duration > 0 ? { durationMinutes: duration } : {}),
                ...(typeof body["attorneyId"] === "string" && body["attorneyId"] ? { attorneyId: body["attorneyId"] as string } : {}),
              }),
            );
            onMutated?.();
            return;
          }
          if (segments[1] === "decline") {
            sendJson(res, 200, booking.decline(actor, id, typeof body["reason"] === "string" ? (body["reason"] as string) : undefined));
            onMutated?.();
            return;
          }
        }
      } catch (err) {
        sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (url.pathname.startsWith("/api/appointments")) {
      if (!scheduling) {
        sendJson(res, 404, { error: "scheduling is not configured on this server" });
        return;
      }
      await handleAppointmentsRequest(scheduling, matters, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/intake")) {
      if (!intake) {
        sendJson(res, 404, { error: "the intake demo is not configured on this server" });
        return;
      }
      await handleIntakeRequest(intake, req, res, actor, url);
      return;
    }

    if (url.pathname.startsWith("/api/accounts")) {
      if (!accounts) {
        sendJson(res, 404, { error: "account management is not configured on this server" });
        return;
      }
      await handleAccountsRequest(accounts, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/drafting")) {
      if (!drafting) {
        sendJson(res, 404, { error: "drafting is not configured on this server" });
        return;
      }
      await handleDraftingRequest(drafting, req, res, actor, url, onMutated, esignature);
      return;
    }

    if (url.pathname.startsWith("/api/documents")) {
      if (!documents) {
        sendJson(res, 404, { error: "case documents are not configured on this server" });
        return;
      }
      await handleDocumentsRequest(documents, req, res, actor, url, onMutated, esignature);
      return;
    }

    if (url.pathname.startsWith("/api/esignature")) {
      if (!esignature) {
        sendJson(res, 404, { error: "e-signature is not configured on this server" });
        return;
      }
      await handleESignatureRequest(esignature, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/cases")) {
      if (!cases) {
        sendJson(res, 404, { error: "cases are not configured on this server" });
        return;
      }
      await handleCasesRequest(cases, req, res, actor, url, matterTimeline);
      return;
    }

    if (url.pathname === "/api/audit/verify" && req.method === "GET") {
      if (!audit) {
        sendJson(res, 404, { error: "the audit log is not configured on this server" });
        return;
      }
      sendJson(res, 200, await audit.verifyIntegrity(actor));
      return;
    }

    if (url.pathname === "/api/audit/anchor" && req.method === "POST") {
      if (!audit) {
        sendJson(res, 404, { error: "the audit log is not configured on this server" });
        return;
      }
      sendJson(res, 200, await audit.anchorNow(actor));
      onMutated?.();
      return;
    }

    if (url.pathname.startsWith("/api/audit")) {
      if (!audit) {
        sendJson(res, 404, { error: "the audit log is not configured on this server" });
        return;
      }
      const q = url.searchParams;
      sendJson(
        res,
        200,
        audit.list(actor, {
          ...(q.get("matterId") ? { matterId: q.get("matterId")! } : {}),
          ...(q.get("actorId") ? { actorId: q.get("actorId")! } : {}),
          ...(q.get("action") ? { action: q.get("action")! } : {}),
          ...(q.get("from") ? { from: q.get("from")! } : {}),
          ...(q.get("to") ? { to: q.get("to")! } : {}),
        }),
      );
      return;
    }

    if (url.pathname.startsWith("/api/research")) {
      if (!research) {
        sendJson(res, 404, { error: "research is not configured on this server" });
        return;
      }
      await handleResearchRequest(research, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname === "/api/call-follow-ups" || url.pathname.startsWith("/api/call-follow-ups/")) {
      if (!callFollowUps) {
        sendJson(res, 404, { error: "the phone line is not configured on this server" });
        return;
      }
      if (url.pathname === "/api/call-follow-ups" && req.method === "GET") {
        sendJson(res, 200, callFollowUps.list(actor, url.searchParams.get("status") ?? undefined));
        return;
      }
      if (url.pathname === "/api/call-follow-ups/alerting" && req.method === "GET") {
        sendJson(res, 200, callFollowUps.alerting(actor));
        return;
      }
      if (url.pathname === "/api/call-follow-ups/test-alert" && req.method === "POST") {
        sendJson(res, 200, await callFollowUps.testAlert(actor));
        onMutated?.();
        return;
      }
      const segments = pathSegments(url, /^\/api\/call-follow-ups\/?/);
      if (segments.length === 2 && segments[1] === "resolve" && req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, callFollowUps.resolve(actor, segments[0]!, body["note"]));
        onMutated?.();
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (url.pathname.startsWith("/api/assistant")) {
      if (!assistant) {
        sendJson(res, 404, { error: "the assistant is not configured on this server" });
        return;
      }
      await handleAssistantRequest(assistant, req, res, actor, url);
      return;
    }

    // Lets the dashboard show "Listen" buttons only where they'd work, rather
    // than offering a button that 404s on a server without SPEECH_TOOLS.
    if (url.pathname === "/api/speech/status" && req.method === "GET") {
      sendJson(res, 200, { available: speech !== undefined });
      return;
    }

    if (url.pathname === "/api/speech/synthesize" && req.method === "POST") {
      if (!speech) {
        sendJson(res, 404, { error: "text-to-speech is not configured on this server" });
        return;
      }
      const body = await readJsonBody(req);
      const audio = await speech.synthesize(actor, String(body["text"] ?? ""));
      sendBinary(res, "audio/wav", "speech.wav", audio);
      return;
    }

    if (url.pathname === "/api/staff" && req.method === "GET") {
      if (!staff) {
        sendJson(res, 404, { error: "the staff directory is not configured on this server" });
        return;
      }
      sendJson(res, 200, staff.list(actor));
      return;
    }

    if (url.pathname.startsWith("/api/messages")) {
      if (!messaging) {
        sendJson(res, 404, { error: "messaging is not configured on this server" });
        return;
      }
      await handleMessagingRequest(messaging, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname === "/api/on-call" || url.pathname.startsWith("/api/on-call/")) {
      if (!onCall) {
        sendJson(res, 404, { error: "the on-call rota is not configured on this server" });
        return;
      }
      const segments = pathSegments(url, /^\/api\/on-call\/?/);
      if (segments.length === 0 && req.method === "GET") {
        sendJson(res, 200, onCall.list(actor));
        return;
      }
      if (segments.length === 0 && req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          onCall.add(actor, {
            actorId: body["actorId"],
            actorIds: body["actorIds"],
            startsAt: body["startsAt"],
            endsAt: body["endsAt"],
            note: body["note"],
            repeatWeeks: body["repeatWeeks"],
          }),
        );
        onMutated?.();
        return;
      }
      if (segments.length === 2 && segments[1] === "hand-over" && req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, onCall.handOver(actor, segments[0]!, { actorId: body["actorId"] }));
        onMutated?.();
        return;
      }
      if (segments.length === 1 && req.method === "DELETE") {
        // ?following=true also takes off the later weeks of a repeating shift.
        sendJson(
          res,
          200,
          url.searchParams.get("following") === "true" ? onCall.removeFollowing(actor, segments[0]!) : onCall.remove(actor, segments[0]!),
        );
        onMutated?.();
        return;
      }
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (url.pathname.startsWith("/api/staff-schedule")) {
      if (!staffSchedule) {
        sendJson(res, 404, { error: "the staff schedule is not configured on this server" });
        return;
      }
      await handleStaffScheduleRequest(staffSchedule, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/billing-hours")) {
      if (!billingHours) {
        sendJson(res, 404, { error: "billing hours are not configured on this server" });
        return;
      }
      await handleBillingHoursRequest(billingHours, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/client-file/")) {
      if (!clientFile) {
        sendJson(res, 404, { error: "client file export is not configured on this server" });
        return;
      }
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      const matterId = decodeSegment(url.pathname.slice("/api/client-file/".length));
      if (!matterId) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      sendJson(res, 200, clientFile.export(actor, matterId));
      // The export is audited, so it changes persisted state.
      onMutated?.();
      return;
    }

    if (url.pathname === "/api/search" && req.method === "GET") {
      if (!search) {
        sendJson(res, 404, { error: "search is not configured on this server" });
        return;
      }
      sendJson(res, 200, search.search(actor, url.searchParams.get("q") ?? ""));
      onMutated?.();
      return;
    }

    if (url.pathname.startsWith("/api/invoices")) {
      if (!invoicing) {
        sendJson(res, 404, { error: "invoicing is not configured on this server" });
        return;
      }
      await handleInvoicingRequest(invoicing, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/client-portal")) {
      if (!clientPortal) {
        sendJson(res, 404, { error: "the client portal is not configured on this server" });
        return;
      }
      await handleClientPortalRequest(clientPortal, invoicing, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/client-messages")) {
      if (!clientMessaging) {
        sendJson(res, 404, { error: "client messaging is not configured on this server" });
        return;
      }
      await handleClientMessagingRequest(clientMessaging, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/time-clock")) {
      if (!timeClock) {
        sendJson(res, 404, { error: "the time clock is not configured on this server" });
        return;
      }
      await handleTimeClockRequest(timeClock, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/payroll")) {
      if (!payroll) {
        sendJson(res, 404, { error: "payroll is not configured on this server" });
        return;
      }
      await handlePayrollRequest(payroll, req, res, actor, url, onMutated);
      return;
    }

    // One calendar file: whatever deadlines and appointments the caller's
    // own panels already show. Writes an audit entry, so it's a mutation.
    if (url.pathname === "/api/calendar/export.ics" && req.method === "GET") {
      if (!calendarExport) {
        sendJson(res, 404, { error: "calendar export is not configured on this server" });
        return;
      }
      const result = calendarExport.export(actor);
      sendBinary(res, "text/calendar; charset=utf-8", result.filename, Buffer.from(result.ics, "utf8"));
      onMutated?.();
      return;
    }

    if (url.pathname.startsWith("/api/import/")) {
      if (!dataImport) {
        sendJson(res, 404, { error: "importing is not configured on this server" });
        return;
      }
      await handleImportRequest(dataImport, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/analytics")) {
      if (!analytics) {
        sendJson(res, 404, { error: "analytics is not configured on this server" });
        return;
      }
      handleAnalyticsRequest(analytics, res, actor, url);
      return;
    }

    if (url.pathname.startsWith("/api/trust")) {
      if (!trust) {
        sendJson(res, 404, { error: "trust accounting is not configured on this server" });
        return;
      }
      await handleTrustRequest(trust, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/matters") || url.pathname.startsWith("/api/conflicts")) {
      if (!matters) {
        sendJson(res, 404, { error: "matters are not configured on this server" });
        return;
      }
      await handleMattersRequest(matters, req, res, actor, url, onMutated);
      return;
    }

    if (url.pathname.startsWith("/api/pdf-reports")) {
      if (!pdfReports) {
        sendJson(res, 404, { error: "PDF reports are not configured on this server" });
        return;
      }
      await handlePdfReportsRequest(pdfReports, req, res, actor, url, onMutated);
      return;
    }

    const segments = pathSegments(url, /^\/api\/work-products\/?/);

    if (segments.length === 0 && req.method === "GET") {
      const status = url.searchParams.get("status");
      const result = status === "pending_review" ? service.listPendingReview(actor) : service.listAll(actor);
      sendJson(res, 200, result);
      return;
    }

    const id = segments[0];
    if (!id) {
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (segments.length === 1 && req.method === "GET") {
      sendJson(res, 200, service.get(actor, id));
      return;
    }

    if (segments.length === 2 && req.method === "POST") {
      const action = segments[1];
      const body = await readJsonBody(req);
      let result;
      switch (action) {
        case "approve":
          result = service.approve(actor, id);
          break;
        case "reject":
          result = service.reject(actor, id, String(body["reason"] ?? ""));
          break;
        case "request-revision":
          result = service.requestRevision(actor, id, String(body["note"] ?? ""));
          break;
        case "release":
          result = service.release(actor, id);
          break;
        case "clear-flag":
          result = service.clearFlag(
            actor,
            id,
            String(body["flag"] ?? ""),
            body["deadlineType"] as DeadlineType | undefined,
          );
          break;
        default:
          sendJson(res, 404, { error: "not found" });
          return;
      }
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }

    sendJson(res, 404, { error: "not found" });
  } catch (err) {
    sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "unknown error" });
  }
}

async function handleLogin(
  auth: AuthService,
  req: IncomingMessage,
  res: ServerResponse,
  deps: { throttle: LoginThrottle | undefined; auditLog: AuditLog | undefined },
  onMutated?: () => void,
  trustProxy = false,
): Promise<void> {
  const { throttle, auditLog } = deps;
  const ip = clientIpFor(req, trustProxy);
  let username = "";
  try {
    const body = await readJsonBody(req);
    username = String(body["username"] ?? "");
    const password = String(body["password"] ?? "");
    const remember = body["remember"] === true;
    const keys = [LoginThrottle.usernameKey(username), LoginThrottle.ipKey(ip)];

    // Checked before `auth.login`, so a locked-out attempt never pays the
    // scrypt cost — that's what makes this a DoS defense and not just an
    // anti-guessing one.
    const decision = throttle?.check(keys) ?? { allowed: true, retryAfterSeconds: 0 };
    if (!decision.allowed) {
      auditLog?.append({
        actor: { id: username || "unknown", role: "anonymous" },
        matterId: undefined,
        action: "login_blocked",
        detail: `too many failed attempts; ip=${ip} retryAfter=${decision.retryAfterSeconds}s`,
      });
      sendJson(
        res,
        429,
        { error: `too many failed login attempts — try again in ${decision.retryAfterSeconds} seconds` },
        { "Retry-After": String(decision.retryAfterSeconds) },
      );
      onMutated?.();
      return;
    }

    try {
      const session = auth.login(username, password, remember, String(body["mfaCode"] ?? ""));
      const user = auth.userForToken(session.token);
      throttle?.recordSuccess(keys);
      auditLog?.append({
        actor: { id: user?.actorId ?? username, role: user?.role ?? "anonymous" },
        matterId: undefined,
        action: "login_succeeded",
        detail: `ip=${ip}`,
      });
      sendJson(
        res,
        200,
        { id: user?.actorId, role: user?.role, username: user?.username },
        { "Set-Cookie": sessionCookieHeader(session.token, session.expiresAt, isSecureRequest(req, trustProxy)) },
      );
      onMutated?.();
    } catch (loginErr) {
      // The password was right; the login page now needs to ask for a
      // code. Deliberately *not* counted as a failed attempt — this is
      // the ordinary first half of every MFA login, and counting it
      // would lock an attorney out of their own matters after five
      // normal sign-ins. Logged, though: a burst of these is somebody
      // working through a list of correct passwords.
      if (loginErr instanceof MfaRequiredError) {
        auditLog?.append({
          actor: { id: username || "unknown", role: "anonymous" },
          matterId: undefined,
          action: "login_mfa_challenged",
          detail: `ip=${ip}`,
        });
        sendJson(res, 401, { error: loginErr.message, mfaRequired: true, hasPasskey: loginErr.hasPasskey });
        onMutated?.();
        return;
      }
      if (loginErr instanceof AuthError) {
        throttle?.recordFailure(keys);
        // Deliberately logs the *attempted* username, not whether it exists —
        // the response itself stays the same generic message either way.
        auditLog?.append({
          actor: { id: username || "unknown", role: "anonymous" },
          matterId: undefined,
          action: "login_failed",
          detail: `ip=${ip}`,
        });
        onMutated?.();
      }
      throw loginErr;
    }
  } catch (err) {
    // errorStatus keeps a bad login a 401 while still mapping an oversized body to 413.
    sendJson(res, errorStatus(err), { error: err instanceof Error ? err.message : "invalid request" });
  }
}

async function handleDeadlineRequest(
  service: ReviewGateService,
  matters: MattersService | undefined,
  staff: StaffService | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/deadlines/conflicts" && req.method === "GET") {
    sendJson(res, 200, service.listDeadlineConflicts(actor));
    return;
  }

  if (url.pathname === "/api/deadlines/upcoming" && req.method === "GET") {
    const withinDays = Number(url.searchParams.get("withinDays"));
    const upcoming = service.listUpcomingDeadlines(actor, {
      ...(Number.isFinite(withinDays) && withinDays > 0 ? { withinDays } : {}),
      ...(url.searchParams.get("today") ? { today: url.searchParams.get("today")! } : {}),
    });
    // Enrichment lives in the route, not the digest sender — same
    // "system-only, same request" pattern as the appointment-reminders
    // route's recipientEmail. A receptionist/paralegal/attorney reading
    // the same list in the Deadlines panel has no use for a colleague's
    // email address, so it's only ever attached for the sending job.
    const enriched =
      actor.role === "system" && matters && staff
        ? upcoming.map((d) => {
            const responsibleAttorneyId = matters.responsibleAttorneyIdFor(actor, d.matterId);
            const responsibleAttorneyEmail = responsibleAttorneyId ? staff.emailForActorId(actor, responsibleAttorneyId) : undefined;
            return responsibleAttorneyEmail ? { ...d, responsibleAttorneyEmail } : d;
          })
        : upcoming;
    sendJson(res, 200, enriched);
    return;
  }

  if (url.pathname === "/api/deadlines" && req.method === "GET") {
    const matterId = url.searchParams.get("matterId");
    const type = url.searchParams.get("type") as DeadlineType | null;
    if (!matterId || !type) {
      sendJson(res, 400, { error: "matterId and type query params are required" });
      return;
    }
    sendJson(res, 200, {
      ...service.getDeadlineStatus(actor, matterId, type),
      // What would confirm it, in words. "unconfirmed" alone leaves
      // people guessing, and the usual answer — "someone else needs to
      // check this" — isn't something anyone would infer from it.
      hint: service.deadlineVerificationHint(actor, matterId, type),
    });
    return;
  }

  if (url.pathname === "/api/deadlines/confirm" && req.method === "POST") {
    const body = await readJsonBody(req);
    const source = body["source"];
    if (source !== "human" && source !== "calendar_system") {
      sendJson(res, 400, { error: "source must be 'human' or 'calendar_system'" });
      return;
    }
    const result = service.confirmDeadline(
      actor,
      String(body["matterId"] ?? ""),
      body["type"] as DeadlineType,
      String(body["date"] ?? ""),
      source,
    );
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleIntakeRequest(
  intake: IntakeDemoSessions,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
): Promise<void> {
  if (url.pathname === "/api/intake/scenarios" && req.method === "GET") {
    sendJson(res, 200, INTAKE_SCENARIOS);
    return;
  }

  if (url.pathname === "/api/intake/capabilities" && req.method === "GET") {
    sendJson(res, 200, { naturalPhrasing: intake.naturalPhrasingAvailable });
    return;
  }

  if (url.pathname === "/api/intake/start" && req.method === "POST") {
    const body = await readJsonBody(req);
    const { sessionId, turn } = intake.start(actor, { naturalPhrasing: body["naturalPhrasing"] === true });
    sendJson(res, 200, { sessionId, ...turn });
    return;
  }

  const segments = pathSegments(url, /^\/api\/intake\/?/);
  if (segments.length === 2 && segments[1] === "message" && req.method === "POST") {
    const sessionId = segments[0]!;
    const body = await readJsonBody(req);
    const turn = await intake.respond(actor, sessionId, String(body["text"] ?? ""));
    sendJson(res, 200, turn);
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleAccountsRequest(
  accounts: AccountsService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/accounts" && req.method === "GET") {
    sendJson(res, 200, accounts.list(actor));
    return;
  }

  if (url.pathname === "/api/accounts" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = accounts.create(actor, {
      username: String(body["username"] ?? ""),
      password: String(body["password"] ?? ""),
      role: body["role"] as UserRole,
      ...(typeof body["actorId"] === "string" && body["actorId"] ? { actorId: body["actorId"] } : {}),
      ...(typeof body["displayName"] === "string" && body["displayName"] ? { displayName: body["displayName"] } : {}),
      ...(typeof body["email"] === "string" && body["email"] ? { email: body["email"] } : {}),
      ...(typeof body["phone"] === "string" && body["phone"] ? { phone: body["phone"] } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  const segments = pathSegments(url, /^\/api\/accounts\/?/);
  if (segments.length === 2 && req.method === "POST") {
    const id = segments[0]!;
    const action = segments[1];
    const body = await readJsonBody(req);
    let result;
    switch (action) {
      case "disable":
        result = accounts.disable(actor, id);
        break;
      case "enable":
        result = accounts.enable(actor, id);
        break;
      case "assign-matter":
        result = accounts.assignMatter(
          actor,
          id,
          String(body["matterId"] ?? ""),
          body["highSensitivityGranted"] === true,
        );
        break;
      case "unassign-matter":
        result = accounts.unassignMatter(actor, id);
        break;
      case "clear-login-lockout":
        result = accounts.clearLoginLockout(actor, String(body["username"] ?? ""));
        break;
      case "reset-password":
        result = accounts.resetPassword(actor, id, String(body["newPassword"] ?? ""));
        break;
      case "reset-mfa":
        result = accounts.resetMfa(actor, id);
        break;
      case "grant-matter-access":
        result = accounts.grantMatterAccess(actor, id, String(body["matterId"] ?? ""));
        break;
      case "revoke-matter-access":
        result = accounts.revokeMatterAccess(actor, id, String(body["matterId"] ?? ""));
        break;
      case "set-email":
        result = accounts.setEmail(actor, id, String(body["email"] ?? ""));
        break;
      case "set-phone":
        result = accounts.setPhone(actor, id, String(body["phone"] ?? ""));
        break;
      default:
        sendJson(res, 404, { error: "not found" });
        return;
    }
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleDraftingRequest(
  drafting: DraftingService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
  esignature?: ESignatureService,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/drafting\/?/);

  if (segments.length === 1 && segments[0] === "templates" && req.method === "GET") {
    sendJson(res, 200, drafting.listTemplates(actor));
    return;
  }

  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, drafting.listMatterWorkProduct(actor, matterId));
    return;
  }

  if (segments.length === 3 && req.method === "POST") {
    const body = await readJsonBody(req);
    let result;
    switch (segments[2]) {
      case "draft-template":
        result = drafting.draftFromTemplate(actor, matterId, {
          templateId: String(body["templateId"] ?? ""),
          content: String(body["content"] ?? ""),
          ...(body["context"] && typeof body["context"] === "object" ? { context: body["context"] as Record<string, unknown> } : {}),
          ...(typeof body["deadlineDate"] === "string" && body["deadlineDate"] ? { deadlineDate: body["deadlineDate"] } : {}),
          ...(typeof body["deadlineType"] === "string" && body["deadlineType"] ? { deadlineType: body["deadlineType"] as DeadlineType } : {}),
          ...(body["highSensitivity"] === true ? { highSensitivity: true } : {}),
        });
        break;
      case "draft-research":
        result = drafting.draftResearchSummary(actor, matterId, {
          content: String(body["content"] ?? ""),
          citations: Array.isArray(body["citations"]) ? (body["citations"] as string[]) : [],
        });
        break;
      case "draft-risk-assessment": {
        const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).map(String) : []);
        result = drafting.draftRiskAssessment(actor, matterId, {
          description: String(body["description"] ?? ""),
          background: String(body["background"] ?? ""),
          severity: Number(body["severity"]),
          severityRationale: String(body["severityRationale"] ?? ""),
          likelihood: Number(body["likelihood"]),
          likelihoodRationale: String(body["likelihoodRationale"] ?? ""),
          contributingFactors: list(body["contributingFactors"]),
          mitigatingFactors: list(body["mitigatingFactors"]),
          recommendedApproach: String(body["recommendedApproach"] ?? ""),
          residualRisk: String(body["residualRisk"] ?? ""),
          monitoringPlan: String(body["monitoringPlan"] ?? ""),
          nextSteps: list(body["nextSteps"]),
        });
        break;
      }
      case "draft-billing":
        result = drafting.draftBillingNarrative(actor, matterId, { content: String(body["content"] ?? "") });
        break;
      default:
        sendJson(res, 404, { error: "not found" });
        return;
    }
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments[2] !== "work-products" || !segments[3]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const workProductId = segments[3]!;

  if (segments.length === 4 && req.method === "GET") {
    sendJson(res, 200, drafting.get(actor, matterId, workProductId));
    return;
  }

  if (segments.length === 5 && req.method === "POST") {
    const body = await readJsonBody(req);
    let result;
    if (segments[4] === "revise") {
      result = drafting.reviseDraft(actor, matterId, workProductId, String(body["content"] ?? ""));
    } else if (segments[4] === "submit") {
      result = drafting.submitForReview(actor, matterId, workProductId);
    } else if (segments[4] === "mark-high-sensitivity") {
      result = withHeldSignatureRequests(drafting.markHighSensitivity(actor, matterId, workProductId), esignature, matterId, "work_product", workProductId);
    } else {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleDocumentsRequest(
  documents: DocumentsService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
  esignature?: ESignatureService,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/documents\/?/);

  if (segments.length === 1 && segments[0] === "limits" && req.method === "GET") {
    sendJson(res, 200, { maxUploadBytes: documents.getMaxUploadBytes() });
    return;
  }

  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, documents.listMatterDocuments(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = documents.upload(actor, matterId, {
      fileName: String(body["fileName"] ?? ""),
      contentType: String(body["contentType"] ?? ""),
      content: String(body["content"] ?? ""),
      ...(body["protectiveOrder"] === true ? { protectiveOrder: true } : {}),
      ...(typeof body["protectiveOrderNote"] === "string" ? { protectiveOrderNote: body["protectiveOrderNote"] } : {}),
      ...(body["highSensitivity"] === true ? { highSensitivity: true } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  const id = segments[2];
  if (!id) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (segments.length === 3 && req.method === "GET") {
    sendJson(res, 200, documents.getWithContent(actor, matterId, id));
    return;
  }

  if (segments.length === 3 && req.method === "DELETE") {
    documents.delete(actor, matterId, id);
    sendJson(res, 200, { ok: true });
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "client-visibility" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = documents.setClientVisibility(actor, matterId, id, body["visible"] === true);
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "protective-order" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body["marked"] !== "boolean") throw new Error("say whether the file is marked: marked must be true or false");
    const note = typeof body["note"] === "string" ? body["note"] : undefined;
    const result = documents.setProtectiveOrder(actor, matterId, id, body["marked"], note);
    sendJson(res, 200, body["marked"] ? withHeldSignatureRequests(result, esignature, matterId, "document", id) : result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "high-sensitivity" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (typeof body["marked"] !== "boolean") throw new Error("say whether the file is marked: marked must be true or false");
    const reason = typeof body["reason"] === "string" ? body["reason"] : undefined;
    const result = documents.setHighSensitivity(actor, matterId, id, body["marked"], reason);
    sendJson(res, 200, body["marked"] ? withHeldSignatureRequests(result, esignature, matterId, "document", id) : result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleESignatureRequest(
  esignature: ESignatureService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/esignature\/?/);
  if (segments.length === 1 && segments[0] === "on-hold" && req.method === "GET") {
    sendJson(res, 200, esignature.listOnHold(actor));
    return;
  }
  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, esignature.listByMatter(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const signers = Array.isArray(body["signers"])
      ? (body["signers"] as unknown[]).map((s) => ({
          name: String((s as Record<string, unknown>)?.["name"] ?? ""),
          email: String((s as Record<string, unknown>)?.["email"] ?? ""),
        }))
      : [];
    const result = await esignature.send(actor, {
      matterId,
      title: String(body["title"] ?? ""),
      sourceKind: body["sourceKind"] === "work_product" ? "work_product" : "document",
      sourceId: String(body["sourceId"] ?? ""),
      signers,
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  const id = segments[2];
  if (!id) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (segments.length === 3 && req.method === "GET") {
    sendJson(res, 200, esignature.get(actor, matterId, id));
    return;
  }

  if (segments.length === 4 && segments[3] === "void" && req.method === "POST") {
    const body = await readJsonBody(req);
    sendJson(res, 200, esignature.void(actor, matterId, id, String(body["reason"] ?? "")));
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "final-pdf" && req.method === "GET") {
    const { filename, data } = await esignature.downloadFinal(actor, matterId, id);
    sendBinary(res, "application/pdf", filename, data);
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleInvoicingRequest(
  invoicing: InvoicingService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/invoices/processor" && req.method === "GET") {
    sendJson(res, 200, invoicing.processorInfo(actor));
    return;
  }

  if (url.pathname === "/api/invoices/outstanding" && req.method === "GET") {
    sendJson(res, 200, invoicing.listOutstanding(actor));
    return;
  }

  // Money received online that isn't on a bill — see InvoicingService.recordCheckoutPayment.
  if (url.pathname === "/api/invoices/unapplied-receipts" && req.method === "GET") {
    sendJson(res, 200, invoicing.listUnappliedReceipts(actor, { includeResolved: url.searchParams.get("includeResolved") === "true" }));
    return;
  }
  const resolveMatch = /^\/api\/invoices\/unapplied-receipts\/([^/]+)\/resolve$/.exec(url.pathname);
  if (resolveMatch && req.method === "POST") {
    const body = await readJsonBody(req);
    const receiptId = pathSegments(url, /^\/api\/invoices\/unapplied-receipts\/?/)[0] ?? "";
    sendJson(res, 200, invoicing.resolveUnappliedReceipt(actor, receiptId, typeof body["resolution"] === "string" ? body["resolution"] : ""));
    onMutated?.();
    return;
  }

  if (url.pathname === "/api/invoices/email-transport" && req.method === "GET") {
    sendJson(res, 200, invoicing.emailInfo(actor));
    return;
  }

  const segments = pathSegments(url, /^\/api\/invoices\/?/);
  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, invoicing.listForMatter(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = invoicing.createDraft(actor, matterId, {
      ...(typeof body["dueDate"] === "string" && body["dueDate"] ? { dueDate: body["dueDate"] } : {}),
      ...(typeof body["note"] === "string" && body["note"] ? { note: body["note"] } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  const invoiceId = segments[2];
  if (!invoiceId) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (segments.length === 3 && req.method === "GET") {
    sendJson(res, 200, invoicing.get(actor, matterId, invoiceId));
    return;
  }

  if (segments.length === 4 && req.method === "POST") {
    const body = await readJsonBody(req);
    let result;
    switch (segments[3]) {
      case "lines":
        result = invoicing.addLineItem(actor, matterId, invoiceId, {
          description: String(body["description"] ?? ""),
          source: (body["source"] as LineItemSource) ?? "flat",
          quantityMilli: Number(body["quantityMilli"]),
          unitAmountCents: Number(body["unitAmountCents"]),
        });
        break;
      case "add-time":
        result = invoicing.addTimeFromBillingHours(actor, matterId, invoiceId, Number(body["hourlyRateCents"]));
        break;
      case "send":
        result = invoicing.send(actor, matterId, invoiceId);
        break;
      case "void":
        result = invoicing.void(actor, matterId, invoiceId, String(body["reason"] ?? ""));
        break;
      case "payments":
        result = invoicing.recordPayment(actor, matterId, invoiceId, {
          amountCents: Number(body["amountCents"]),
          method: (body["method"] as PaymentMethod) ?? "other",
          ...(typeof body["reference"] === "string" && body["reference"] ? { reference: body["reference"] } : {}),
        });
        break;
      case "charge":
        result = await invoicing.chargePayment(actor, matterId, invoiceId, {
          amountCents: Number(body["amountCents"]),
          ...(typeof body["instrumentToken"] === "string" && body["instrumentToken"]
            ? { instrumentToken: body["instrumentToken"] }
            : {}),
        });
        break;
      case "pay-from-trust":
        result = invoicing.payFromTrust(actor, matterId, invoiceId, Number(body["amountCents"]));
        break;
      case "remind":
        result = await invoicing.emailReminder(
          actor,
          matterId,
          invoiceId,
          typeof body["to"] === "string" && body["to"] ? body["to"] : undefined,
        );
        break;
      case "email":
        result = await invoicing.emailInvoice(
          actor,
          matterId,
          invoiceId,
          typeof body["to"] === "string" && body["to"] ? body["to"] : undefined,
        );
        break;
      default:
        sendJson(res, 404, { error: "not found" });
        return;
    }
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "pdf" && req.method === "GET") {
    const { filename, data } = await invoicing.renderPdf(actor, matterId, invoiceId);
    sendBinary(res, "application/pdf", filename, data);
    return;
  }

  if (segments.length === 4 && segments[3] === "preview" && req.method === "GET") {
    sendJson(res, 200, invoicing.preview(actor, matterId, invoiceId));
    return;
  }

  if (segments.length === 5 && segments[3] === "lines" && req.method === "DELETE") {
    sendJson(res, 200, invoicing.removeLineItem(actor, matterId, invoiceId, segments[4]!));
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleTimeClockRequest(
  timeClock: TimeClockService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const tz = url.searchParams.get("tz") ?? undefined;
  const segments = pathSegments(url, /^\/api\/time-clock\/?/);

  // Punching is always self-service, so these take no actor id.
  if (segments.length === 1 && (segments[0] === "clock-in" || segments[0] === "clock-out") && req.method === "POST") {
    const body = await readJsonBody(req);
    const note = typeof body["note"] === "string" && body["note"] ? body["note"] : undefined;
    const shift = segments[0] === "clock-in" ? timeClock.clockIn(actor, note) : timeClock.clockOut(actor, note);
    sendJson(res, 200, shift);
    onMutated?.();
    return;
  }

  if (segments.length === 1 && segments[0] === "on-the-clock" && req.method === "GET") {
    sendJson(res, 200, timeClock.whoIsOnTheClock(actor, tz));
    return;
  }

  if (segments.length === 3 && segments[0] === "shifts" && segments[2] === "adjust" && req.method === "POST") {
    const body = await readJsonBody(req);
    const shift = timeClock.adjust(actor, segments[1]!, {
      ...(typeof body["clockInAt"] === "string" && body["clockInAt"] ? { clockInAt: body["clockInAt"] } : {}),
      ...(typeof body["clockOutAt"] === "string" && body["clockOutAt"] ? { clockOutAt: body["clockOutAt"] } : {}),
      reason: String(body["reason"] ?? ""),
    });
    sendJson(res, 200, shift);
    onMutated?.();
    return;
  }

  if (segments.length === 3 && segments[0] === "shifts" && segments[2] === "post-to-payroll" && req.method === "POST") {
    sendJson(res, 200, timeClock.postToPayroll(actor, segments[1]!));
    onMutated?.();
    return;
  }

  if (segments[0] !== "actor" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const actorId = segments[1]!;
  const from = url.searchParams.get("from") ?? undefined;
  const to = url.searchParams.get("to") ?? undefined;

  if (segments.length === 3 && segments[2] === "summary" && req.method === "GET") {
    sendJson(res, 200, timeClock.summary(actor, actorId, tz));
    return;
  }

  if (segments.length === 3 && segments[2] === "shifts" && req.method === "GET") {
    sendJson(res, 200, timeClock.listShifts(actor, actorId, tz, from, to));
    return;
  }

  if (segments.length === 3 && segments[2] === "totals" && req.method === "GET") {
    const kind = (url.searchParams.get("kind") ?? "day") as BucketKind;
    if (!["day", "week", "month"].includes(kind)) {
      sendJson(res, 400, { error: "kind must be day, week or month" });
      return;
    }
    sendJson(res, 200, timeClock.totals(actor, actorId, kind, tz, from, to));
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handlePayrollRequest(
  payroll: PayrollService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/payroll/summary" && req.method === "GET") {
    sendJson(
      res,
      200,
      payroll.summarize(actor, url.searchParams.get("from") ?? "", url.searchParams.get("to") ?? ""),
    );
    onMutated?.();
    return;
  }

  const segments = pathSegments(url, /^\/api\/payroll\/?/);
  if (segments[0] !== "actor" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const actorId = segments[1]!;

  if (segments[2] === "rates") {
    if (req.method === "GET") {
      sendJson(res, 200, payroll.listRates(actor, actorId));
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const result = payroll.setRate(actor, actorId, {
        hourlyCents: Number(body["hourlyCents"]),
        effectiveFrom: String(body["effectiveFrom"] ?? ""),
        ...(typeof body["note"] === "string" && body["note"] ? { note: body["note"] } : {}),
      });
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }
  }

  if (segments[2] === "hours") {
    if (segments.length === 3 && req.method === "GET") {
      sendJson(
        res,
        200,
        payroll.listHours(
          actor,
          actorId,
          url.searchParams.get("from") ?? undefined,
          url.searchParams.get("to") ?? undefined,
        ),
      );
      return;
    }
    if (segments.length === 3 && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = payroll.recordHours(actor, actorId, {
        date: String(body["date"] ?? ""),
        hoursMilli: Number(body["hoursMilli"]),
        description: String(body["description"] ?? ""),
      });
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }
    if (segments.length === 4 && req.method === "DELETE") {
      payroll.deleteHours(actor, actorId, segments[3]!);
      sendJson(res, 200, { ok: true });
      onMutated?.();
      return;
    }
  }

  sendJson(res, 404, { error: "not found" });
}

function handleAnalyticsRequest(analytics: AnalyticsService, res: ServerResponse, actor: Actor, url: URL): void {
  const withinDays = Number(url.searchParams.get("withinDays"));
  const options = Number.isFinite(withinDays) && withinDays > 0 ? { withinDays } : {};

  if (url.pathname === "/api/analytics/caseload") {
    sendJson(res, 200, analytics.caseloadByAttorney(actor));
    return;
  }
  if (url.pathname === "/api/analytics/matter-status") {
    sendJson(res, 200, analytics.matterStatusCounts(actor));
    return;
  }
  if (url.pathname === "/api/analytics/invoice-aging") {
    sendJson(res, 200, analytics.invoiceAging(actor));
    return;
  }
  if (url.pathname === "/api/analytics/utilization-trend") {
    sendJson(res, 200, analytics.utilizationTrend(actor, options));
    return;
  }
  if (url.pathname === "/api/analytics/billable-hours-trend") {
    sendJson(res, 200, analytics.billableHoursTrend(actor, options));
    return;
  }
  sendJson(res, 404, { error: "not found" });
}

/**
 * `POST /api/import/preview` and `POST /api/import/commit`. Both carry
 * the whole CSV as text in a JSON body (the browser reads the file; there
 * is no multipart parsing in this server), so the general request-body
 * ceiling bounds them, and `ImportService` adds its own 5 MB limit.
 */
async function handleImportRequest(
  dataImport: ImportService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (req.method !== "POST" || (url.pathname !== "/api/import/preview" && url.pathname !== "/api/import/commit")) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const body = await readJsonBody(req);
  const mapping =
    body["mapping"] && typeof body["mapping"] === "object" && !Array.isArray(body["mapping"])
      ? Object.fromEntries(Object.entries(body["mapping"] as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string>
      : {};
  const request = {
    kind: body["kind"] as "matters" | "time_entries",
    csv: typeof body["csv"] === "string" ? body["csv"] : "",
    mapping,
    ...(typeof body["fileName"] === "string" ? { fileName: body["fileName"] } : {}),
  };
  if (url.pathname === "/api/import/preview") {
    sendJson(res, 200, dataImport.preview(actor, request));
    return;
  }
  const result = dataImport.commit(actor, {
    ...request,
    fingerprint: typeof body["fingerprint"] === "string" ? body["fingerprint"] : "",
    acknowledgeConflicts: body["acknowledgeConflicts"] === true,
  });
  sendJson(res, 200, result);
  onMutated?.();
}

async function handleTrustRequest(
  trust: TrustService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  // Reconciliation is firm-wide, so it isn't nested under a matter id.
  if (url.pathname === "/api/trust/reconcile" && req.method === "POST") {
    const body = await readJsonBody(req);
    sendJson(res, 200, trust.reconcile(actor, Number(body["bankBalanceCents"])));
    onMutated?.();
    return;
  }

  const segments = pathSegments(url, /^\/api\/trust\/?/);
  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, trust.getMatterLedger(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = trust.record(actor, matterId, {
      type: body["type"] as Exclude<TrustEntryType, "reversal">,
      amountCents: Number(body["amountCents"]),
      description: String(body["description"] ?? ""),
      ...(typeof body["reference"] === "string" && body["reference"] ? { reference: body["reference"] } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "reverse" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = trust.reverse(actor, matterId, segments[2]!, String(body["reason"] ?? ""));
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

/**
 * `GET /api/client-portal/matters` (the client's own matter list),
 * `GET /api/client-portal/matters/:matterId` (one matter's detail — trust
 * balance, non-draft invoices, shared documents), the two download
 * routes for an invoice PDF / a shared document's bytes, and
 * `POST /api/client-portal/matters/:matterId/documents` — the one write
 * path on this surface, letting a client submit a document to the firm.
 * See `ClientPortalService.uploadDocument`'s doc comment for why this
 * one write exists where nothing else here does.
 */
async function handleClientPortalRequest(
  clientPortal: ClientPortalService,
  invoicing: InvoicingService | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/client-portal\/?/);

  if (segments.length === 1 && segments[0] === "limits" && req.method === "GET") {
    sendJson(res, 200, { maxUploadBytes: clientPortal.getMaxUploadBytes() });
    return;
  }

  if (segments.length === 1 && segments[0] === "matters" && req.method === "GET") {
    sendJson(res, 200, clientPortal.listMyMatters(actor));
    return;
  }

  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, clientPortal.getMatter(actor, matterId));
    return;
  }

  if (segments.length === 5 && segments[2] === "invoices" && segments[4] === "preview" && req.method === "GET") {
    sendJson(res, 200, clientPortal.previewInvoice(actor, matterId, segments[3]!));
    return;
  }

  if (segments.length === 5 && segments[2] === "invoices" && segments[4] === "pdf" && req.method === "GET") {
    const { filename, data } = await clientPortal.invoicePdf(actor, matterId, segments[3]!);
    sendBinary(res, "application/pdf", filename, data);
    return;
  }

  if (segments.length === 5 && segments[2] === "invoices" && segments[4] === "checkout-session" && req.method === "POST") {
    if (!invoicing) {
      sendJson(res, 404, { error: "online payment is not configured on this server" });
      return;
    }
    const result = await invoicing.createCheckoutSession(actor, matterId, segments[3]!);
    sendJson(res, 200, result);
    return;
  }

  if (segments.length === 4 && segments[2] === "documents" && req.method === "GET") {
    const doc = clientPortal.getDocument(actor, matterId, segments[3]!);
    sendBinary(res, doc.contentType || "application/octet-stream", doc.fileName, Buffer.from(doc.content, "base64"));
    return;
  }

  if (segments.length === 3 && segments[2] === "documents" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = clientPortal.uploadDocument(actor, matterId, {
      fileName: String(body["fileName"] ?? ""),
      contentType: String(body["contentType"] ?? ""),
      content: String(body["content"] ?? ""),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

/**
 * `GET|POST /api/client-messages/matters/:matterId` — the one surface
 * both a client and staff read and write. `ClientMessagingService`
 * itself picks the right `AccessControl` category by role, so this
 * handler doesn't need to know which kind of actor it's serving.
 */
async function handleClientMessagingRequest(
  clientMessaging: ClientMessagingService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/client-messages\/?/);
  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, clientMessaging.list(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = clientMessaging.post(actor, matterId, String(body["body"] ?? ""), {
      highSensitivity: body["highSensitivity"] === true,
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "high-sensitivity" && req.method === "POST") {
    sendJson(res, 200, clientMessaging.markHighSensitivity(actor, matterId, segments[2]!));
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleMattersRequest(
  matters: MattersService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  // Conflicts screening is firm-wide by design (Rule 1.10 imputation), so
  // it deliberately isn't nested under a matter id.
  if (url.pathname === "/api/conflicts/check" && req.method === "POST") {
    const body = await readJsonBody(req);
    const names = Array.isArray(body["names"]) ? body["names"].map(String) : [];
    // A role the checker doesn't know would screen as no side at all, so
    // it's refused here rather than read as one.
    let roleByName: Record<string, PartyRole> | undefined;
    if (body["roleByName"] && typeof body["roleByName"] === "object" && !Array.isArray(body["roleByName"])) {
      roleByName = {};
      for (const [name, raw] of Object.entries(body["roleByName"] as Record<string, unknown>)) {
        const role = partyRoleFrom(raw);
        if (!role) throw new Error(`the role for '${name}' must be client, adverse or related (got '${String(raw)}')`);
        roleByName[name] = role;
      }
    }
    const result = matters.checkConflicts(actor, {
      names,
      ...(roleByName ? { roleByName } : {}),
      ...(typeof body["excludeMatterId"] === "string" && body["excludeMatterId"]
        ? { excludeMatterId: body["excludeMatterId"] }
        : {}),
    });
    sendJson(res, 200, result);
    // A conflicts check writes an audit entry, so it counts as a mutation.
    onMutated?.();
    return;
  }

  // The firm's whole book screened against itself. POST rather than GET
  // because running it is recorded in the audit log, like a check.
  if (url.pathname === "/api/conflicts/audit" && req.method === "POST") {
    sendJson(res, 200, matters.auditConflicts(actor));
    onMutated?.();
    return;
  }

  // Also firm-wide rather than per-matter: the question is "which closed
  // files are now past their retention period", across everything.
  if (url.pathname === "/api/matters/retention-due" && req.method === "GET") {
    sendJson(res, 200, matters.listRetentionDue(actor));
    return;
  }

  const segments = pathSegments(url, /^\/api\/matters\/?/);

  if (segments.length === 0 && req.method === "GET") {
    sendJson(res, 200, matters.list(actor));
    return;
  }

  const matterId = segments[0];
  if (!matterId) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (segments.length === 1 && req.method === "GET") {
    sendJson(res, 200, matters.get(actor, matterId));
    return;
  }


  if (segments.length === 2 && segments[1] === "close" && req.method === "POST") {
    const body = await readJsonBody(req);
    sendJson(
      res,
      200,
      matters.close(actor, matterId, {
        closingNote: String(body["closingNote"] ?? ""),
        ...(typeof body["retentionYears"] === "number" ? { retentionYears: body["retentionYears"] } : {}),
      }),
    );
    onMutated?.();
    return;
  }

  if (segments.length === 2 && segments[1] === "reopen" && req.method === "POST") {
    const body = await readJsonBody(req);
    sendJson(res, 200, matters.reopen(actor, matterId, String(body["reason"] ?? "")));
    onMutated?.();
    return;
  }

  if (segments.length === 1 && req.method === "PUT") {
    const body = await readJsonBody(req);
    const parties = Array.isArray(body["parties"])
      ? body["parties"].map((p) => {
          const party = p as Record<string, unknown>;
          return {
            name: String(party["name"] ?? ""),
            role: (party["role"] as PartyRole) ?? "related",
            note: typeof party["note"] === "string" && party["note"] ? party["note"] : undefined,
            email: typeof party["email"] === "string" && party["email"] ? party["email"] : undefined,
            phone: typeof party["phone"] === "string" && party["phone"] ? party["phone"] : undefined,
            // true marks, false unmarks, absent keeps what the record says (core/matters.ts).
            ...(typeof party["highSensitivity"] === "boolean" ? { highSensitivity: party["highSensitivity"] } : {}),
          };
        })
      : undefined;
    const keyDates = Array.isArray(body["keyDates"])
      ? body["keyDates"].map((d) => {
          const entry = d as Record<string, unknown>;
          return { label: String(entry["label"] ?? ""), date: String(entry["date"] ?? "") };
        })
      : undefined;
    const result = matters.upsert(actor, matterId, {
      ...(typeof body["title"] === "string" ? { title: body["title"] } : {}),
      ...(typeof body["status"] === "string" ? { status: body["status"] as MatterStatus } : {}),
      ...(typeof body["practiceAreaId"] === "string" ? { practiceAreaId: body["practiceAreaId"] } : {}),
      ...(typeof body["responsibleAttorneyId"] === "string" ? { responsibleAttorneyId: body["responsibleAttorneyId"] } : {}),
      ...(typeof body["description"] === "string" ? { description: body["description"] } : {}),
      ...(typeof body["court"] === "string" ? { court: body["court"] } : {}),
      ...(typeof body["caseNumber"] === "string" ? { caseNumber: body["caseNumber"] } : {}),
      ...(typeof body["opposingCounsel"] === "string" ? { opposingCounsel: body["opposingCounsel"] } : {}),
      ...(typeof body["clientCitizenship"] === "string" ? { clientCitizenship: body["clientCitizenship"] as ClientCitizenship } : {}),
      // Absent keeps the notes; "" clears them (core/matters.ts).
      ...(typeof body["restrictedNotes"] === "string" ? { restrictedNotes: body["restrictedNotes"] } : {}),
      ...(keyDates ? { keyDates } : {}),
      ...(parties ? { parties } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handlePdfReportsRequest(
  pdfReports: PdfReportService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/pdf-reports\/?/);

  if (segments[0] !== "matters" || !segments[1] || !segments[2] || !segments[3]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;
  const documentId = segments[2]!;
  const action = segments[3]!;

  if (action === "draft-report" && req.method === "POST") {
    const result = await pdfReports.draftReportFromDocument(actor, matterId, documentId);
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (action === "condense" && req.method === "POST") {
    const result = await pdfReports.condenseDocument(actor, matterId, documentId);
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleCasesRequest(
  cases: CasesService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  timeline?: MatterTimelineService,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/cases\/?/);

  // One matter's history across every panel, each source behind its own
  // panel's check — see matter-timeline-service.ts.
  if (segments.length === 2 && segments[1] === "timeline" && req.method === "GET") {
    if (!timeline) {
      sendJson(res, 404, { error: "the matter timeline is not configured on this server" });
      return;
    }
    sendJson(res, 200, timeline.timeline(actor, segments[0]!));
    return;
  }

  if (segments.length === 0 && req.method === "GET") {
    sendJson(res, 200, cases.listCases(actor));
    return;
  }

  if (segments.length === 1 && req.method === "GET") {
    sendJson(res, 200, cases.getCase(actor, segments[0]!));
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleMessagingRequest(
  messaging: MessagingService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/messages\/?/);

  if (segments.length === 1 && segments[0] === "announcements" && req.method === "GET") {
    sendJson(res, 200, messaging.listAnnouncements(actor));
    return;
  }

  if (segments.length === 1 && segments[0] === "announcements" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = messaging.postAnnouncement(actor, String(body["body"] ?? ""));
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 1 && segments[0] === "conversations" && req.method === "GET") {
    sendJson(res, 200, messaging.listConversations(actor));
    return;
  }

  if (segments.length === 2 && segments[0] === "conversations" && segments[1] === "direct" && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = messaging.startDirectConversation(actor, String(body["otherActorId"] ?? ""));
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 2 && segments[0] === "conversations" && segments[1] === "group" && req.method === "POST") {
    const body = await readJsonBody(req);
    const memberActorIds = Array.isArray(body["memberActorIds"]) ? body["memberActorIds"].map(String) : [];
    const result = messaging.createGroup(actor, String(body["name"] ?? ""), memberActorIds);
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments[0] === "conversations" && segments[1] && segments[2] === "messages") {
    const conversationId = segments[1]!;
    if (req.method === "GET") {
      sendJson(res, 200, messaging.listMessages(actor, conversationId));
      return;
    }
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const result = messaging.postMessage(actor, conversationId, String(body["body"] ?? ""));
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }
  }

  if (segments[0] === "conversations" && segments[1] && segments[2] === "members") {
    const conversationId = segments[1]!;
    if (req.method === "POST") {
      const body = await readJsonBody(req);
      const result = messaging.addMember(actor, conversationId, String(body["actorId"] ?? ""));
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }
    if (req.method === "DELETE" && segments[3]) {
      const result = messaging.removeMember(actor, conversationId, segments[3]!);
      sendJson(res, 200, result);
      onMutated?.();
      return;
    }
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleStaffScheduleRequest(
  staffSchedule: StaffScheduleService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/staff-schedule\/?/);

  if (segments[0] === "date" && segments[1] && req.method === "GET") {
    sendJson(res, 200, staffSchedule.listForDate(actor, segments[1]!));
    return;
  }

  if (segments[0] === "actor" && segments[1] && segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, staffSchedule.listForActor(actor, segments[1]!));
    return;
  }

  if (segments[0] === "actor" && segments[1] && segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = staffSchedule.setEntry(
      actor,
      segments[1]!,
      String(body["date"] ?? ""),
      body["status"] as StaffScheduleStatus,
      typeof body["note"] === "string" && body["note"] ? body["note"] : undefined,
    );
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments[0] === "actor" && segments[1] && segments.length === 3 && req.method === "DELETE") {
    staffSchedule.removeEntry(actor, segments[1]!, segments[2]!);
    sendJson(res, 200, { ok: true });
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleBillingHoursRequest(
  billingHours: BillingHoursService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  const segments = pathSegments(url, /^\/api\/billing-hours\/?/);

  if (segments.length === 1 && segments[0] === "mine" && req.method === "GET") {
    sendJson(res, 200, billingHours.listMyHours(actor));
    return;
  }

  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, billingHours.listMatterHours(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = billingHours.logHours(actor, matterId, {
      date: String(body["date"] ?? ""),
      hours: Number(body["hours"]),
      description: String(body["description"] ?? ""),
      highSensitivity: body["highSensitivity"] === true,
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 4 && segments[3] === "high-sensitivity" && req.method === "POST") {
    sendJson(res, 200, billingHours.markHighSensitivity(actor, matterId, segments[2]!));
    onMutated?.();
    return;
  }

  if (segments.length === 3 && req.method === "DELETE") {
    billingHours.deleteEntry(actor, matterId, segments[2]!);
    sendJson(res, 200, { ok: true });
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleResearchRequest(
  research: ResearchService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/research/search" && req.method === "GET") {
    const results = await research.search(actor, url.searchParams.get("q") ?? "");
    sendJson(res, 200, results);
    return;
  }

  const segments = pathSegments(url, /^\/api\/research\/?/);
  if (segments[0] !== "matters" || !segments[1]) {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const matterId = segments[1]!;

  if (segments.length === 2 && req.method === "GET") {
    sendJson(res, 200, research.listMatterReferences(actor, matterId));
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const body = await readJsonBody(req);
    const result = research.saveReference(actor, matterId, {
      citation: String(body["citation"] ?? ""),
      title: String(body["title"] ?? ""),
      ...(typeof body["url"] === "string" && body["url"] ? { url: body["url"] } : {}),
      ...(typeof body["note"] === "string" && body["note"] ? { note: body["note"] } : {}),
    });
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 3 && req.method === "DELETE") {
    research.deleteReference(actor, matterId, segments[2]!);
    sendJson(res, 200, { ok: true });
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleAssistantRequest(
  assistant: AssistantService,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
): Promise<void> {
  if (url.pathname === "/api/assistant/start" && req.method === "POST") {
    sendJson(res, 200, assistant.start(actor));
    return;
  }

  const segments = pathSegments(url, /^\/api\/assistant\/?/);
  if (segments.length !== 2 || req.method !== "POST") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const sessionId = segments[0]!;

  if (segments[1] === "message") {
    const body = await readJsonBody(req);
    const result = await assistant.sendMessage(actor, sessionId, String(body["text"] ?? ""));
    sendJson(res, 200, result);
    return;
  }

  if (segments[1] === "end") {
    assistant.end(actor, sessionId);
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

/**
 * `/api/voice/*` — the real-call telephony surface, deliberately handled
 * outside the normal `resolveActor()`/cookie-session flow: Twilio's
 * webhooks aren't a Docket user, so there's no cookie or
 * `x-system-api-key` to check. `verifyTwilioSignature` is the entire auth
 * story for `/api/voice/twilio/*`; `/api/voice/audio/:clipId` is
 * intentionally public (Twilio's own media fetcher doesn't sign its
 * requests either) but only ever serves a short-lived, unguessable clip
 * id — see `receptionist/audio-clip-store.ts`.
 */
async function handleVoiceRequest(
  config: { voiceCalls: VoiceCallSessions | undefined; audioClips: AudioClipStore | undefined; twilio: TwilioVoiceConfig | undefined },
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  if (url.pathname.startsWith("/api/voice/audio/")) {
    if (!config.audioClips) {
      sendJson(res, 404, { error: "voice audio is not configured on this server" });
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    const clipId = url.pathname.slice("/api/voice/audio/".length);
    const clip = config.audioClips.get(clipId);
    if (!clip) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    res.writeHead(200, { "Content-Type": clip.contentType, ...SECURITY_HEADERS });
    res.end(clip.data);
    return;
  }

  if (!url.pathname.startsWith("/api/voice/twilio/")) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (!config.voiceCalls || !config.audioClips || !config.twilio) {
    sendJson(res, 404, { error: "the telephony integration is not configured on this server" });
    return;
  }
  const { voiceCalls, audioClips, twilio } = config;

  if (req.method !== "POST") {
    sendJson(res, 405, { error: "method not allowed" });
    return;
  }

  const formParams = await readFormBody(req);
  const signature = firstHeader(req.headers["x-twilio-signature"]);
  const fullUrl = `${twilio.publicBaseUrl}${url.pathname}`;
  if (!verifyTwilioSignature({ authToken: twilio.authToken, url: fullUrl, formParams, signature })) {
    sendJson(res, 403, { error: "invalid Twilio signature" });
    return;
  }

  const callPath = (callSid: string, step: string) => `${twilio.publicBaseUrl}/api/voice/twilio/${encodeURIComponent(callSid)}/${step}`;
  const audioUrl = (clipId: string) => `${twilio.publicBaseUrl}/api/voice/audio/${clipId}`;
  // The number the call came from, on every Twilio webhook. A withheld one
  // is left out rather than recorded as a number nobody can call.
  const callerNumber = callerNumberFrom(formParams["From"]);

  // Speaks a reply — synthesized audio when there is some, otherwise
  // Twilio's own voice — then listens, hangs up or transfers.
  const respond = (callSid: string, reply: VoiceLineReply) => {
    const clipId = Buffer.isBuffer(reply.audio) ? audioClips.store(reply.audio, "audio/wav") : undefined;
    const then =
      reply.next === "listen"
        ? { kind: "listen" as const, recordingActionUrl: callPath(callSid, "recording") }
        : reply.next === "transfer" && twilio.transferNumber
          ? { kind: "transfer" as const, number: twilio.transferNumber, dialActionUrl: callPath(callSid, "dial-result") }
          : { kind: "hangup" as const };
    sendXml(res, 200, twimlRespond({ audioUrl: clipId ? audioUrl(clipId) : undefined, text: reply.text, then }));
  };

  // Anything that breaks below still has to answer with TwiML, or Twilio
  // plays its own error tone. The call is ended and written down with what
  // is known — the number and any triggers so far — and the caller hears
  // that someone will call back, in Twilio's own voice (`<Say>`): the one
  // place the carrier's voice is used, since what broke may be ours. If
  // even that fails, a fixed line that still says how to get help.
  const errorFallbackXml = `<?xml version="1.0" encoding="UTF-8"?><Response><Say>Sorry, something went wrong on our end. Please call us back. If anyone is in immediate danger, please hang up and call 911.</Say><Hangup /></Response>`;
  const interrupted = (callSid: string, reason: "unheard" | "interrupted" = "interrupted") => {
    try {
      respond(callSid, voiceCalls.interrupted(callSid, { number: callerNumber, reason }));
    } catch {
      sendXml(res, 200, errorFallbackXml);
    }
  };

  if (url.pathname === "/api/voice/twilio/incoming") {
    const callSid = formParams["CallSid"];
    if (!callSid) {
      sendJson(res, 400, { error: "CallSid is required" });
      return;
    }
    try {
      respond(callSid, await voiceCalls.start(callSid, { number: callerNumber }));
    } catch {
      interrupted(callSid);
    }
    return;
  }

  const segments = pathSegments(url, /^\/api\/voice\/twilio\/?/);
  if (segments.length === 2 && segments[1] === "recording") {
    const callSid = segments[0]!;
    const recordingUrl = formParams["RecordingUrl"];
    if (!recordingUrl) {
      sendJson(res, 400, { error: "RecordingUrl is required" });
      return;
    }
    // The download carries the account's credentials, so it goes only to
    // Twilio's own host; anything else is treated as a recording we
    // couldn't hear, and nothing is fetched.
    if (!isTwilioRecordingUrl(recordingUrl)) {
      interrupted(callSid, "unheard");
      return;
    }
    try {
      const turn = await voiceCalls.handleTurn(
        callSid,
        async () => ({ data: await downloadTwilioRecording({ recordingUrl, accountSid: twilio.accountSid, authToken: twilio.authToken }), mimeType: "audio/wav" }),
        // A retried webhook for the same recording gets the same answer
        // rather than being taken as the caller's next reply.
        formParams["RecordingSid"] ? { turnKey: formParams["RecordingSid"] } : undefined,
      );
      respond(callSid, turn);
    } catch {
      interrupted(callSid);
    }
    return;
  }

  if (segments.length === 2 && segments[1] === "dial-result") {
    const callSid = segments[0]!;
    const status = formParams["DialCallStatus"] ?? "";
    try {
      respond(callSid, await voiceCalls.transferResult(callSid, status === "completed" || status === "answered"));
    } catch {
      interrupted(callSid);
    }
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

async function handleAppointmentsRequest(
  scheduling: SchedulingService,
  matters: MattersService | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  actor: Actor,
  url: URL,
  onMutated?: () => void,
): Promise<void> {
  if (url.pathname === "/api/appointments/reminders/due" && req.method === "GET") {
    const due = scheduling.getDueReminders(actor);
    // Enrichment only, and only for the system credential: the
    // reminder-sending job needs somewhere to mail the reminder, but no
    // human-facing view of this list currently shows it, so there's no
    // reason to widen what a receptionist/paralegal session gets back.
    // Best-effort — a matter with no client email on record (or no
    // MattersService configured at all) just sends nothing for that item.
    const enriched = due.map(({ appointment, reminder }) => ({
      appointment:
        actor.role === "system" && matters
          ? {
              ...appointment,
              recipientEmail: matters.clientEmailFor(actor, appointment.matterId),
              recipientPhone: matters.clientPhoneFor(actor, appointment.matterId),
            }
          : appointment,
      reminder,
    }));
    sendJson(res, 200, enriched);
    return;
  }

  const segments = pathSegments(url, /^\/api\/appointments\/?/);

  if (segments.length === 0 && req.method === "GET") {
    const matterId = url.searchParams.get("matterId");
    const attorneyId = url.searchParams.get("attorneyId");
    const result =
      url.searchParams.get("pendingCalendarSync") === "true"
        ? scheduling.listPendingCalendarSync(actor)
        : matterId
          ? scheduling.listByMatter(actor, matterId)
          : attorneyId
            ? scheduling.listByAttorney(actor, attorneyId)
            : scheduling.listAll(actor);
    sendJson(res, 200, result);
    return;
  }

  if (segments.length === 0 && req.method === "POST") {
    const body = await readJsonBody(req);
    const appointment = scheduling.scheduleConsultation(actor, {
      matterId: String(body["matterId"] ?? ""),
      startTime: appointmentInstant(body["startTime"], "startTime"),
      ...(typeof body["durationMinutes"] === "number" ? { durationMinutes: body["durationMinutes"] } : {}),
      ...(typeof body["type"] === "string" ? { type: body["type"] as AppointmentType } : {}),
      ...(typeof body["attorneyId"] === "string" ? { attorneyId: body["attorneyId"] } : {}),
      ...(typeof body["practiceAreaId"] === "string" ? { practiceAreaId: body["practiceAreaId"] } : {}),
      allowOutsideBusinessHours: body["allowOutsideBusinessHours"] === true,
    });
    sendJson(res, 200, appointment);
    onMutated?.();
    return;
  }

  const id = segments[0];
  if (!id) {
    sendJson(res, 404, { error: "not found" });
    return;
  }

  if (segments.length === 1 && req.method === "GET") {
    const appointment = scheduling.get(actor, id);
    if (!appointment) {
      sendJson(res, 404, { error: `no appointment '${id}'` });
      return;
    }
    sendJson(res, 200, appointment);
    return;
  }

  if (segments.length === 2 && req.method === "POST") {
    const action = segments[1];
    const body = await readJsonBody(req);
    let result;
    switch (action) {
      case "reschedule":
        result = scheduling.reschedule(actor, id, {
          newStartTime: appointmentInstant(body["newStartTime"], "newStartTime"),
          allowOutsideBusinessHours: body["allowOutsideBusinessHours"] === true,
        });
        break;
      case "cancel":
        result = scheduling.cancel(actor, id, typeof body["reason"] === "string" ? body["reason"] : undefined);
        break;
      case "complete":
        result = scheduling.complete(actor, id);
        break;
      case "calendar-sync":
        // The calendar-push sync engine's write-back — system-role only,
        // same credential confirmDeadline requires for a calendar_system
        // source. Records the vendor's event id (or clears it once a
        // cancelled appointment's event has been deleted there).
        result = scheduling.recordCalendarSync(
          actor,
          id,
          typeof body["calendarEventId"] === "string" ? body["calendarEventId"] : undefined,
        );
        break;
      default:
        sendJson(res, 404, { error: "not found" });
        return;
    }
    sendJson(res, 200, result);
    onMutated?.();
    return;
  }

  if (segments.length === 3 && segments[1] === "reminders" && req.method === "POST") {
    const appointment = scheduling.markReminderSent(actor, id, segments[2]!);
    sendJson(res, 200, appointment);
    onMutated?.();
    return;
  }

  sendJson(res, 404, { error: "not found" });
}
