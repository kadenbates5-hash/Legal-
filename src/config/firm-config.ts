import { isTimeZone } from "../core/calendar-date.js";

/**
 * §1 layer 3: firm-level config. Attorney assignments, hours, tone/branding,
 * sign-off rules. Never affects core enforcement (review gates, access
 * control, emergency escalation) — those are code paths, not config knobs.
 */
export interface AttorneyRecord {
  id: string;
  name: string;
  practiceAreaIds: string[];
}

/**
 * What appears on the letterhead of anything a client receives — today
 * the invoice (see `core/invoice-render.ts` and
 * `integrations/invoice-pdf.ts`). Every field is optional: a firm that
 * hasn't filled this in still gets a working, itemised invoice with just
 * its name on it, the same "absent config degrades, never gates"
 * principle the rest of this layer follows.
 */
export interface FirmLetterhead {
  addressLines?: string[];
  phone?: string;
  /** Where a client should reply about a bill. Distinct from the SMTP envelope sender. */
  billingEmail?: string;
  /** Printed under the invoice total — "Payable within 30 days", trust notices, wire details. */
  paymentInstructions?: string;
}

export interface FirmConfig {
  firmName: string;
  letterhead?: FirmLetterhead;
  /**
   * How many years a closed client file is kept, used to stamp a
   * retention date when a matter is closed. Jurisdictions differ
   * substantially (five, six, seven years, or indefinitely for some
   * matter types), so there is deliberately no default — absent, matters
   * close with no retention date rather than one this software invented.
   */
  fileRetentionYears?: number;
  attorneys: AttorneyRecord[];
  businessHours: { timezone: string; open: string; close: string; days: number[] };
  branding: { tone: "formal" | "warm" | "neutral"; greeting: string };
  /** e.g. "two-party-consent" for recording disclosure — see confidentiality.ts callers. */
  jurisdictionRecordingConsent: "one-party-consent" | "two-party-consent";
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/**
 * Timezone-aware business-hours check — `businessHours.timezone` is an
 * IANA zone name, `open`/`close` are `"HH:MM"` in that zone, `days` are
 * weekday indices (0 = Sunday). Never used to gate emergency escalation or
 * any core behavior — only the receptionist's after-hours notice script,
 * consistent with "never affects core enforcement" above.
 */
export function isWithinBusinessHours(config: FirmConfig, at: Date = new Date()): boolean {
  const { timezone, open, close, days } = config.businessHours;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);

  const weekdayName = parts.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? "0");
  const weekday = WEEKDAY_INDEX[weekdayName];

  if (weekday === undefined || !days.includes(weekday)) return false;

  const nowMinutes = hour * 60 + minute;
  const [openHour, openMinute] = open.split(":").map(Number);
  const [closeHour, closeMinute] = close.split(":").map(Number);
  const openMinutes = (openHour ?? 0) * 60 + (openMinute ?? 0);
  const closeMinutes = (closeHour ?? 0) * 60 + (closeMinute ?? 0);

  return nowMinutes >= openMinutes && nowMinutes < closeMinutes;
}

/**
 * The firm config file, checked once at boot (`start.ts`) so a mistake in
 * it stops the server with a plain list of what's wrong.
 *
 * Nothing used to check it. It was read as JSON and trusted to have the
 * shape above, and the places that read it assume that shape:
 *
 * - A file with no `businessHours` or no `branding` made the receptionist
 *   throw a TypeError on its first line, the greeting. On the phone line
 *   that falls back to the carrier's "we're having trouble" and a hang-up,
 *   for every caller, emergencies included.
 * - Days written as names (`["Mon", "Tue"]`) or a time written `"9am"`
 *   meant the firm was never open. Every booking was refused as outside
 *   business hours, and every caller heard the after-hours notice.
 * - A file missing `attorneys` made every booking throw.
 *
 * Forgiving where what was meant is plain: weekday names are read as
 * days, missing `attorneys`/`branding`/`practiceAreaIds` default to
 * empty. Everything else is refused, with every problem in one message
 * rather than one per restart. The recording-consent rule must be said
 * explicitly, because it decides whether a caller is asked for permission
 * before being recorded. `fileRetentionYears` is checked separately
 * (`checkedRetentionYears`, in core). Keys it doesn't know come back as
 * warnings, since a misspelled optional key would otherwise do nothing
 * without a word.
 */
export interface CheckedFirmConfig {
  config: FirmConfig;
  warnings: string[];
}

const FIRM_CONFIG_KEYS = new Set([
  "firmName",
  "letterhead",
  "fileRetentionYears",
  "attorneys",
  "businessHours",
  "branding",
  "jurisdictionRecordingConsent",
]);
const BRANDING_TONES = ["formal", "warm", "neutral"] as const;
const RECORDING_CONSENT_RULES = ["one-party-consent", "two-party-consent"] as const;
const DAY_NAMES: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function minutesOf(time: string): number {
  if (time === "24:00") return 24 * 60;
  const [h, m] = time.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

export function checkedFirmConfig(raw: unknown, source = "the firm config"): CheckedFirmConfig {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!isPlainObject(raw)) {
    throw new Error(`${source} must be a JSON object (got ${raw === null ? "null" : Array.isArray(raw) ? "a list" : typeof raw})`);
  }
  for (const key of Object.keys(raw)) {
    if (!FIRM_CONFIG_KEYS.has(key)) warnings.push(`${source}: "${key}" isn't a setting Docket knows; it was ignored`);
  }

  const firmName = typeof raw["firmName"] === "string" ? raw["firmName"].trim() : "";
  if (!firmName) problems.push("firmName is required");
  else if (firmName.length > 200) problems.push("firmName can be at most 200 characters");

  // attorneys
  const attorneys: AttorneyRecord[] = [];
  if (raw["attorneys"] !== undefined && !Array.isArray(raw["attorneys"])) {
    problems.push("attorneys must be a list");
  } else {
    const seen = new Set<string>();
    ((raw["attorneys"] as unknown[] | undefined) ?? []).forEach((entry, i) => {
      const where = `attorneys[${i}]`;
      if (!isPlainObject(entry)) return void problems.push(`${where} must be an object with an id and a name`);
      const id = typeof entry["id"] === "string" ? entry["id"].trim() : "";
      const name = typeof entry["name"] === "string" ? entry["name"].trim() : "";
      if (!id) problems.push(`${where}.id is required`);
      if (!name) problems.push(`${where}.name is required`);
      if (id && seen.has(id.toLowerCase())) problems.push(`${where}.id "${id}" is listed twice`);
      seen.add(id.toLowerCase());
      const areas = entry["practiceAreaIds"];
      if (areas !== undefined && (!Array.isArray(areas) || areas.some((a) => typeof a !== "string"))) {
        problems.push(`${where}.practiceAreaIds must be a list of practice-area ids`);
      }
      attorneys.push({ id, name, practiceAreaIds: Array.isArray(areas) ? (areas as string[]).map((a) => a.trim()) : [] });
    });
  }

  // businessHours
  let businessHours: FirmConfig["businessHours"] = { timezone: "UTC", open: "09:00", close: "17:00", days: [] };
  const hours = raw["businessHours"];
  if (!isPlainObject(hours)) {
    problems.push('businessHours is required: { "timezone": "America/New_York", "open": "09:00", "close": "17:00", "days": [1, 2, 3, 4, 5] }');
  } else {
    const timezone = typeof hours["timezone"] === "string" ? hours["timezone"].trim() : "";
    if (!timezone) problems.push("businessHours.timezone is required, as an IANA zone such as America/New_York");
    else if (!isTimeZone(timezone)) problems.push(`businessHours.timezone "${timezone}" isn't a time zone this server knows (use an IANA zone such as America/New_York)`);
    const open = typeof hours["open"] === "string" ? hours["open"].trim() : "";
    const close = typeof hours["close"] === "string" ? hours["close"].trim() : "";
    if (!CLOCK_TIME.test(open)) problems.push(`businessHours.open must be a 24-hour time such as "09:00" (got ${JSON.stringify(hours["open"])})`);
    if (!CLOCK_TIME.test(close) && close !== "24:00") {
      problems.push(`businessHours.close must be a 24-hour time such as "17:30" (got ${JSON.stringify(hours["close"])})`);
    }
    if (CLOCK_TIME.test(open) && (CLOCK_TIME.test(close) || close === "24:00") && minutesOf(open) >= minutesOf(close)) {
      problems.push(`businessHours.open (${open}) must be before businessHours.close (${close}); hours past midnight aren't supported`);
    }
    const days: number[] = [];
    if (!Array.isArray(hours["days"]) || hours["days"].length === 0) {
      problems.push("businessHours.days must list the days the firm is open: 0 for Sunday through 6 for Saturday, or day names");
    } else {
      for (const day of hours["days"] as unknown[]) {
        const n = typeof day === "number" ? day : typeof day === "string" ? DAY_NAMES[day.trim().toLowerCase()] : undefined;
        if (n === undefined || !Number.isInteger(n) || n < 0 || n > 6) {
          problems.push(`businessHours.days has ${JSON.stringify(day)}, which isn't a day (0 for Sunday through 6 for Saturday, or a name such as "Mon")`);
        } else if (!days.includes(n)) {
          days.push(n);
        }
      }
    }
    businessHours = { timezone, open, close, days: days.sort((a, b) => a - b) };
  }

  // branding
  let branding: FirmConfig["branding"] = { tone: "neutral", greeting: "" };
  const brand = raw["branding"];
  if (brand !== undefined) {
    if (!isPlainObject(brand)) {
      problems.push("branding must be an object with a tone and a greeting");
    } else {
      const tone = brand["tone"] ?? "neutral";
      if (!(BRANDING_TONES as readonly unknown[]).includes(tone)) problems.push(`branding.tone must be one of ${BRANDING_TONES.join(", ")}`);
      const greeting = brand["greeting"] ?? "";
      if (typeof greeting !== "string") problems.push("branding.greeting must be text");
      else if (greeting.length > 500) problems.push("branding.greeting can be at most 500 characters");
      branding = { tone: tone as FirmConfig["branding"]["tone"], greeting: typeof greeting === "string" ? greeting.trim() : "" };
    }
  }

  // recording consent: said outright, never assumed
  const consent = raw["jurisdictionRecordingConsent"];
  if (!(RECORDING_CONSENT_RULES as readonly unknown[]).includes(consent)) {
    problems.push(
      `jurisdictionRecordingConsent must be "one-party-consent" or "two-party-consent" (got ${JSON.stringify(consent)}). ` +
        "It decides whether a caller is asked for permission before the call is recorded.",
    );
  }

  // letterhead
  let letterhead: FirmLetterhead | undefined;
  const head = raw["letterhead"];
  if (head !== undefined) {
    if (!isPlainObject(head)) {
      problems.push("letterhead must be an object");
    } else {
      letterhead = {};
      const lines = head["addressLines"];
      if (lines !== undefined) {
        if (!Array.isArray(lines) || lines.some((l) => typeof l !== "string" || l.length > 200) || lines.length > 10) {
          problems.push("letterhead.addressLines must be a list of at most 10 lines, each at most 200 characters");
        } else {
          letterhead.addressLines = (lines as string[]).map((l) => l.trim()).filter(Boolean);
        }
      }
      for (const [key, max] of [["phone", 50], ["billingEmail", 254], ["paymentInstructions", 2000]] as const) {
        const value = head[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || value.length > max) {
          problems.push(`letterhead.${key} must be text of at most ${max} characters`);
        } else if (value.trim()) {
          letterhead[key] = value.trim();
        }
      }
      if (letterhead.billingEmail && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(letterhead.billingEmail)) {
        problems.push(`letterhead.billingEmail "${letterhead.billingEmail}" doesn't look like an email address`);
      }
    }
  }

  if (problems.length > 0) {
    // A misspelled key is often why a required one is "missing", so say both.
    const also = warnings.length ? `\nAlso:\n  - ${warnings.join("\n  - ")}` : "";
    throw new Error(`${source} has ${problems.length === 1 ? "a problem" : `${problems.length} problems`}:\n  - ${problems.join("\n  - ")}${also}`);
  }
  return {
    config: {
      firmName,
      attorneys,
      businessHours,
      branding,
      jurisdictionRecordingConsent: consent as FirmConfig["jurisdictionRecordingConsent"],
      ...(letterhead ? { letterhead } : {}),
      ...(raw["fileRetentionYears"] !== undefined ? { fileRetentionYears: raw["fileRetentionYears"] as number } : {}),
    },
    warnings,
  };
}
