/**
 * Driver "anthropic" (plan 3.9, AC-19): the official `@anthropic-ai/sdk`, Messages API, manual tool-use loop.
 * One `messages.create` call per `next()`; the engine owns the loop, the tools, the policy and the gate.
 *
 * NEVER RUN LIVE. No key was available when this was built. It is contract-tested only, against a local fake HTTP
 * server (`tests/fake-anthropic.ts`, `tests/drivers/anthropic.contract.test.ts`) that the tests reach through
 * `baseURL`. No script and no test may call the real API. The README and the Recordings tab say the same.
 *
 * Wire rules implemented here (from the Claude API reference for this model family):
 * - Model: option, else env ANTHROPIC_MODEL, else `claude-opus-5-6`.
 * - `system` is one text block with `cache_control`; the LAST tool carries `cache_control` (tools render first, so
 *   the breakpoint on the last tool caches the tools and the one on system caches tools plus system).
 *   Tools are sent sorted by name so the cached prefix is byte-stable.
 * - No `tool_choice` key at all (forced tool use is a 400 on this model), no `thinking`, no `budget_tokens`, no
 *   `strict`. Thinking is always on for this model; depth is the default effort.
 * - Assistant turns are echoed unchanged. `DriverStep.assistantContent` is the response content as received
 *   (thinking and redacted_thinking blocks included); prior assistant messages go back verbatim.
 * - Parallel tool_use blocks: every tool_result goes in ONE user message, `tool_result` blocks first, in the order
 *   of the tool_use blocks. Consecutive user messages are merged, and a missing or unknown id throws.
 * - `is_error` is passed through on tool_result blocks.
 * - Stop reasons: `tool_use` and `end_turn` are normal. `refusal`, `max_tokens` and `schema_enforcement_failed`
 *   end the step with a named `outcome`, no calls, and no tool_use blocks in `assistantContent` (an unanswered
 *   tool_use would make the next request a 400). `pause_turn`, `stop_sequence` and `model_context_window_exceeded`
 *   cannot occur with these tools; if one does, the step ends with the outcome `unsupported_stop` and no calls.
 * - `note` is the first 300 characters of the visible text blocks. Thinking is never copied into it.
 * - `usage.inputTokens` is `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`: once
 *   `cache_control` is set, `input_tokens` alone is only the uncached tail.
 *
 * This is a different protocol from the `claude-code` driver, which simulates tool calls through a JSON schema.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ContentBlock, Message } from "../domain/types.ts";
import type { Driver, DriverCall, DriverContext, DriverStep, ModelTool } from "./types.ts";

export const DEFAULT_MODEL = "claude-opus-5-6";
export const DEFAULT_MAX_TOKENS = 16000;
export const NOTE_MAX_CHARS = 300;
const MODEL_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export interface AnthropicDriverOptions {
  /** default: env ANTHROPIC_API_KEY (the SDK also reads its own credential sources when this is absent) */
  apiKey?: string;
  /** default: env ANTHROPIC_MODEL, else claude-opus-5-6 */
  model?: string;
  /** tests point this at the fake server */
  baseURL?: string;
  /** default 16000 (thinking is always on for this model and counts against it) */
  maxTokens?: number;
  /** tests inject a fetch; default is the global fetch */
  fetch?: typeof fetch;
  /** SDK retries for 429 and 5xx; default is the SDK's own (2). Tests set 0. */
  maxRetries?: number;
}

/** The history the engine passed cannot be sent to the Messages API (unanswered or unknown tool_use ids, wrong order). */
export class DriverHistoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DriverHistoryError";
  }
}

type Json = Record<string, unknown>;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Tools as sent: validated names, sorted, `type: "object"` schema, cache_control on the last one. */
export function buildToolParams(tools: readonly ModelTool[]): Anthropic.Tool[] {
  if (tools.length === 0) throw new Error("anthropic driver: ctx.tools is empty");
  const seen = new Set<string>();
  const sorted = [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out: Anthropic.Tool[] = sorted.map((tool) => {
    if (!MODEL_TOOL_NAME.test(tool.name)) {
      throw new Error(`anthropic driver: tool name "${tool.name}" does not match ${MODEL_TOOL_NAME.source}`);
    }
    if (seen.has(tool.name)) throw new Error(`anthropic driver: duplicate tool name "${tool.name}"`);
    seen.add(tool.name);
    const schema = clone(tool.inputSchema) as Json;
    delete schema["$schema"];
    if (schema["type"] !== "object") {
      throw new Error(`anthropic driver: input schema of "${tool.name}" must have type "object"`);
    }
    return { name: tool.name, description: tool.description, input_schema: schema as Anthropic.Tool.InputSchema };
  });
  const last = out[out.length - 1];
  if (last) last.cache_control = { type: "ephemeral" };
  return out;
}

function blockType(block: ContentBlock): string {
  return (block as { type: string }).type;
}

/**
 * Engine messages to Messages API params. Merges consecutive same-role messages, orders tool_result blocks first and in
 * tool_use order, and throws `DriverHistoryError` on a history the API would reject. Other blocks (thinking,
 * redacted_thinking, ...) are passed through untouched.
 */
export function toMessageParams(messages: readonly Message[]): Anthropic.MessageParam[] {
  const merged: { role: "user" | "assistant"; content: ContentBlock[] }[] = [];
  for (const message of messages) {
    const content = clone(message.content).filter(
      (b) => !(blockType(b) === "text" && (b as { text: string }).text === ""),
    );
    if (content.length === 0) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.role === message.role) prev.content.push(...content);
    else merged.push({ role: message.role, content });
  }
  if (merged.length === 0) throw new DriverHistoryError("no messages to send");
  if (merged[0]!.role !== "user") throw new DriverHistoryError("the first message must be a user message");
  if (merged[merged.length - 1]!.role !== "user") {
    throw new DriverHistoryError("the history must end with a user message");
  }

  const out: Anthropic.MessageParam[] = [];
  let pendingIds: string[] = [];
  for (const message of merged) {
    if (message.role === "assistant") {
      if (pendingIds.length > 0) throw new DriverHistoryError("assistant message follows an unanswered tool_use");
      pendingIds = message.content.filter((b) => blockType(b) === "tool_use").map((b) => (b as { id: string }).id);
      if (new Set(pendingIds).size !== pendingIds.length) throw new DriverHistoryError("duplicate tool_use id");
      out.push({ role: "assistant", content: message.content as unknown as Anthropic.ContentBlockParam[] });
      continue;
    }
    const results = new Map<string, ContentBlock>();
    const others: ContentBlock[] = [];
    for (const block of message.content) {
      if (blockType(block) === "tool_result") {
        const id = (block as { tool_use_id: string }).tool_use_id;
        if (!pendingIds.includes(id)) throw new DriverHistoryError(`tool_result for unknown tool_use id "${id}"`);
        if (results.has(id)) throw new DriverHistoryError(`two tool_result blocks for tool_use id "${id}"`);
        results.set(id, block);
      } else {
        others.push(block);
      }
    }
    const missing = pendingIds.filter((id) => !results.has(id));
    if (missing.length > 0) throw new DriverHistoryError(`no tool_result for tool_use id "${missing[0]}"`);
    const ordered = pendingIds.map((id) => results.get(id)!);
    pendingIds = [];
    out.push({ role: "user", content: [...ordered, ...others] as unknown as Anthropic.ContentBlockParam[] });
  }
  return out;
}

function snippet(text: string): string {
  return text.slice(0, NOTE_MAX_CHARS);
}

function mapUsage(usage: Anthropic.Usage | undefined): DriverStep["usage"] {
  if (!usage) return undefined;
  return {
    inputTokens:
      (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
  };
}

const OUTCOMES = ["refusal", "max_tokens", "schema_enforcement_failed"] as const;
type Outcome = (typeof OUTCOMES)[number];
function isOutcome(reason: string | null): reason is Outcome {
  return reason !== null && (OUTCOMES as readonly string[]).includes(reason);
}

/** Maps one API response to a DriverStep. Exported for tests. */
export function stepFromResponse(response: Anthropic.Message): DriverStep {
  const content = clone(response.content) as unknown as ContentBlock[];
  const texts: string[] = [];
  const toolUses: DriverCall[] = [];
  for (const block of content) {
    const type = blockType(block);
    if (type === "text") texts.push((block as { text: string }).text);
    else if (type === "tool_use") {
      const b = block as { id: string; name: string; input: unknown };
      toolUses.push({ id: b.id, name: b.name, input: b.input });
    }
  }
  const text = texts.join("\n");
  const usage = mapUsage(response.usage);
  const reason = response.stop_reason;

  if (isOutcome(reason)) {
    const category = reason === "refusal" ? response.stop_details?.category : null;
    const kept = content.filter((b) => blockType(b) !== "tool_use");
    const step: DriverStep = {
      note: `Stopped: ${reason}${category ? ` (${category})` : ""}`,
      calls: [],
      outcome: reason,
    };
    if (usage) step.usage = usage;
    if (kept.length > 0) step.assistantContent = kept;
    return step;
  }
  if (reason === "tool_use") {
    if (toolUses.length === 0) throw new Error("stop_reason tool_use without a tool_use block");
    const step: DriverStep = { note: snippet(text), calls: toolUses, assistantContent: content };
    if (usage) step.usage = usage;
    return step;
  }
  if (reason === "end_turn") {
    if (toolUses.length > 0) throw new Error("tool_use block with stop_reason end_turn: the calls were not run");
    const step: DriverStep = { note: snippet(text), calls: [], final: text, assistantContent: content };
    if (usage) step.usage = usage;
    return step;
  }
  // pause_turn, stop_sequence, model_context_window_exceeded, or a reason added later: end the step, run no tool.
  const kept = content.filter((b) => blockType(b) !== "tool_use");
  const step: DriverStep = { note: `Stopped: unsupported stop_reason ${String(reason).replace(/[^a-z_]/g, "").slice(0, 40)}`, calls: [], outcome: "unsupported_stop" };
  if (usage) step.usage = usage;
  if (kept.length > 0) step.assistantContent = kept;
  return step;
}

export function createAnthropicDriver(options: AnthropicDriverOptions = {}): Driver {
  const model = options.model ?? process.env["ANTHROPIC_MODEL"] ?? DEFAULT_MODEL;
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
  let client: Anthropic | undefined;

  function getClient(): Anthropic {
    if (!client) {
      const clientOptions: ConstructorParameters<typeof Anthropic>[0] = {};
      const apiKey = options.apiKey ?? process.env["ANTHROPIC_API_KEY"];
      if (apiKey !== undefined) clientOptions.apiKey = apiKey;
      if (options.baseURL !== undefined) clientOptions.baseURL = options.baseURL;
      if (options.fetch !== undefined) clientOptions.fetch = options.fetch;
      if (options.maxRetries !== undefined) clientOptions.maxRetries = options.maxRetries;
      client = new Anthropic(clientOptions);
    }
    return client;
  }

  return {
    id: "anthropic",
    async next(messages: readonly Message[], ctx: DriverContext): Promise<DriverStep> {
      // Build everything first so a bad history or tool list fails before any network call.
      const tools = buildToolParams(ctx.tools);
      const params = toMessageParams(messages);
      const response = await getClient().messages.create({
        model,
        max_tokens: maxTokens,
        system: [{ type: "text", text: ctx.system, cache_control: { type: "ephemeral" } }],
        tools,
        messages: params,
      });
      return stepFromResponse(response);
    },
  };
}
