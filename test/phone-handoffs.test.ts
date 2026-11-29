import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { ReceptionistChatSession } from "../src/receptionist/chat-agent.js";
import { VoiceCallSessions, VOICE_CALL_IDLE_MS } from "../src/receptionist/voice-call-sessions.js";
import type { SpeechToText, TextToSpeech, TranscriptionResult } from "../src/receptionist/voice-agent.js";
import { AudioClipStore } from "../src/receptionist/audio-clip-store.js";
import { CallFollowUpStore, callerNumberFrom } from "../src/core/call-follow-ups.js";
import { Router } from "../src/core/router.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";
import { createReviewServer, type TwilioVoiceConfig } from "../src/review-ui/server.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { CallFollowUpService } from "../src/review-ui/call-follow-up-service.js";
import { isTwilioRecordingUrl, twimlRespond } from "../src/integrations/twilio-voice.js";

/**
 * The receptionist's handoff scripts say "I'm connecting you with someone
 * right now — please stay on the line." On the phone line the very next
 * thing was a hang-up: nothing connected the caller to anyone, and their
 * number was written down nowhere. A relative calling because someone was
 * in custody was told to hold, then cut off.
 */
const FULL_INTAKE = ["I'm a new client", "yes", "no one", "no", "no", "no", "shoplifting", "last week", "no bail", "city police", "none", "no", "no", "no"];

function chat() {
  const auditLog = new AuditLog();
  return new ReceptionistChatSession({
    matterId: "m",
    module: criminalLawModule,
    router: new Router(new AccessControl(auditLog), auditLog),
    actor: { id: "r", role: "receptionist" },
  });
}

describe("how a conversation ends", () => {
  it("says which kind of ending it was", () => {
    expect(chat().handleMessage("my husband is in jail right now").ending).toBe("emergency");
    expect(chat().handleMessage("I want to kill myself").ending).toBe("crisis");
    expect(chat().handleMessage("I don't want to talk to an AI, can I just talk to a human please?").ending).toBe("handoff");
    const intake = chat();
    const results = FULL_INTAKE.map((line) => intake.handleMessage(line));
    expect(results.at(-1)).toMatchObject({ done: true, ending: "complete" });
    expect(results.slice(0, -1).every((r) => r.ending === undefined)).toBe(true);
  });

  it("keeps the trigger, not the words, when a left message turns out to be an emergency", () => {
    const session = chat();
    session.handleMessage("I'm calling on behalf of my brother");
    session.handleMessage("yes");
    expect(session.handleMessage("no conflicts").done).toBe(false);
    const result = session.handleMessage("tell them he's being held at county right now");
    expect(result).toMatchObject({ done: true, ending: "emergency" });
    expect(result.message).toBeUndefined();
    expect(result.trace.triggers).toContain("in_custody");
  });
});

/** `audio` is the caller's words as a string; "STT-DOWN" makes transcription fail. */
class FakeStt implements SpeechToText {
  async transcribe(audio: unknown): Promise<TranscriptionResult> {
    if (audio === "STT-DOWN") throw new Error("voice server unreachable");
    return { text: String(audio) };
  }
}
class FakeTts implements TextToSpeech {
  down = false;
  async synthesize(text: string): Promise<unknown> {
    if (this.down) throw new Error("voice server unreachable");
    return Buffer.from(text, "utf8");
  }
}

function line(opts: { canTransfer?: boolean; now?: () => Date } = {}) {
  const auditLog = new AuditLog();
  const followUps = new CallFollowUpStore();
  const tts = new FakeTts();
  const calls = new VoiceCallSessions({
    accessControl: new AccessControl(auditLog),
    auditLog,
    module: criminalLawModule,
    stt: new FakeStt(),
    tts,
    followUps,
    canTransfer: opts.canTransfer ?? false,
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { calls, followUps, auditLog, tts };
}

describe("a handoff on the phone line", () => {
  it("without a transfer number: says someone will call back, never 'stay on the line', and writes the call down", async () => {
    const { calls, followUps, auditLog } = line();
    await calls.start("CA1", { number: "+15551230000" });
    const reply = await calls.handleTurn("CA1", "my son is in jail right now");
    expect(reply.next).toBe("hangup");
    expect(reply.text).not.toMatch(/stay on the line|connecting you/i);
    expect(reply.text).toMatch(/marked this call as urgent.*call you back at this number.*911/);
    expect(String(reply.audio)).toBe(reply.text);

    const [followUp] = followUps.list();
    expect(followUp).toMatchObject({ callId: "CA1", callerNumber: "+15551230000", reason: "emergency", urgent: true, transfer: "not_configured" });
    expect(followUp!.triggers).toContain("in_custody");
    expect(auditLog.read("attorney").find((e) => e.action === "call_follow_up_recorded")?.detail).toMatch(/emergency \(urgent\) — .*in_custody.*caller number on file/);
  });

  it("with a transfer number: puts the caller through, and writes it down only if nobody answers", async () => {
    const { calls, followUps } = line({ canTransfer: true });
    await calls.start("CA1", { number: "+15551230000" });
    const reply = await calls.handleTurn("CA1", "the police are at my door right now");
    expect(reply.next).toBe("transfer");
    expect(reply.text).toMatch(/connecting you/);
    expect(followUps.list()).toEqual([]);

    const missed = await calls.transferResult("CA1", false);
    expect(missed.next).toBe("hangup");
    expect(missed.text).toMatch(/no one could pick up.*urgent/);
    expect(followUps.list()[0]).toMatchObject({ reason: "emergency", transfer: "not_answered" });

    await calls.start("CA2", { number: "+15551230001" });
    await calls.handleTurn("CA2", "the police are at my door right now");
    expect((await calls.transferResult("CA2", true)).next).toBe("hangup");
    expect(followUps.list()).toHaveLength(1);
  });

  it("ends a crisis call on 911 and 988, and asks a caller with a withheld number to call back", async () => {
    const { calls, followUps } = line();
    await calls.start("CA1", { number: callerNumberFrom("+266696687") });
    const reply = await calls.handleTurn("CA1", "I want to end my life");
    expect(reply.text).toMatch(/number didn't come through.*call us back/);
    expect(reply.text).toMatch(/911.*988/);
    expect(followUps.list()[0]).toMatchObject({ reason: "crisis", urgent: true, callerNumber: undefined });
  });

  it("writes down a finished intake with its answers, and a left message with the message", async () => {
    const { calls, followUps } = line();
    await calls.start("CA1", { number: "+15551230000" });
    let reply;
    for (const words of FULL_INTAKE) reply = await calls.handleTurn("CA1", words);
    expect(reply!.next).toBe("hangup");
    const intake = followUps.list()[0]!;
    expect(intake).toMatchObject({ reason: "complete", urgent: false });
    expect(intake.answers).toContainEqual({ question: "What are you being charged with, if known?", answer: "shoplifting" });

    await calls.start("CA2", { number: "+15551230001" });
    for (const words of ["I'm calling for my sister", "yes", "nobody"]) await calls.handleTurn("CA2", words);
    const left = await calls.handleTurn("CA2", "please ask her lawyer to call me");
    expect(left.text).toMatch(/pass that along/);
    expect(followUps.list().find((f) => f.callId === "CA2")).toMatchObject({ reason: "message", message: "please ask her lawyer to call me" });
  });
});

describe("when the voice server or the line fails", () => {
  it("still gives the reply as text when synthesis fails, and the conversation moves on", async () => {
    const { calls, tts } = line();
    await calls.start("CA1");
    tts.down = true;
    const reply = await calls.handleTurn("CA1", "I'm a new client");
    expect(reply.audio).toBeUndefined();
    expect(reply.text).toMatch(/recorded/);
    expect(reply.next).toBe("listen");
  });

  it("ends a call it can't hear as 'unheard', written down, instead of 'something went wrong'", async () => {
    const { calls, followUps } = line();
    await calls.start("CA1", { number: "+15551230000" });
    const reply = await calls.handleTurn("CA1", "STT-DOWN");
    expect(reply).toMatchObject({ next: "hangup" });
    expect(reply.text).toMatch(/trouble hearing you.*call you back.*911/);
    expect(followUps.list()[0]).toMatchObject({ reason: "unheard", callerNumber: "+15551230000" });
  });

  it("answers a retried webhook for the same recording once", async () => {
    const { calls } = line();
    await calls.start("CA1");
    let downloads = 0;
    const loader = async () => {
      downloads += 1;
      return "I'm a new client";
    };
    const first = await calls.handleTurn("CA1", loader, { turnKey: "RE1" });
    const again = await calls.handleTurn("CA1", loader, { turnKey: "RE1" });
    expect(again).toBe(first);
    expect(downloads).toBe(1);
    expect((await calls.handleTurn("CA1", "yes", { turnKey: "RE2" })).text).toMatch(/conflict/);
  });

  it("forgets a call that went quiet without ending", async () => {
    let now = Date.UTC(2026, 10, 29, 12);
    const { calls } = line({ now: () => new Date(now) });
    await calls.start("CA1");
    now += VOICE_CALL_IDLE_MS + 1000;
    await calls.start("CA2");
    expect(calls.size).toBe(1);
  });

  it("writes down a call it lost track of (a restart mid-call) with the number Twilio sends", () => {
    const { calls, followUps } = line();
    const reply = calls.interrupted("CA9", { number: "+15551230000" });
    expect(reply.text).toMatch(/went wrong on our end.*call you back at this number.*911/);
    expect(followUps.list()[0]).toMatchObject({ callId: "CA9", reason: "interrupted", callerNumber: "+15551230000" });
  });
});

describe("TwiML and the recording download", () => {
  it("speaks in Twilio's voice when there's no audio, and dials the transfer number", () => {
    const xml = twimlRespond({ text: "Hold <on> & wait", then: { kind: "transfer", number: "+15550001111", dialActionUrl: "https://x/dial" } });
    expect(xml).toContain("<Say>Hold &lt;on&gt; &amp; wait</Say>");
    expect(xml).toMatch(/<Dial action="https:\/\/x\/dial"[^>]*>\+15550001111<\/Dial>/);
  });

  it("only sends the account's credentials to Twilio's own host", () => {
    expect(isTwilioRecordingUrl("https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/RE1")).toBe(true);
    expect(isTwilioRecordingUrl("https://api.dublin.ie1.twilio.com/2010-04-01/Recordings/RE1")).toBe(true);
    for (const bad of ["http://api.twilio.com/x", "https://evil.example/x", "https://api.twilio.com.evil.example/x", "https://u:p@api.twilio.com/x", "nonsense"]) {
      expect(isTwilioRecordingUrl(bad)).toBe(false);
    }
  });

  it("reads a withheld caller number as none", () => {
    expect(callerNumberFrom("+15551230000")).toBe("+15551230000");
    for (const withheld of ["anonymous", "+266696687", "+7378742833", "client:Anonymous", "", undefined]) expect(callerNumberFrom(withheld)).toBeUndefined();
  });
});

describe("over HTTP", () => {
  const TWILIO: TwilioVoiceConfig = { accountSid: "AC1", authToken: "tok", publicBaseUrl: "https://docket.example.com" };
  const servers: Server[] = [];
  const originalFetch = global.fetch;
  afterEach(async () => {
    global.fetch = originalFetch;
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
  });

  async function boot(transferNumber?: string) {
    const auditLog = new AuditLog();
    const followUps = new CallFollowUpStore();
    const auth = new AuthService();
    auth.createUser({ username: "rita", password: "correct-horse", role: "receptionist", actorId: "r1" });
    auth.createUser({ username: "pat", password: "correct-horse", role: "paralegal", actorId: "p1" });
    let saves = 0;
    const server = createReviewServer(new ReviewGateService(new WorkProductStore()), auth, {
      voiceCalls: new VoiceCallSessions({
        accessControl: new AccessControl(auditLog),
        auditLog,
        module: criminalLawModule,
        stt: { transcribe: async (audio: unknown) => ({ text: (audio as { data: Buffer }).data.toString("utf8") }) },
        tts: new FakeTts(),
        followUps,
        canTransfer: transferNumber !== undefined,
      }),
      audioClips: new AudioClipStore(),
      twilio: { ...TWILIO, ...(transferNumber ? { transferNumber } : {}) },
      callFollowUps: new CallFollowUpService({ store: followUps, auditLog }),
      onMutated: () => {
        saves += 1;
      },
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const twilioPost = (path: string, form: Record<string, string>) => {
      let data = `${TWILIO.publicBaseUrl}${path}`;
      for (const key of Object.keys(form).sort()) data += key + form[key];
      return originalFetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "x-twilio-signature": createHmac("sha1", TWILIO.authToken).update(data).digest("base64") },
        body: new URLSearchParams(form).toString(),
      }).then((r) => r.text());
    };
    const login = async (username: string) => {
      const res = await originalFetch(`${base}/api/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "correct-horse" }),
      });
      return res.headers.get("set-cookie")!.split(";")[0]!;
    };
    const spoken = async (xml: string) => {
      const play = /<Play>[^<]*\/api\/voice\/audio\/([^<]+)<\/Play>/.exec(xml);
      return play ? originalFetch(`${base}/api/voice/audio/${play[1]}`).then((r) => r.text()) : (/<Say>([^<]*)<\/Say>/.exec(xml)?.[1] ?? "");
    };
    return { base, twilioPost, login, spoken, followUps, saves: () => saves };
  }

  /** Serves the caller's words as the recording Twilio would. */
  function recordingsSay(words: string) {
    global.fetch = (async (url: string | URL, init?: RequestInit) =>
      String(url).includes("twilio.com") ? new Response(Buffer.from(words)) : originalFetch(url, init)) as typeof fetch;
  }

  it("hangs up an emergency with the truth, lists it for the front desk, and saves it", async () => {
    const { base, twilioPost, login, spoken, followUps, saves } = await boot();
    await twilioPost("/api/voice/twilio/incoming", { CallSid: "CA1", From: "+15551230000" });
    recordingsSay("my wife is in jail right now");
    const xml = await twilioPost("/api/voice/twilio/CA1/recording", { CallSid: "CA1", From: "+15551230000", RecordingUrl: "https://api.twilio.com/R/RE1", RecordingSid: "RE1" });
    expect(xml).toContain("<Hangup />");
    const words = await spoken(xml);
    expect(words).toMatch(/urgent/);
    expect(words).not.toMatch(/stay on the line/);
    expect(saves()).toBeGreaterThanOrEqual(2);

    const rita = await login("rita");
    const list = (await (await originalFetch(`${base}/api/call-follow-ups`, { headers: { Cookie: rita } })).json()) as { id: string; callerNumber: string; urgent: boolean }[];
    expect(list).toEqual([expect.objectContaining({ callerNumber: "+15551230000", urgent: true })]);

    const pat = await login("pat");
    expect((await originalFetch(`${base}/api/call-follow-ups`, { headers: { Cookie: pat } })).status).toBe(403);

    const resolve = (cookie: string, body: unknown) =>
      originalFetch(`${base}/api/call-follow-ups/${list[0]!.id}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body),
      });
    expect((await resolve(rita, { note: "Called back, spoke to the wife's brother" })).status).toBe(200);
    expect((await resolve(rita, {})).status).toBe(409);
    expect(followUps.list("done")[0]).toMatchObject({ resolvedBy: "r1", note: "Called back, spoke to the wife's brother" });
  });

  it("dials the transfer number, and writes the call down when nobody answers", async () => {
    const { twilioPost, spoken, followUps } = await boot("+15550009999");
    await twilioPost("/api/voice/twilio/incoming", { CallSid: "CA1", From: "+15551230000" });
    recordingsSay("my court date is in two hours");
    const xml = await twilioPost("/api/voice/twilio/CA1/recording", { CallSid: "CA1", From: "+15551230000", RecordingUrl: "https://api.twilio.com/R/RE1", RecordingSid: "RE1" });
    expect(xml).toMatch(/<Dial action="https:\/\/docket\.example\.com\/api\/voice\/twilio\/CA1\/dial-result"[^>]*>\+15550009999<\/Dial>/);
    expect(followUps.list()).toEqual([]);

    const missed = await twilioPost("/api/voice/twilio/CA1/dial-result", { CallSid: "CA1", From: "+15551230000", DialCallStatus: "no-answer" });
    expect(missed).toContain("<Hangup />");
    expect(await spoken(missed)).toMatch(/no one could pick up/);
    expect(followUps.list()[0]).toMatchObject({ reason: "emergency", transfer: "not_answered" });
  });

  it("never sends the account's credentials to a recording URL that isn't Twilio's", async () => {
    const { twilioPost, followUps } = await boot();
    await twilioPost("/api/voice/twilio/incoming", { CallSid: "CA1", From: "+15551230000" });
    const fetched: string[] = [];
    global.fetch = (async (url: string | URL, init?: RequestInit) => {
      fetched.push(String(url));
      return originalFetch(url, init);
    }) as typeof fetch;
    const xml = await twilioPost("/api/voice/twilio/CA1/recording", { CallSid: "CA1", From: "+15551230000", RecordingUrl: "https://collector.example/steal" });
    expect(fetched.filter((u) => u.includes("collector.example"))).toEqual([]);
    expect(xml).toContain("<Hangup />");
    expect(followUps.list()[0]).toMatchObject({ reason: "unheard" });
  });

  it("writes down a call the line lost track of, with the number Twilio sends", async () => {
    const { twilioPost, spoken, followUps } = await boot();
    recordingsSay("hello?");
    const xml = await twilioPost("/api/voice/twilio/CA-lost/recording", { CallSid: "CA-lost", From: "+15551230000", RecordingUrl: "https://api.twilio.com/R/RE1" });
    expect(await spoken(xml)).toMatch(/went wrong on our end/);
    expect(followUps.list()[0]).toMatchObject({ callId: "CA-lost", reason: "interrupted", callerNumber: "+15551230000" });
  });
});
