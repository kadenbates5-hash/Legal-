import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createAssistantTools } from "../src/assistant/tools.js";
import { AssistantBusyError, AssistantSession } from "../src/assistant/assistant-session.js";
import { WITHHELD_FILE_NAME, WITHHELD_HIGH_SENSITIVITY, WITHHELD_PROTECTIVE_ORDER } from "../src/assistant/restricted-material.js";
import {
  ASSISTANT_IDLE_MS,
  AssistantService,
  MAX_ASSISTANT_MESSAGE_LENGTH,
  MAX_ASSISTANT_SESSIONS_PER_PERSON,
} from "../src/review-ui/assistant-service.js";
import { DraftingService } from "../src/review-ui/drafting-service.js";
import { DocumentsService } from "../src/review-ui/documents-service.js";
import { CasesService } from "../src/review-ui/cases-service.js";
import { ResearchService } from "../src/review-ui/research-service.js";
import { ReviewGateService } from "../src/review-ui/review-service.js";
import { createReviewServer } from "../src/review-ui/server.js";
import { SchedulingService } from "../src/core/scheduling.js";
import { WorkProductStore } from "../src/core/work-product-store.js";
import { DocumentStore } from "../src/core/document-store.js";
import { ResearchLibrary } from "../src/core/research-library.js";
import { AccessControl } from "../src/core/access-control.js";
import { AuditLog } from "../src/core/audit.js";
import { AuthService } from "../src/core/auth.js";
import { PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG } from "../src/core/protective-order.js";
import type { Actor } from "../src/core/types.js";
import { criminalLawModule } from "../src/modules/criminal-law/index.js";
import type { ClaudeClient, ClaudeContentBlock, ClaudeMessage, ClaudeResponse } from "../src/integrations/anthropic.js";
import type { CaseLawSearchClient } from "../src/integrations/courtlistener.js";

/**
 * Whatever an Assistant tool returns is sent to the AI provider with the
 * next request, so it leaves the firm. High-sensitivity material and drafts
 * still flagged protective-order no-distribution used to go with it: an
 * attorney asking "what's on this matter?" sent the informant's debrief.
 */
const attorney: Actor = { id: "a1", role: "attorney" };
const SECRET = "CW-1 is Maria Delgado";
const ORDERED = "Bates 0041-0090 show the wire transfers";

const noSearch: CaseLawSearchClient = { search: async () => [] };

function world() {
  const auditLog = new AuditLog();
  const accessControl = new AccessControl(auditLog);
  const workProductStore = new WorkProductStore();
  const documentStore = new DocumentStore();
  const drafting = new DraftingService({ accessControl, auditLog, module: criminalLawModule, store: workProductStore });
  const documents = new DocumentsService({ accessControl, store: documentStore, auditLog });
  const cases = new CasesService({ accessControl, workProductStore, documentStore });
  const research = new ResearchService({ accessControl, library: new ResearchLibrary(), searchClient: noSearch });
  const reviewGate = new ReviewGateService(workProductStore);
  const toolDeps = { drafting, documents, cases, research, scheduling: new SchedulingService(), reviewGate };

  const informant = drafting.draftFromTemplate(attorney, "m1", { templateId: "engagement_letter", content: `Debrief notes. ${SECRET}.`, highSensitivity: true });
  const ordered = drafting.draftFromTemplate(attorney, "m1", {
    templateId: "engagement_letter",
    content: `Summary of the production. ${ORDERED}.`,
    context: { isProtectiveOrderMaterial: true },
  });
  const ordinary = drafting.draftFromTemplate(attorney, "m1", { templateId: "engagement_letter", content: "Dear client, thank you." });
  const proffer = documents.upload(attorney, "m1", {
    fileName: "Proffer - Maria Delgado.pdf",
    contentType: "application/pdf",
    content: Buffer.from(SECRET).toString("base64"),
    highSensitivity: true,
  });
  const production = documents.upload(attorney, "m1", {
    fileName: "Production vol 1.pdf",
    contentType: "application/pdf",
    content: Buffer.from(ORDERED).toString("base64"),
    protectiveOrder: true,
  });
  return { auditLog, toolDeps, tools: createAssistantTools(toolDeps), reviewGate, informant, ordered, ordinary, proffer, production };
}

function run(tools: ReturnType<typeof createAssistantTools>, name: string, input: Record<string, unknown>) {
  const tool = tools.find((t) => t.definition.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(attorney, input) as Promise<Record<string, unknown>>;
}

/** A fake provider that runs a fixed script and keeps a deep copy of everything it was sent. */
class RecordingClient implements ClaudeClient {
  sent: string[] = [];
  histories: ClaudeMessage[][] = [];
  #script: (ClaudeResponse | Error | (() => Promise<ClaudeResponse>))[];
  constructor(script: (ClaudeResponse | Error | (() => Promise<ClaudeResponse>))[]) {
    this.#script = script;
  }
  async createMessage(params: { system: string; messages: ClaudeMessage[] }): Promise<ClaudeResponse> {
    this.sent.push(JSON.stringify(params));
    this.histories.push(JSON.parse(JSON.stringify(params.messages)) as ClaudeMessage[]);
    const next = this.#script.shift();
    if (!next) throw new Error("script ran out");
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  }
}

const text = (t: string): ClaudeResponse => ({ id: "m", role: "assistant", content: [{ type: "text", text: t }], stop_reason: "end_turn" });
const calls = (...uses: { name: string; input: Record<string, unknown> }[]): ClaudeResponse => ({
  id: "m",
  role: "assistant",
  content: uses.map((u, i) => ({ type: "tool_use", id: `tu_${i}_${u.name}`, name: u.name, input: u.input })) as ClaudeContentBlock[],
  stop_reason: "tool_use",
});

/** The provider requires turns to alternate, starting with the user. */
function alternates(messages: ClaudeMessage[]): boolean {
  return messages.every((m, i) => m.role === (i % 2 === 0 ? "user" : "assistant"));
}

describe("what the assistant's tools send to the AI provider", () => {
  it("describes a high-sensitivity draft without its text or history", async () => {
    const { tools, informant } = world();
    const result = await run(tools, "get_draft", { matterId: "m1", workProductId: informant.id });
    expect(result).toMatchObject({ id: informant.id, kind: informant.kind, highSensitivity: true, withheld: WITHHELD_HIGH_SENSITIVITY });
    expect(result).not.toHaveProperty("content");
    expect(result).not.toHaveProperty("history");
    expect(JSON.stringify(result)).not.toContain("Delgado");
  });

  it("withholds a draft still flagged protective-order, and reads it once an attorney clears the flag", async () => {
    const { tools, ordered, reviewGate } = world();
    const before = await run(tools, "get_draft", { matterId: "m1", workProductId: ordered.id });
    expect(before["withheld"]).toBe(WITHHELD_PROTECTIVE_ORDER);
    expect(JSON.stringify(before)).not.toContain("Bates");

    reviewGate.clearFlag(attorney, ordered.id, PROTECTIVE_ORDER_NO_DISTRIBUTION_FLAG);
    const after = await run(tools, "get_draft", { matterId: "m1", workProductId: ordered.id });
    expect(after["withheld"]).toBeUndefined();
    expect(after["content"]).toContain(ORDERED);
  });

  it("leaves an ordinary draft alone", async () => {
    const { tools, ordinary } = world();
    expect((await run(tools, "get_draft", { matterId: "m1", workProductId: ordinary.id }))["content"]).toBe("Dear client, thank you.");
  });

  it("withholds a high-sensitivity file's name, and keeps a protective-order file's", async () => {
    const { tools, proffer, production } = world();
    const listed = (await run(tools, "list_case_documents", { matterId: "m1" })) as unknown as Record<string, unknown>[];
    expect(listed.find((d) => d["id"] === proffer.id)).toMatchObject({ fileName: WITHHELD_FILE_NAME, withheld: WITHHELD_HIGH_SENSITIVITY });
    expect(listed.find((d) => d["id"] === production.id)).toMatchObject({ fileName: "Production vol 1.pdf", protectiveOrder: true });
    expect(JSON.stringify(listed)).not.toContain("Delgado");

    const detail = await run(tools, "get_case", { matterId: "m1" });
    expect(JSON.stringify(detail)).not.toContain("Delgado");
    expect(JSON.stringify(detail)).toContain(WITHHELD_FILE_NAME);
  });

  it("returns a new restricted draft without echoing it", async () => {
    const { tools } = world();
    const created = await run(tools, "draft_from_template", { matterId: "m1", templateId: "engagement_letter", content: SECRET, highSensitivity: true });
    expect(created["withheld"]).toBe(WITHHELD_HIGH_SENSITIVITY);
    expect(created["id"]).toBeTruthy();
    const revised = await run(tools, "revise_draft", { matterId: "m1", workProductId: created["id"], content: `${SECRET}, revised` });
    expect(JSON.stringify(revised)).not.toContain("Delgado");
  });

  it("never puts the material in a request, over a whole conversation, and the audit log says what was held back", async () => {
    const { toolDeps, auditLog, informant, ordered, ordinary } = world();
    const client = new RecordingClient([
      calls({ name: "get_case", input: { matterId: "m1" } }, { name: "list_case_documents", input: { matterId: "m1" } }),
      calls(
        { name: "get_draft", input: { matterId: "m1", workProductId: informant.id } },
        { name: "get_draft", input: { matterId: "m1", workProductId: ordered.id } },
        { name: "get_draft", input: { matterId: "m1", workProductId: ordinary.id } },
      ),
      text("Three drafts; two are restricted."),
    ]);
    const service = new AssistantService({ client, auditLog, toolDeps });
    const { sessionId } = service.start(attorney);
    expect((await service.sendMessage(attorney, sessionId, "What's on m1?")).reply).toBe("Three drafts; two are restricted.");

    const everything = client.sent.join("\n");
    expect(everything).not.toContain("Delgado");
    expect(everything).not.toContain("Bates");
    expect(everything).toContain("Dear client, thank you.");
    expect(everything).toContain("never sent to the AI provider");

    const toolCalls = auditLog.read("attorney").filter((e) => e.action === "assistant_tool_call");
    expect(toolCalls.map((e) => e.detail?.match(/(\d+) restricted items? withheld/)?.[1] ?? "0")).toEqual(["3", "1", "1", "1", "0"]);
  });
});

describe("an assistant conversation", () => {
  const session = (client: ClaudeClient, tools = createAssistantTools(world().toolDeps)) =>
    new AssistantSession({ client, tools, actor: attorney, auditLog: new AuditLog() });

  it("refuses a second message while the first is being answered, and stays usable", async () => {
    let release!: (r: ClaudeResponse) => void;
    const client = new RecordingClient([() => new Promise((resolve) => (release = resolve)), text("second answer")]);
    const s = session(client);
    const first = s.sendMessage("first");
    await expect(s.sendMessage("second, sent too soon")).rejects.toBeInstanceOf(AssistantBusyError);
    release(text("first answer"));
    expect(await first).toBe("first answer");
    expect(await s.sendMessage("second")).toBe("second answer");
    expect(client.histories.every(alternates)).toBe(true);
  });

  it("takes a message back when the provider fails before anything ran, so it can be sent again", async () => {
    const client = new RecordingClient([new Error("overloaded"), text("ok now")]);
    const s = session(client);
    await expect(s.sendMessage("hello")).rejects.toThrow("overloaded");
    expect(await s.sendMessage("hello")).toBe("ok now");
    expect(client.histories[1]).toEqual([{ role: "user", content: "hello" }]);
  });

  it("keeps a tool's effects after a later failure, and the next message joins that turn", async () => {
    const { toolDeps } = world();
    const client = new RecordingClient([
      calls({ name: "list_matter_drafts", input: { matterId: "m1" } }),
      new Error("connection reset"),
      text("Here's the list again."),
    ]);
    const s = session(client, createAssistantTools(toolDeps));
    await expect(s.sendMessage("list the drafts")).rejects.toThrow("connection reset");
    expect(await s.sendMessage("try again")).toBe("Here's the list again.");
    const last = client.histories[2]!;
    expect(alternates(last)).toBe(true);
    const finalTurn = last[last.length - 1]!.content as ClaudeContentBlock[];
    expect(finalTurn[0]!.type).toBe("tool_result");
    expect(finalTurn[finalTurn.length - 1]).toEqual({ type: "text", text: "try again" });
  });
});

describe("AssistantService", () => {
  function service(now: { t: number }, client: ClaudeClient = new RecordingClient(Array.from({ length: 20 }, () => text("hi")))) {
    return new AssistantService({ client, auditLog: new AuditLog(), toolDeps: world().toolDeps, now: () => new Date(now.t) });
  }

  it("refuses a blank message and one too long to send", async () => {
    const s = service({ t: Date.UTC(2026, 10, 29) });
    const { sessionId } = s.start(attorney);
    await expect(s.sendMessage(attorney, sessionId, "   ")).rejects.toThrow(/type a message/);
    await expect(s.sendMessage(attorney, sessionId, "x".repeat(MAX_ASSISTANT_MESSAGE_LENGTH + 1))).rejects.toThrow(/at most 20,000 characters/);
    expect((await s.sendMessage(attorney, sessionId, "x".repeat(MAX_ASSISTANT_MESSAGE_LENGTH))).reply).toBe("hi");
  });

  it("ends a conversation left unused, and keeps one in use", async () => {
    const now = { t: Date.UTC(2026, 10, 29) };
    const s = service(now);
    const idle = s.start(attorney).sessionId;
    const used = s.start(attorney).sessionId;
    now.t += ASSISTANT_IDLE_MS - 1000;
    await s.sendMessage(attorney, used, "still here");
    now.t += 2000;
    await expect(s.sendMessage(attorney, idle, "hello?")).rejects.toThrow(/no assistant session .* start a new conversation/);
    expect((await s.sendMessage(attorney, used, "and again")).reply).toBe("hi");
  });

  it("holds at most a few conversations per person, dropping the oldest", async () => {
    const now = { t: Date.UTC(2026, 10, 29) };
    const s = service(now);
    const ids: string[] = [];
    for (let i = 0; i < MAX_ASSISTANT_SESSIONS_PER_PERSON + 3; i++) {
      now.t += 1000;
      ids.push(s.start(attorney).sessionId);
    }
    s.start({ id: "p9", role: "paralegal" });
    expect(s.sessionCount(attorney.id)).toBe(MAX_ASSISTANT_SESSIONS_PER_PERSON);
    expect(s.sessionCount("p9")).toBe(1);
    await expect(s.sendMessage(attorney, ids[0]!, "hi")).rejects.toThrow(/no assistant session/);
    expect((await s.sendMessage(attorney, ids[ids.length - 1]!, "hi")).reply).toBe("hi");
  });
});

describe("over HTTP", () => {
  let server: Server;
  let baseUrl: string;
  let release: (r: ClaudeResponse) => void;

  beforeEach(async () => {
    const auth = new AuthService();
    auth.createUser({ username: "ada", password: "correct-horse", role: "attorney", actorId: "a1" });
    const client = new RecordingClient([() => new Promise((resolve) => (release = resolve)), text("later")]);
    const w = world();
    const assistant = new AssistantService({ client, auditLog: w.auditLog, toolDeps: w.toolDeps });
    server = createReviewServer(w.reviewGate, auth, { assistant });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("answers a message sent mid-answer with 409, not a broken conversation", async () => {
    const login = await fetch(`${baseUrl}/api/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "ada", password: "correct-horse" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const post = (path: string, body: unknown) =>
      fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
    const { sessionId } = (await (await post("/api/assistant/start", {})).json()) as { sessionId: string };

    const first = post(`/api/assistant/${sessionId}/message`, { text: "first" });
    await new Promise((r) => setTimeout(r, 50));
    const second = await post(`/api/assistant/${sessionId}/message`, { text: "second" });
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toMatch(/still answering/);
    release(text("first answer"));
    expect(((await (await first).json()) as { reply: string }).reply).toBe("first answer");
    expect((await post(`/api/assistant/${sessionId}/message`, { text: "   " })).status).toBe(400);
  });
});
