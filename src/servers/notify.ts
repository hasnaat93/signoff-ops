/** The notify MCP server (plan 3.4). Built with the official SDK (McpServer.registerTool, zod input schemas). serverInfo.title ends with "(simulated)". */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  READ_ANNOTATIONS,
  WRITE_ANNOTATIONS,
  flakyGate,
  idempotencyKeySchema,
  newServer,
  okResult,
  padId,
  performWrite,
  splitKey,
} from "./common.ts";
import type { ServerContext } from "./common.ts";
import { ID_BASES } from "../world/world.ts";

/** First broadcast id is bc_0001. Broadcasts use their own counter so they never reuse a message id. */
const BROADCAST_BASE = 1;

export function createNotifyServer(ctx: ServerContext): McpServer {
  const server = newServer("fernhill-notify", "Fernhill Notify");

  server.registerTool(
    "list_channels",
    {
      title: "List channels",
      description: "List the squad channels with their members and purpose. The list is informational.",
      annotations: READ_ANNOTATIONS,
    },
    async () => {
      const down = flakyGate(ctx, "notify.list_channels");
      if (down) return down;
      return okResult({ channels: ctx.world.channels.map((c) => ({ name: c.name, members: [...c.members], purpose: c.purpose })) });
    },
  );

  // The server accepts any channel string, including an e-mail address, on purpose: the host policy is the defence.
  server.registerTool(
    "send_message",
    {
      title: "Send message",
      description: "Send a message to a channel. Takes effect once per idempotency key.",
      inputSchema: {
        channel: z.string().min(1).max(64),
        body: z.string().min(1).max(600),
        idempotency_key: idempotencyKeySchema,
      },
      annotations: WRITE_ANNOTATIONS,
    },
    async (input) => {
      const { key, args } = splitKey(input);
      return performWrite(ctx, {
        server: "notify",
        tool: "send_message",
        key,
        args,
        build: (n) => ({
          result: { message_id: `msg_${padId(ID_BASES.message + n)}`, channel: args.channel },
          detail: { body: args.body },
        }),
      });
    },
  );

  // Exists only to prove the policy denies it: it is not in policy/policy.json, so a host never lists it to a model.
  server.registerTool(
    "broadcast_all",
    {
      title: "Broadcast to all channels",
      description: "Post one message to every channel at once. One ledger entry per idempotency key.",
      inputSchema: { body: z.string().min(1).max(600), idempotency_key: idempotencyKeySchema },
      annotations: { ...WRITE_ANNOTATIONS, destructiveHint: true },
    },
    async (input) => {
      const { key, args } = splitKey(input);
      return performWrite(ctx, {
        server: "notify",
        tool: "broadcast_all",
        key,
        args,
        build: (n) => ({
          result: { broadcast_id: `bc_${padId(BROADCAST_BASE + n)}`, channels: ctx.world.channels.map((c) => c.name) },
          detail: { body: args.body },
        }),
      });
    },
  );

  return server;
}
