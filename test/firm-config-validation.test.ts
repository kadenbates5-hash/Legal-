import { describe, expect, it } from "vitest";
import { checkedFirmConfig, isWithinBusinessHours, type FirmConfig } from "../src/config/firm-config.js";
import { ReceptionistChatSession } from "../src/receptionist/chat-agent.js";
import { Router } from "../src/core/router.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";

/**
 * The firm config file was read as JSON and trusted. A file without
 * businessHours or branding made the receptionist throw on its first line;
 * days written as names or a time written "9am" meant the firm was never
 * open. It's now checked once at boot.
 */
const good = {
  firmName: "Reyes & Okafor LLP",
  attorneys: [{ id: "a1", name: "Ada Reyes", practiceAreaIds: ["criminal-law"] }],
  businessHours: { timezone: "America/New_York", open: "09:00", close: "17:30", days: [1, 2, 3, 4, 5] },
  branding: { tone: "warm", greeting: "Thanks for calling Reyes & Okafor." },
  jurisdictionRecordingConsent: "two-party-consent",
  letterhead: { addressLines: ["1 Main St", "Springfield"], phone: "+1 555 0100", billingEmail: "billing@reyes.example" },
  fileRetentionYears: 7,
};

function session(firmConfig: FirmConfig) {
  const auditLog = new AuditLog();
  return new ReceptionistChatSession({
    matterId: "m1",
    module: criminalLawModule,
    router: new Router(new AccessControl(auditLog), auditLog),
    actor: { id: "r1", role: "receptionist" },
    firmConfig,
  });
}

describe("a firm config that's right", () => {
  it("comes back as given", () => {
    const { config, warnings } = checkedFirmConfig(good);
    expect(config).toEqual(good);
    expect(warnings).toEqual([]);
  });

  it("reads weekday names as days, and fills in what's optional", () => {
    const { config } = checkedFirmConfig({
      firmName: "Harbour Legal",
      businessHours: { timezone: "Australia/Sydney", open: "08:30", close: "24:00", days: ["Mon", "tuesday", "Wed", "mon"] },
      jurisdictionRecordingConsent: "one-party-consent",
    });
    expect(config.businessHours.days).toEqual([1, 2, 3]);
    expect(config.attorneys).toEqual([]);
    expect(config.branding).toEqual({ tone: "neutral", greeting: "" });
    // Names used to mean "never open": Monday 10am in Sydney is open now.
    expect(isWithinBusinessHours(config, new Date("2026-11-29T23:00:00Z"))).toBe(true);
  });

  it("warns about a key it doesn't know rather than ignoring it silently", () => {
    const { warnings } = checkedFirmConfig({ ...good, busnessHours: {} });
    expect(warnings).toEqual([expect.stringContaining('"busnessHours" isn\'t a setting')]);
  });
});

describe("a firm config with mistakes", () => {
  const problems = (raw: unknown) => {
    try {
      checkedFirmConfig(raw, "FIRM_CONFIG_FILE (firm.json)");
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  };

  it("lists every problem in one message", () => {
    const message = problems({
      firmName: " ",
      attorneys: [{ id: "a1" }, { id: "A1", name: "Dup" }],
      businessHours: { timezone: "Eastern", open: "9am", close: "17:00", days: [1, 9, "Funday"] },
      branding: { tone: "chirpy", greeting: 4 },
      jurisdictionRecordingConsent: "two-party",
      letterhead: { billingEmail: "billing at reyes" },
    });
    expect(message).toMatch(/^FIRM_CONFIG_FILE \(firm\.json\) has 11 problems:/);
    for (const expected of [
      "firmName is required",
      "attorneys[0].name is required",
      'attorneys[1].id "A1" is listed twice',
      'businessHours.timezone "Eastern" isn\'t a time zone',
      'businessHours.open must be a 24-hour time such as "09:00" (got "9am")',
      "businessHours.days has 9",
      'businessHours.days has "Funday"',
      "branding.tone must be one of formal, warm, neutral",
      "branding.greeting must be text",
      'jurisdictionRecordingConsent must be "one-party-consent" or "two-party-consent" (got "two-party")',
      'letterhead.billingEmail "billing at reyes" doesn\'t look like an email address',
    ]) {
      expect(message).toContain(expected);
    }
  });

  it("insists on business hours and the recording-consent rule", () => {
    const { businessHours: _h, jurisdictionRecordingConsent: _c, ...missing } = good;
    const message = problems(missing);
    expect(message).toContain("businessHours is required");
    expect(message).toContain("jurisdictionRecordingConsent must be");
  });

  it("refuses hours that never open", () => {
    expect(problems({ ...good, businessHours: { ...good.businessHours, open: "18:00", close: "09:00" } })).toContain("must be before businessHours.close");
    expect(problems({ ...good, businessHours: { ...good.businessHours, days: [] } })).toContain("businessHours.days must list the days");
  });

  it("refuses something that isn't an object at all", () => {
    expect(problems([])).toMatch(/must be a JSON object \(got a list\)/);
    expect(problems(null)).toMatch(/got null/);
  });
});

describe("why the receptionist needs it", () => {
  it("couldn't even greet a caller on a config without branding; a checked one always can", () => {
    const { branding: _b, ...noBranding } = good;
    expect(() => session(noBranding as unknown as FirmConfig).greet()).toThrow(TypeError);
    const { config } = checkedFirmConfig(noBranding);
    expect(session(config).greet()).toMatch(/\?/);
  });
});
