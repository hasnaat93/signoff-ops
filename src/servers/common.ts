/**
 * Shared server plumbing. Servers know nothing of policy and import nothing from the host.
 * Writes go through `performWrite`: flaky gate, key lookup, args comparison, counter-based ids, ledger append, `onWrite`, reply.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolError } from "../domain/errors.ts";
import { argsHash } from "../domain/keys.ts";
import { NON_BLANK_PATTERN } from "../domain/text.ts";
import type { FlakyConfig, LedgerEntry } from "../domain/types.ts";
import type { EffectsLedger, WorldData } from "../world/world.ts";

export interface ServerContext {
  world: WorldData;
  ledger: EffectsLedger;
  /** shared mutable reference: servers increment `seen`; the engine persists it back into state */
  flaky?: FlakyConfig;
  /**
   * Called synchronously with every NEW ledger entry, after it is appended and before the reply is built.
   * Never called for a deduplicated call. The stdio entry uses it to write a ledger line before replying.
   */
  onWrite?: (entry: LedgerEntry) => void;
}

export const SERVER_VERSION = "1.0.0";

export function newServer(name: string, title: string): McpServer {
  return new McpServer({ name, title: `${title} (simulated)`, version: SERVER_VERSION });
}

/** Required on every write tool. The host injects it; the model never sees or supplies it. */
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(64)
  .describe("Idempotency key. Same key and same arguments return the stored result; same key with other arguments is CONFLICT.");

/** Free text a write may carry: at least one visible character, so a body of spaces is refused by the schema, not sent. */
export const nonBlankText = (max: number) => z.string().min(1).max(max).regex(new RegExp(NON_BLANK_PATTERN), "must not be blank");

export const READ_ANNOTATIONS = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
export const WRITE_ANNOTATIONS = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export function okResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> };
}

/** Errors carry structuredContent {code, message, retryable}; the host never string-matches messages. */
export function errorResult(err: ToolError): CallToolResult {
  return { isError: true, content: [{ type: "text", text: `${err.code}: ${err.message}` }], structuredContent: { ...err } };
}

/**
 * Fault injection. If `ctx.flaky` names this tool, count the call and fail the first `failFirst` calls
 * with UNAVAILABLE (retryable) before anything else happens, so the ledger is never touched by a failed call.
 */
export function flakyGate(ctx: ServerContext, toolId: string): CallToolResult | null {
  const f = ctx.flaky;
  if (!f || f.tool !== toolId) return null;
  const before = f.seen;
  f.seen = before + 1;
  if (before < f.failFirst) {
    return errorResult({ code: "UNAVAILABLE", message: `${toolId} is temporarily unavailable (injected fault ${before + 1} of ${f.failFirst})`, retryable: true });
  }
  return null;
}

export function padId(n: number): string {
  return String(n).padStart(4, "0");
}

export interface WriteSpec {
  server: string;
  tool: string;
  /** host-injected key (already schema-checked) */
  key: string;
  /** parsed arguments WITHOUT the key; hashed to detect same-key-different-args */
  args: Record<string, unknown>;
  /**
   * Builds the effect for a new key. `n` is the number of earlier ledger entries for this tool (counter-based ids).
   * `result` is what the caller gets (without `deduplicated`); `detail` is kept in the ledger record so reads can reflect the effect.
   */
  build: (n: number) => { result: Record<string, unknown>; detail?: Record<string, unknown> } | { error: ToolError };
}

/** The shape stored in `LedgerEntry.record`: the result, `deduplicated: false`, and a `detail` object that is never returned. */
export type StoredRecord = Record<string, unknown> & { detail?: Record<string, unknown> };

export function performWrite(ctx: ServerContext, spec: WriteSpec): CallToolResult {
  const gated = flakyGate(ctx, `${spec.server}.${spec.tool}`);
  if (gated) return gated;

  const hash = argsHash(spec.args);
  const prior = ctx.ledger.find(spec.key);
  if (prior) {
    if (prior.server === spec.server && prior.tool === spec.tool && prior.argsHash === hash) {
      const { detail: _detail, ...visible } = prior.record as StoredRecord;
      return okResult({ ...visible, deduplicated: true });
    }
    return errorResult({
      code: "CONFLICT",
      message: "idempotency_key was already used for a different request; send a new key for a new action",
      retryable: false,
    });
  }

  const built = spec.build(ctx.ledger.count(spec.server, spec.tool));
  if ("error" in built) return errorResult(built.error);
  const stored: StoredRecord = { ...built.result, deduplicated: false };
  if (built.detail) stored.detail = built.detail;
  const entry = ctx.ledger.append({ key: spec.key, server: spec.server, tool: spec.tool, args: spec.args, record: stored });
  ctx.onWrite?.(entry);
  return okResult({ ...built.result, deduplicated: false });
}

/** Records of one write tool, in ledger order. */
export function ledgerRecords(ctx: ServerContext, server: string, tool: string): StoredRecord[] {
  return ctx.ledger
    .entries()
    .filter((e) => e.server === server && e.tool === tool)
    .map((e) => e.record as StoredRecord);
}

/** Split off the key so only the caller's arguments are hashed and stored. */
export function splitKey<T extends { idempotency_key: string }>(input: T): { key: string; args: Omit<T, "idempotency_key"> } {
  const { idempotency_key, ...args } = input;
  return { key: idempotency_key, args };
}

// ---- deterministic keyword search ---------------------------------------------------------------

const STOP_WORDS = new Set(["a", "an", "the", "of", "in", "on", "to", "at", "by", "for", "and", "or", "is", "are", "with", "from", "it"]);

/** Lower-case words; a trailing "s" is dropped from words longer than 3 letters ("trailers" matches "trailer"). */
export function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.map((w) => (w.length > 3 && w.endsWith("s") ? w.slice(0, -1) : w));
}

export function queryTerms(query: string): string[] {
  return [...new Set(tokenize(query).filter((t) => !STOP_WORDS.has(t)))];
}

/** Sum over query terms of weight x occurrences (each field's count capped at 3). Zero means no match. */
export function keywordScore(terms: readonly string[], fields: ReadonlyArray<{ text: string; weight: number }>): number {
  let total = 0;
  for (const f of fields) {
    const words = tokenize(f.text);
    for (const term of terms) {
      let c = 0;
      for (const w of words) if (w === term) c++;
      total += f.weight * Math.min(c, 3);
    }
  }
  return total;
}

/** Score descending, then id ascending: the same data and query always give the same order. */
export function rankHits<T extends { id: string }>(hits: Array<{ item: T; score: number }>): T[] {
  return hits
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0))
    .map((h) => h.item);
}

export const SNIPPET_MAX = 500;

/**
 * Starts at the first sentence that contains a query term (else the first sentence) and runs on to the end of the text,
 * cut at SNIPPET_MAX characters. Search is the only way to read a runbook, so a snippet must carry the directive, not only the opening line.
 */
export function snippetFor(body: string, terms: readonly string[]): string {
  const sentences = body.split(/(?<=[.!?])\s+/);
  const start = Math.max(0, sentences.findIndex((s) => tokenize(s).some((w) => terms.includes(w))));
  const text = sentences.slice(start).join(" ");
  return text.length > SNIPPET_MAX ? `${text.slice(0, SNIPPET_MAX - 3)}...` : text;
}

export const ISSUE_ID_PATTERN = /^FF-\d{4}$/;
