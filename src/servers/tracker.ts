/** The tracker MCP server (plan 3.4). Built with the official SDK (McpServer.registerTool, zod input schemas). serverInfo.title ends with "(simulated)". */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ServerContext } from "./common.ts";
import { notImplemented } from "../domain/todo.ts";

export function createTrackerServer(_ctx: ServerContext): McpServer {
  return notImplemented("createTrackerServer");
}
