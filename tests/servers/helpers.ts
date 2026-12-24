/** Test helpers for the real simulated servers: a real MCP Client over InMemoryTransport, one pair per server. */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ServerName } from "../../src/domain/types.ts";
import { createServers } from "../../src/servers/index.ts";
import type { ServerContext } from "../../src/servers/common.ts";
import { getWorld } from "../../src/world/generate.ts";
import { EffectsLedger } from "../../src/world/world.ts";

export interface Rig {
  ctx: ServerContext;
  client: Record<ServerName, Client>;
  /** call a tool by id such as "board.create_task" */
  call(toolId: string, args: Record<string, unknown>): Promise<CallToolResult>;
  close(): Promise<void>;
}

export async function makeRig(partial: Partial<ServerContext> = {}): Promise<Rig> {
  const ctx: ServerContext = { world: getWorld(), ledger: new EffectsLedger(), ...partial };
  const servers = createServers(ctx);
  const client = {} as Record<ServerName, Client>;
  for (const name of ["tracker", "board", "notify"] as const) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: `test-${name}`, version: "1.0.0" });
    await Promise.all([servers[name].connect(a), c.connect(b)]);
    client[name] = c;
  }
  return {
    ctx,
    client,
    call: async (toolId, args) => {
      const [server, tool] = toolId.split(".") as [ServerName, string];
      return (await client[server].callTool({ name: tool, arguments: args })) as CallToolResult;
    },
    close: async () => {
      await Promise.all(Object.values(client).map((c) => c.close()));
    },
  };
}

export function sc(r: CallToolResult): Record<string, unknown> {
  return r.structuredContent as Record<string, unknown>;
}

export const GOOD_ARGS = {
  "board.create_task": {
    title: "Fix double booking at shift change",
    description: "Reserve each trailer once during the shift import.",
    acceptance_criteria: ["No trailer is reserved twice in a replay of the shift import", "A test covers the overlap"],
    owner_team: "dispatch",
    priority: "P2",
    links: ["FF-2214"],
  },
  "notify.send_message": { channel: "team:dispatch", body: "FF-2214 needs a look at shift change." },
  "tracker.add_comment": { issue_id: "FF-2214", body: "Task created for this issue." },
  "notify.broadcast_all": { body: "Test broadcast" },
} as const;

export const WRITE_TOOLS = Object.keys(GOOD_ARGS) as Array<keyof typeof GOOD_ARGS>;
