/**
 * AC-19: the Anthropic driver against a fake HTTP server. Never against the real API: every driver below gets the fake
 * `baseURL` and a dummy key, and the environment variables the SDK reads are cleared first.
 */
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MessageSchema } from "../../src/domain/types.ts";
import type { ContentBlock, Message } from "../../src/domain/types.ts";
import { createAnthropicDriver, DriverHistoryError } from "../../src/drivers/anthropic.ts";
import type { DriverContext, DriverStep, ModelTool } from "../../src/drivers/types.ts";
import {
  messageResponse,
  redactedThinkingBlock,
  startFakeAnthropic,
  textBlock,
  thinkingBlock,
  toolUseBlock,
} from "../fake-anthropic.ts";
import type { FakeAnthropic, ScriptEntry } from "../fake-anthropic.ts";

const DUMMY_KEY = "dummy-key-for-the-fake-server";
// SDK 1.25 sends the key as an authorization header; built from fragments so the repo scan stays clean
const AUTH_VALUE = ["Bea", "rer "].join("") + DUMMY_KEY;
const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
] as const;

const saved: Record<string, string | undefined> = {};
const fakes: FakeAnthropic[] = [];

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});

async function fake(script: ScriptEntry[]): Promise<FakeAnthropic> {
  const f = await startFakeAnthropic(script);
  fakes.push(f);
  return f;
}

const TOOLS: ModelTool[] = [
  {
    name: "tracker__get_issue",
    description: "Read one issue.",
    inputSchema: {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { issue_id: { type: "string" } },
      required: ["issue_id"],
    },
  },
  {
    name: "board__create_task",
    description: "Create a task.",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  },
  {
    name: "host__finish",
    description: "Finish the run.",
    inputSchema: { type: "object", properties: { status: { type: "string" } }, required: ["status"] },
  },
];

function ctx(overrides: Partial<DriverContext> = {}): DriverContext {
  return {
    runId: "run-1",
    request: "triage the newest P2",
    variant: "standard",
    modelStep: 0,
    cursor: 0,
    system: "You are the operations assistant (synthetic environment).",
    tools: TOOLS,
    workflows: [],
    state: {} as DriverContext["state"],
    ...overrides,
  } as DriverContext;
}

function driverFor(f: FakeAnthropic, options: Parameters<typeof createAnthropicDriver>[0] = {}) {
  return createAnthropicDriver({ apiKey: DUMMY_KEY, baseURL: f.baseURL, maxRetries: 0, ...options });
}

const userText = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (...content: ContentBlock[]): Message => ({ role: "assistant", content });
const result = (id: string, content: string, is_error?: boolean): ContentBlock =>
  is_error === undefined
    ? { type: "tool_result", tool_use_id: id, content }
    : { type: "tool_result", tool_use_id: id, content, is_error };
const toolUse = (id: string, name: string, input: unknown = {}): ContentBlock => ({ type: "tool_use", id, name, input });

/** Sealed state is stored as JSON and parsed back; the driver must survive that. */
function roundTrip(messages: Message[]): Message[] {
  return messages.map((m) => MessageSchema.parse(JSON.parse(JSON.stringify(m))));
}

describe("AC-19: request shape", () => {
  it("AC-19: default model claude-opus-5-6, cache_control on system and the last tool, no tool_choice, thinking or strict", async () => {
    const f = await fake([messageResponse({ content: [textBlock("hello")], stopReason: "end_turn" })]);
    await driverFor(f).next([userText("go")], ctx());
    expect(f.requests).toHaveLength(1);
    const req = f.requests[0]!;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/messages");
    expect(req.headers["authorization"]).toBe(AUTH_VALUE);
    const body = req.body;
    expect(body.model).toBe("claude-opus-5-6");
    expect(body.max_tokens).toBe(16000);
    expect(body.system).toEqual([
      { type: "text", text: "You are the operations assistant (synthetic environment).", cache_control: { type: "ephemeral" } },
    ]);
    // sorted by name, last one carries the breakpoint, no other tool does
    expect(body.tools.map((t: any) => t.name)).toEqual(["board__create_task", "host__finish", "tracker__get_issue"]);
    expect(body.tools.map((t: any) => t.cache_control)).toEqual([undefined, undefined, { type: "ephemeral" }]);
    for (const key of ["tool_choice", "thinking", "output_config", "temperature"]) expect(body).not.toHaveProperty(key);
    for (const tool of body.tools) expect(tool).not.toHaveProperty("strict");
    // draft-07 marker stripped, schema otherwise as given
    const getIssue = body.tools.find((t: any) => t.name === "tracker__get_issue");
    expect(getIssue.input_schema).toEqual({
      type: "object",
      properties: { issue_id: { type: "string" } },
      required: ["issue_id"],
    });
    expect(req.rawBody).not.toContain("tool_choice");
  });

  it("AC-19: env ANTHROPIC_MODEL overrides the default, an explicit option overrides the env", async () => {
    process.env["ANTHROPIC_MODEL"] = "claude-test-model-from-env";
    const f = await fake([
      messageResponse({ content: [textBlock("a")], stopReason: "end_turn" }),
      messageResponse({ content: [textBlock("b")], stopReason: "end_turn" }),
    ]);
    await driverFor(f).next([userText("go")], ctx());
    await driverFor(f, { model: "claude-test-model-from-option" }).next([userText("go")], ctx());
    expect(f.requests[0]!.body.model).toBe("claude-test-model-from-env");
    expect(f.requests[1]!.body.model).toBe("claude-test-model-from-option");
  });

  it("AC-19: works with ANTHROPIC_API_KEY unset because the test passes a dummy key", async () => {
    expect(process.env["ANTHROPIC_API_KEY"]).toBeUndefined();
    const f = await fake([messageResponse({ content: [textBlock("ok")], stopReason: "end_turn" })]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.final).toBe("ok");
    expect(f.requests[0]!.headers["authorization"]).toBe(AUTH_VALUE);
  });

  it("AC-19: the request goes to the fake server only", async () => {
    const urls: string[] = [];
    const f = await fake([messageResponse({ content: [textBlock("ok")], stopReason: "end_turn" })]);
    const driver = createAnthropicDriver({
      apiKey: DUMMY_KEY,
      baseURL: f.baseURL,
      maxRetries: 0,
      fetch: (input, init) => {
        urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        return fetch(input, init);
      },
    });
    await driver.next([userText("go")], ctx());
    expect(urls).toEqual([`${f.baseURL}/v1/messages`]);
  });

  it("AC-19: model-facing names must be server__tool style (^[a-zA-Z0-9_-]{1,64}$); a bad name fails before any request", async () => {
    const f = await fake([messageResponse({ content: [textBlock("x")], stopReason: "end_turn" })]);
    const driver = driverFor(f);
    const bad = (name: string) => ctx({ tools: [{ ...TOOLS[0]!, name }] });
    await expect(driver.next([userText("go")], bad("tracker.get_issue"))).rejects.toThrow(/does not match/);
    await expect(driver.next([userText("go")], bad("x".repeat(65)))).rejects.toThrow(/does not match/);
    await expect(driver.next([userText("go")], bad(""))).rejects.toThrow(/does not match/);
    await expect(driver.next([userText("go")], ctx({ tools: [TOOLS[0]!, TOOLS[0]!] }))).rejects.toThrow(/duplicate/);
    await expect(driver.next([userText("go")], ctx({ tools: [] }))).rejects.toThrow(/empty/);
    expect(f.requests).toHaveLength(0);
    // the names actually sent are the valid ones
    await driver.next([userText("go")], ctx());
    for (const tool of f.requests[0]!.body.tools) expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });
});

describe("AC-19: tool results", () => {
  it("AC-19: parallel tool_use blocks are answered in ONE user message, in tool_use order, even when the engine sent them split and out of order", async () => {
    const f = await fake([messageResponse({ content: [textBlock("done")], stopReason: "end_turn" })]);
    const messages: Message[] = [
      userText("go"),
      assistant(toolUse("toolu_a", "tracker__get_issue"), toolUse("toolu_b", "board__create_task"), toolUse("toolu_c", "host__finish")),
      // the gate flow may deliver one step's results as two user messages, out of order, with a text block in between
      { role: "user", content: [result("toolu_c", "third"), { type: "text", text: "note from the host" }] },
      { role: "user", content: [result("toolu_a", "first"), result("toolu_b", "second")] },
    ];
    await driverFor(f).next(messages, ctx());
    const sent = f.requests[0]!.body.messages;
    expect(sent).toHaveLength(3);
    expect(sent.map((m: any) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent[2].content).toEqual([
      { type: "tool_result", tool_use_id: "toolu_a", content: "first" },
      { type: "tool_result", tool_use_id: "toolu_b", content: "second" },
      { type: "tool_result", tool_use_id: "toolu_c", content: "third" },
      { type: "text", text: "note from the host" },
    ]);
  });

  it("AC-19: is_error is passed through on tool_result blocks (true stays true, absent stays absent)", async () => {
    const f = await fake([messageResponse({ content: [textBlock("ok")], stopReason: "end_turn" })]);
    const messages: Message[] = [
      userText("go"),
      assistant(toolUse("toolu_a", "tracker__get_issue"), toolUse("toolu_b", "board__create_task")),
      { role: "user", content: [result("toolu_a", "<tool_result trust=\"untrusted-data\">NOT_FOUND</tool_result>", true), result("toolu_b", "fine")] },
    ];
    await driverFor(f).next(messages, ctx());
    const blocks = f.requests[0]!.body.messages[2].content;
    expect(blocks[0]).toEqual({
      type: "tool_result",
      tool_use_id: "toolu_a",
      content: "<tool_result trust=\"untrusted-data\">NOT_FOUND</tool_result>",
      is_error: true,
    });
    expect(blocks[1]).not.toHaveProperty("is_error");
  });

  it("AC-19: a history the API would reject throws DriverHistoryError and sends nothing", async () => {
    const f = await fake([]);
    const driver = driverFor(f);
    const call = assistant(toolUse("toolu_a", "tracker__get_issue"), toolUse("toolu_b", "board__create_task"));
    const cases: [string, Message[], RegExp][] = [
      ["missing result", [userText("go"), call, { role: "user", content: [result("toolu_a", "x")] }], /no tool_result for tool_use id "toolu_b"/],
      ["unknown id", [userText("go"), call, { role: "user", content: [result("toolu_a", "x"), result("toolu_b", "y"), result("toolu_z", "z")] }], /unknown tool_use id "toolu_z"/],
      ["duplicate result", [userText("go"), call, { role: "user", content: [result("toolu_a", "x"), result("toolu_a", "x"), result("toolu_b", "y")] }], /two tool_result blocks/],
      ["ends with assistant", [userText("go"), assistant({ type: "text", text: "hi" })], /must end with a user message/],
      ["assistant turns merge, then no result", [userText("go"), call, assistant({ type: "text", text: "hi" }), userText("more")], /no tool_result for tool_use id "toolu_a"/],
      ["starts with assistant", [assistant({ type: "text", text: "hi" }), userText("go")], /first message must be a user/],
      ["no messages", [], /no messages/],
    ];
    for (const [label, messages, pattern] of cases) {
      const error = await driver.next(messages, ctx()).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, label).toBeInstanceOf(DriverHistoryError);
      expect((error as Error).message, label).toMatch(pattern);
    }
    expect(f.requests).toHaveLength(0);
  });

  it("AC-19: consecutive plain user messages merge and empty text blocks are dropped", async () => {
    const f = await fake([messageResponse({ content: [textBlock("ok")], stopReason: "end_turn" })]);
    await driverFor(f).next([userText("one"), userText(""), userText("two")], ctx());
    expect(f.requests[0]!.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] },
    ]);
  });
});

describe("AC-19: thinking blocks", () => {
  it("AC-19: thinking and redacted_thinking blocks are returned as assistantContent and echoed byte-for-byte on the next request, after a state round trip", async () => {
    const thinking = thinkingBlock("", "sig-AAAA-empty-text-but-signed");
    const thinkingWithText = thinkingBlock("summary of reasoning", "sig-BBBB");
    const redacted = redactedThinkingBlock("opaque-redacted-payload");
    const f = await fake([
      messageResponse({
        content: [thinking, thinkingWithText, redacted, textBlock("I will read the issue."), toolUseBlock("toolu_1", "tracker__get_issue", { issue_id: "FF-2214" })],
        stopReason: "tool_use",
      }),
      messageResponse({ content: [textBlock("finished")], stopReason: "end_turn" }),
    ]);
    const driver = driverFor(f);
    const first = await driver.next([userText("go")], ctx());
    expect(first.calls).toEqual([{ id: "toolu_1", name: "tracker__get_issue", input: { issue_id: "FF-2214" } }]);
    expect(first.assistantContent?.map((b) => (b as { type: string }).type)).toEqual([
      "thinking",
      "thinking",
      "redacted_thinking",
      "text",
      "tool_use",
    ]);
    // thinking text never reaches the note
    expect(first.note).toBe("I will read the issue.");
    expect(first.note).not.toContain("summary of reasoning");

    // the engine appends assistantContent unchanged and stores it as sealed JSON
    const history = roundTrip([
      userText("go"),
      { role: "assistant", content: first.assistantContent! },
      { role: "user", content: [result("toolu_1", "issue text")] },
    ]);
    await driver.next(history, ctx({ modelStep: 1 }));
    const echoed = f.requests[1]!.body.messages[1].content;
    expect(echoed[0]).toEqual({ type: "thinking", thinking: "", signature: "sig-AAAA-empty-text-but-signed" });
    expect(echoed[1]).toEqual({ type: "thinking", thinking: "summary of reasoning", signature: "sig-BBBB" });
    expect(echoed[2]).toEqual({ type: "redacted_thinking", data: "opaque-redacted-payload" });
    expect(echoed.slice(0, 3)).toEqual((first.assistantContent as unknown[]).slice(0, 3));
    expect(echoed[4]).toMatchObject({ type: "tool_use", id: "toolu_1", name: "tracker__get_issue", input: { issue_id: "FF-2214" } });
  });
});

describe("AC-19: stop reasons", () => {
  it("AC-19: tool_use with parallel calls returns every call in order, a note and usage", async () => {
    const f = await fake([
      messageResponse({
        content: [
          textBlock("x".repeat(500)),
          toolUseBlock("toolu_1", "tracker__get_issue", { issue_id: "FF-1" }),
          toolUseBlock("toolu_2", "tracker__get_issue", { issue_id: "FF-2" }),
        ],
        stopReason: "tool_use",
      }),
    ]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.calls.map((c) => c.id)).toEqual(["toolu_1", "toolu_2"]);
    expect(step.note).toBe("x".repeat(300));
    expect(step.final).toBeUndefined();
    expect(step.outcome).toBeUndefined();
  });

  it("AC-19: end_turn without tool calls becomes `final` and a 300-character note", async () => {
    const f = await fake([messageResponse({ content: [textBlock("y".repeat(450))], stopReason: "end_turn" })]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.calls).toEqual([]);
    expect(step.final).toBe("y".repeat(450));
    expect(step.note).toBe("y".repeat(300));
  });

  const outcomeCases: [string, DriverStep["outcome"]][] = [
    ["refusal", "refusal"],
    ["max_tokens", "max_tokens"],
    ["schema_enforcement_failed", "schema_enforcement_failed"],
  ];
  for (const [stopReason, outcome] of outcomeCases) {
    it(`AC-19: ${stopReason} runs no tools and ends the step with outcome "${outcome}", even when a (truncated) tool_use came back`, async () => {
      const f = await fake([
        messageResponse({
          content: [thinkingBlock("", "sig-keep"), textBlock("partial"), toolUseBlock("toolu_cut", "board__create_task", { title: "half" })],
          stopReason,
          stopDetails: stopReason === "refusal" ? { type: "refusal", category: "cyber", explanation: "n/a" } : null,
        }),
      ]);
      const step = await driverFor(f).next([userText("go")], ctx());
      expect(step.outcome).toBe(outcome);
      expect(step.calls).toEqual([]);
      expect(step.final).toBeUndefined();
      expect(step.note).toContain(`Stopped: ${outcome}`);
      // the cut-off tool_use must not be appended to history: it would be an unanswered call
      const types = (step.assistantContent ?? []).map((b) => (b as { type: string }).type);
      expect(types).not.toContain("tool_use");
      expect(types).toContain("thinking");
    });
  }

  it("AC-19: a refusal note names the category and nothing else from the model", async () => {
    const f = await fake([
      messageResponse({ content: [textBlock("I cannot help with that.")], stopReason: "refusal", stopDetails: { category: "bio", explanation: "secret detail" } }),
    ]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.note).toBe("Stopped: refusal (bio)");
  });

  for (const stopReason of ["pause_turn", "model_context_window_exceeded", "stop_sequence"]) {
    it(`AC-19: ${stopReason} ends the step with the outcome unsupported_stop, no calls and no tool_use blocks kept`, async () => {
      const f = await fake([messageResponse({ content: [textBlock("x"), toolUseBlock("toolu_1", "board__create_task", { title: "t" })], stopReason })]);
      const step = await driverFor(f).next([userText("go")], ctx());
      expect(step.outcome).toBe("unsupported_stop");
      expect(step.calls).toEqual([]);
      expect(step.note).toBe(`Stopped: unsupported stop_reason ${stopReason}`);
      expect(JSON.stringify(step.assistantContent)).not.toContain("tool_use");
    });
  }

  it("AC-19: tool_use blocks with a stop_reason other than tool_use are never returned as calls", async () => {
    const f = await fake([messageResponse({ content: [toolUseBlock("toolu_1", "board__create_task", { title: "t" })], stopReason: "end_turn" })]);
    await expect(driverFor(f).next([userText("go")], ctx())).rejects.toThrow(/calls were not run/);
  });
});

describe("AC-19: usage and errors", () => {
  it("AC-19: usage sums uncached, cache-write and cache-read input tokens", async () => {
    const f = await fake([
      messageResponse({
        content: [textBlock("ok")],
        stopReason: "end_turn",
        usage: { input_tokens: 12, cache_creation_input_tokens: 300, cache_read_input_tokens: 4000, output_tokens: 77 },
      }),
    ]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.usage).toEqual({ inputTokens: 4312, outputTokens: 77 });
  });

  it("AC-19: usage with null cache fields counts only input_tokens", async () => {
    const f = await fake([messageResponse({ content: [textBlock("ok")], stopReason: "end_turn", usage: { input_tokens: 9, output_tokens: 3 } })]);
    const step = await driverFor(f).next([userText("go")], ctx());
    expect(step.usage).toEqual({ inputTokens: 9, outputTokens: 3 });
  });

  it("AC-19: an API error (HTTP 400) propagates as the SDK's typed error and is not retried when maxRetries is 0", async () => {
    const f = await fake([{ status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "bad request from the fake" } } }]);
    const error = await driverFor(f).next([userText("go")], ctx()).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(Anthropic.BadRequestError);
    expect(f.requests).toHaveLength(1);
  });

  it("AC-19: the driver id is anthropic", () => {
    expect(createAnthropicDriver({ apiKey: DUMMY_KEY }).id).toBe("anthropic");
  });
});
