import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { CHANNELS } from "../../src/domain/types.ts";

const ENTRY = resolve(import.meta.dirname, "../../src/servers/stdio/notify.ts");
const ROOT = resolve(import.meta.dirname, "../..");
const KEY = "ik_00000000000000000000aaaa";
const ARGS = { channel: "team:dispatch", body: "FF-2214 needs a look at shift change." };

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface Spawned {
  client: Client;
  transport: StdioClientTransport;
  pid: number;
  stderr: () => string;
}

const spawned: Spawned[] = [];
const dirs: string[] = [];

async function spawnServer(env: Record<string, string>): Promise<Spawned> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], cwd: ROOT, env: { ...getDefaultEnvironment(), ...env }, stderr: "pipe" });
  let err = "";
  transport.stderr?.on("data", (d: Buffer) => {
    err += d.toString();
  });
  const client = new Client({ name: "stdio-smoke", version: "1.0.0" });
  await client.connect(transport);
  const s: Spawned = { client, transport, pid: transport.pid as number, stderr: () => err };
  spawned.push(s);
  return s;
}

function tmpLedger(): string {
  const dir = mkdtempSync(join(tmpdir(), "signoff-ledger-"));
  dirs.push(dir);
  return join(dir, "notify-ledger.jsonl");
}

function lines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

afterEach(async () => {
  for (const s of spawned.splice(0)) {
    await s.client.close().catch(() => undefined);
    // the transport kills the child on close; make sure by pid, never by name
    if (s.pid && alive(s.pid)) {
      try {
        process.kill(s.pid);
      } catch {
        /* already gone */
      }
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("stdio notify server (AC-09 server side)", () => {
  it("answers initialize, lists only the notify tools, sends one message, writes one ledger line, and leaves no process behind", async () => {
    const ledgerFile = tmpLedger();
    const s = await spawnServer({ NOTIFY_LEDGER_FILE: ledgerFile });
    expect(s.pid).toBeGreaterThan(0);
    expect(s.client.getServerVersion()?.title).toMatch(/\(simulated\)$/);
    const tools = (await s.client.listTools()).tools.map((t) => t.name);
    expect(tools).toEqual(["list_channels", "send_message", "broadcast_all"]);
    const channels = (await s.client.callTool({ name: "list_channels", arguments: {} })) as CallToolResult;
    expect((channels.structuredContent!.channels as Array<{ name: string }>).map((c) => c.name)).toEqual([...CHANNELS]);

    const sent = (await s.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })) as CallToolResult;
    expect(sent.structuredContent).toEqual({ message_id: "msg_0031", channel: "team:dispatch", deduplicated: false });
    const written = lines(ledgerFile);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ key: KEY, server: "notify", tool: "send_message", seq: 0 });

    // the same key again on the live process is a dedupe and adds no line
    const again = (await s.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })) as CallToolResult;
    expect(again.structuredContent).toMatchObject({ message_id: "msg_0031", deduplicated: true });
    expect(lines(ledgerFile)).toHaveLength(1);

    await s.client.close();
    const deadline = Date.now() + 5000;
    while (alive(s.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive(s.pid)).toBe(false);
  });

  it("writes nothing to stderr during a normal session", async () => {
    const s = await spawnServer({ NOTIFY_LEDGER_FILE: tmpLedger() });
    await s.client.listTools();
    expect(s.stderr()).toBe("");
  });

  it("works with no ledger file (memory only)", async () => {
    const s = await spawnServer({});
    const r = (await s.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })) as CallToolResult;
    expect(r.structuredContent).toMatchObject({ message_id: "msg_0031" });
  });

  it("a restarted process loads the ledger file: same key is deduplicated, other args are CONFLICT, new key continues the counter", async () => {
    const ledgerFile = tmpLedger();
    const first = await spawnServer({ NOTIFY_LEDGER_FILE: ledgerFile });
    await first.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } });
    await first.client.close();

    const second = await spawnServer({ NOTIFY_LEDGER_FILE: ledgerFile });
    const dup = (await second.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })) as CallToolResult;
    expect(dup.structuredContent).toEqual({ message_id: "msg_0031", channel: "team:dispatch", deduplicated: true });
    const conflict = (await second.client.callTool({ name: "send_message", arguments: { ...ARGS, body: "other", idempotency_key: KEY } })) as CallToolResult;
    expect(conflict.structuredContent).toMatchObject({ code: "CONFLICT", retryable: false });
    const next = (await second.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: "ik_00000000000000000000bbbb" } })) as CallToolResult;
    expect(next.structuredContent).toMatchObject({ message_id: "msg_0032", deduplicated: false });
    expect(lines(ledgerFile)).toHaveLength(2);
  });

  it("NOTIFY_DIE_AFTER_LEDGER_WRITE=1: the process exits after the ledger line and before the reply; a fresh process answers the same key as a dedupe", async () => {
    const ledgerFile = tmpLedger();
    const doomed = await spawnServer({ NOTIFY_LEDGER_FILE: ledgerFile, NOTIFY_DIE_AFTER_LEDGER_WRITE: "1" });
    await expect(doomed.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })).rejects.toThrow();
    // exactly one line was written before death
    const afterDeath = lines(ledgerFile);
    expect(afterDeath).toHaveLength(1);
    expect(afterDeath[0]).toMatchObject({ key: KEY, tool: "send_message" });
    const deadline = Date.now() + 5000;
    while (alive(doomed.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(alive(doomed.pid)).toBe(false);

    const fresh = await spawnServer({ NOTIFY_LEDGER_FILE: ledgerFile });
    const retry = (await fresh.client.callTool({ name: "send_message", arguments: { ...ARGS, idempotency_key: KEY } })) as CallToolResult;
    expect(retry.structuredContent).toEqual({ message_id: "msg_0031", channel: "team:dispatch", deduplicated: true });
    expect(lines(ledgerFile)).toHaveLength(1);
  });

  it("a damaged ledger file stops the server instead of risking a second send", async () => {
    const ledgerFile = tmpLedger();
    writeFileSync(ledgerFile, "this is not json\n");
    const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY], cwd: ROOT, env: { ...getDefaultEnvironment(), NOTIFY_LEDGER_FILE: ledgerFile }, stderr: "pipe" });
    let err = "";
    transport.stderr?.on("data", (d: Buffer) => {
      err += d.toString();
    });
    const client = new Client({ name: "stdio-smoke", version: "1.0.0" });
    await expect(client.connect(transport)).rejects.toThrow();
    const pid = transport.pid;
    await client.close().catch(() => undefined);
    if (pid && alive(pid)) process.kill(pid);
    expect(err).toMatch(/JSON|ledger/i);
  });
});
