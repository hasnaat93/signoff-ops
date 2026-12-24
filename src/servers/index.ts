import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerName } from "../domain/types.ts";
import type { ServerContext } from "./common.ts";
import { createBoardServer } from "./board.ts";
import { createNotifyServer } from "./notify.ts";
import { createTrackerServer } from "./tracker.ts";

export function createServers(ctx: ServerContext): Record<ServerName, McpServer> {
  return { tracker: createTrackerServer(ctx), board: createBoardServer(ctx), notify: createNotifyServer(ctx) };
}
