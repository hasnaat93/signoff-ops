/** The MCP client side. In-memory transport per request (hosted and tests); stdio only for the local kill test. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ToolErrorSchema } from "../domain/errors.ts";
import { IDEMPOTENCY_ARG } from "../domain/keys.ts";
import type { ToolError } from "../domain/errors.ts";
import { redactString } from "../domain/redact.ts";
import { LedgerEntrySchema, SERVER_NAMES } from "../domain/types.ts";
import type { FlakyConfig, LedgerEntry, ServerName } from "../domain/types.ts";
import type { ServerContext } from "../servers/common.ts";
import { buildCatalog } from "./catalog.ts";
import type { ListedTool } from "./catalog.ts";
import type { Policy } from "./policy-config.ts";
import type { Catalog, HostCallRequest, HostCallResult, McpHostPort } from "./types.ts";
import { compileCatalog } from "./validate.ts";

export interface InMemoryHostOptions {
  context: ServerContext;
  policy: Policy;
  /** extra or replacement servers for tests (AC-01: a tool added to a test server appears in a fresh host). Keys are tracker, board, notify. */
  serverOverrides?: Record<string, McpServer>;
  /** a catalog the caller cached from an earlier host: used as is, `tools/list` is not called (the API layer caches per instance) */
  knownCatalog?: Catalog;
}

export interface TestableHost extends McpHostPort {
  /** how many discovery rounds this host ran (one round = one `tools/list` per server). Stays 0 with `knownCatalog`. */
  readonly discoveryCount: number;
}

const MAX_ERROR_TEXT = 300;
const CLIENT_INFO = { name: "signoff-ops-host", version: "1.0.0" };

interface Connection {
  name: ServerName;
  client: Client;
  /** the in-process server, closed with the host (absent for a child process) */
  server?: McpServer;
  closed: boolean;
}

function textOf(result: { content?: unknown }): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const parts: string[] = [];
  for (const c of content) {
    if (c !== null && typeof c === "object" && (c as { type?: unknown }).type === "text") {
      const t = (c as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

function failure(code: string, message: string, retryable: boolean, transportFailure = false): HostCallResult {
  const error: ToolError = { code, message, retryable };
  return { ok: false, text: `${code}: ${message}`, error, ...(transportFailure ? { transportFailure: true } : {}) };
}

/** Maps what the SDK threw to a HostCallResult by numeric code and type, never by message text. */
function mapThrown(err: unknown): HostCallResult {
  if (err instanceof McpError) {
    if (err.code === ErrorCode.RequestTimeout) return failure("TIMEOUT", "the call timed out; its effect is unknown", true, true);
    if (err.code === ErrorCode.ConnectionClosed) return failure("TRANSPORT_CLOSED", "the connection closed during the call; its effect is unknown", true, true);
    if (err.code === ErrorCode.InvalidParams || err.code === ErrorCode.MethodNotFound) {
      return failure("INVALID_INPUT", "the server rejected the request", false);
    }
    return failure("INTERNAL", "the server answered with a protocol error", false);
  }
  // A plain Error from the client means the transport is gone ("not connected", failed send).
  return failure("TRANSPORT_CLOSED", "the transport is closed; the call was not delivered or its effect is unknown", true, true);
}

function mapResult(result: { isError?: boolean; content?: unknown; structuredContent?: unknown }): HostCallResult {
  const text = textOf(result);
  if (result.isError === true) {
    const parsed = ToolErrorSchema.safeParse(result.structuredContent);
    if (parsed.success) return { ok: false, structured: result.structuredContent, text, error: parsed.data };
    // No valid structured error: the SDK's own input validation, or a handler that threw.
    return { ok: false, text, error: { code: "INVALID_INPUT", message: redactString(text).slice(0, MAX_ERROR_TEXT), retryable: false } };
  }
  const out: HostCallResult = { ok: true, text };
  if (result.structuredContent !== undefined) out.structured = result.structuredContent;
  return out;
}

interface CoreOptions {
  connections: Connection[];
  policy: Policy;
  knownCatalog?: Catalog;
  snapshot: () => { effects: LedgerEntry[]; flaky?: FlakyConfig };
  afterClose?: () => Promise<void>;
}

function createHostCore(opts: CoreOptions): TestableHost {
  const byName = new Map(opts.connections.map((c) => [c.name, c]));
  let catalogPromise: Promise<Catalog> | undefined = opts.knownCatalog ? Promise.resolve(opts.knownCatalog) : undefined;
  let discoveries = 0;
  let closing: Promise<void> | undefined;

  async function discover(): Promise<Catalog> {
    discoveries += 1;
    const servers: { name: string; title: string; version: string; tools: ListedTool[] }[] = [];
    for (const conn of opts.connections) {
      const tools: ListedTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await conn.client.listTools(cursor ? { cursor } : undefined);
        for (const t of page.tools) {
          tools.push({
            server: conn.name,
            name: t.name,
            ...(t.description !== undefined ? { description: t.description } : {}),
            inputSchema: t.inputSchema as Record<string, unknown>,
            ...(t.annotations ? { annotations: t.annotations as Record<string, unknown> } : {}),
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      const info = conn.client.getServerVersion();
      servers.push({ name: conn.name, title: info?.title ?? info?.name ?? conn.name, version: info?.version ?? "unknown", tools });
    }
    const catalog = buildCatalog(servers, opts.policy);
    compileCatalog(catalog.tools);
    return catalog;
  }

  return {
    get discoveryCount() {
      return discoveries;
    },
    catalog() {
      if (!catalogPromise) {
        // Memoise the promise, so two callers at once share one discovery. A failed discovery is not remembered.
        catalogPromise = discover().catch((err: unknown) => {
          catalogPromise = undefined;
          throw err;
        });
      }
      return catalogPromise;
    },
    async callTool(req: HostCallRequest): Promise<HostCallResult> {
      const conn = byName.get(req.server);
      if (!conn) return failure("NOT_FOUND", `no connected server named ${req.server}`, false);
      if (conn.closed) return failure("TRANSPORT_CLOSED", "the transport is closed", true, true);
      // The host's key always wins: a key in the caller's arguments is dropped first.
      const args: Record<string, unknown> = { ...req.args };
      delete args[IDEMPOTENCY_ARG];
      if (req.idempotencyKey !== undefined) args[IDEMPOTENCY_ARG] = req.idempotencyKey;
      try {
        const result = await conn.client.callTool({ name: req.tool, arguments: args }, undefined, { timeout: req.timeoutMs });
        return mapResult(result as { isError?: boolean; content?: unknown; structuredContent?: unknown });
      } catch (err) {
        return mapThrown(err);
      }
    },
    snapshot: opts.snapshot,
    close() {
      closing ??= (async () => {
        await Promise.allSettled(
          opts.connections.map(async (c) => {
            c.closed = true;
            await c.client.close();
            await c.server?.close();
          }),
        );
        await opts.afterClose?.();
      })();
      return closing;
    },
  };
}

/** Creates the servers over InMemoryTransport.createLinkedPair() and one Client each. */
export async function createInMemoryHost(opts: InMemoryHostOptions): Promise<TestableHost> {
  const overrides = opts.serverOverrides ?? {};
  for (const key of Object.keys(overrides)) {
    if (!(SERVER_NAMES as readonly string[]).includes(key)) throw new Error(`unknown server name in serverOverrides: ${key}`);
  }
  const has = (n: ServerName): boolean => Object.hasOwn(overrides, n);
  // Imported only when a real server is needed, so tests that override all three never load them.
  const real = SERVER_NAMES.some((n) => !has(n)) ? (await import("../servers/index.ts")).createServers(opts.context) : undefined;

  const connections: Connection[] = [];
  try {
    for (const name of SERVER_NAMES) {
      const server = has(name) ? overrides[name] : real?.[name];
      if (!server) throw new Error(`no server for ${name}`);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client(CLIENT_INFO);
      const conn: Connection = { name, client, server, closed: false };
      client.onclose = () => {
        conn.closed = true;
      };
      connections.push(conn);
      await server.connect(serverSide);
      await client.connect(clientSide);
    }
  } catch (err) {
    await Promise.allSettled(
      connections.map(async (c) => {
        await c.client.close();
        await c.server?.close();
      }),
    );
    throw err;
  }

  return createHostCore({
    connections,
    policy: opts.policy,
    ...(opts.knownCatalog ? { knownCatalog: opts.knownCatalog } : {}),
    snapshot: () => ({ effects: opts.context.ledger.toArray(), ...(opts.context.flaky ? { flaky: opts.context.flaky } : {}) }),
  });
}

export interface StdioNotifyHostOptions {
  policy: Policy;
  /** file the notify server appends its ledger lines to (env NOTIFY_LEDGER_FILE) */
  ledgerFile: string;
  /** the child exits after writing its ledger line and before replying (env NOTIFY_DIE_AFTER_LEDGER_WRITE=1) */
  dieAfterLedgerWrite?: boolean;
}

/** Reads the ledger lines the child wrote. Lines that are not ledger entries are ignored. */
function readLedgerFile(file: string): LedgerEntry[] {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const entries: LedgerEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = LedgerEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // not JSON: skip
    }
  }
  return entries;
}

/**
 * Spawns the notify server as a child process over stdio (AC-09, local only) and exposes only that server.
 * A dead child shows up as TRANSPORT_CLOSED with transportFailure. close() lets the SDK end the child,
 * then kills it by pid if it is still up.
 */
export async function createStdioNotifyHost(opts: StdioNotifyHostOptions): Promise<TestableHost> {
  // Imported here so the hosted bundle never carries the child-process transport.
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "servers", "stdio", "notify.ts");
  const env: Record<string, string> = { NOTIFY_LEDGER_FILE: opts.ledgerFile };
  if (opts.dieAfterLedgerWrite) env.NOTIFY_DIE_AFTER_LEDGER_WRITE = "1";
  const transport = new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "ignore" });
  const client = new Client(CLIENT_INFO);
  const conn: Connection = { name: "notify", client, closed: false };
  let exited = false;
  client.onclose = () => {
    conn.closed = true;
    exited = true;
  };
  const killChild = (pid: number | null): void => {
    // Only a child that never reported its exit is killed: a pid that has exited may already belong to someone else.
    if (exited || pid === null) return;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  };
  try {
    await client.connect(transport);
  } catch (err) {
    // The child may be up but not answering (or dead already): do not leave it behind.
    const orphan = transport.pid;
    await client.close().catch(() => undefined);
    killChild(orphan);
    throw err;
  }
  const pid = transport.pid;

  return createHostCore({
    connections: [conn],
    policy: opts.policy,
    snapshot: () => ({ effects: readLedgerFile(opts.ledgerFile) }),
    afterClose: async () => killChild(pid),
  });
}

function escapeAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Wraps untrusted results: <tool_result server=".." tool=".." trust="untrusted-data">...</tool_result>. */
export function wrapUntrusted(server: string, tool: string, text: string): string {
  // A closing tag inside the data would end the wrapper early: break it up.
  const safe = text.replace(/<(\s*)\/(\s*)tool_result/gi, "<$1\\/$2tool_result");
  return `<tool_result server="${escapeAttr(server)}" tool="${escapeAttr(tool)}" trust="untrusted-data">${safe}</tool_result>`;
}
