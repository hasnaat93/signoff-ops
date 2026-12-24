/** The MCP client side (plan 3.1). In-memory transport per request (hosted and tests); stdio only for the local kill test. */
import type { Policy } from "./policy-config.ts";
import type { McpHostPort } from "./types.ts";
import type { ServerContext } from "../servers/common.ts";
import { notImplemented } from "../domain/todo.ts";

export interface InMemoryHostOptions {
  context: ServerContext;
  policy: Policy;
  /** extra or replacement servers for tests (AC-01: a tool added to a test server appears in a fresh host) */
  serverOverrides?: Record<string, import("@modelcontextprotocol/sdk/server/mcp.js").McpServer>;
}

/** Creates the three servers over InMemoryTransport.createLinkedPair() and one Client each. */
export async function createInMemoryHost(_opts: InMemoryHostOptions): Promise<McpHostPort> {
  return notImplemented("createInMemoryHost");
}

/** Wraps untrusted results: <tool_result server=".." tool=".." trust="untrusted-data">...</tool_result> (plan 3.3). */
export function wrapUntrusted(_server: string, _tool: string, _text: string): string {
  return notImplemented("wrapUntrusted");
}
