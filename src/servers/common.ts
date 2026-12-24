/** Shared server plumbing (plan 3.4). Servers know nothing of policy. */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolError } from "../domain/errors.ts";
import type { FlakyConfig } from "../domain/types.ts";
import type { EffectsLedger, WorldData } from "../world/world.ts";

export interface ServerContext {
  world: WorldData;
  ledger: EffectsLedger;
  /** shared mutable reference: servers increment `seen`; the engine persists it back into state */
  flaky?: FlakyConfig;
}

export function okResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data as Record<string, unknown> };
}

/** Errors carry structuredContent {code, message, retryable}; the host never string-matches messages. */
export function errorResult(err: ToolError): CallToolResult {
  return { isError: true, content: [{ type: "text", text: `${err.code}: ${err.message}` }], structuredContent: { ...err } };
}
