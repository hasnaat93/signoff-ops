/** Builds the catalog from live `tools/list` output plus policy (AC-01, AC-02). */
import type { Policy } from "./policy-config.ts";
import type { Catalog } from "./types.ts";
import { notImplemented } from "../domain/todo.ts";

export interface ListedTool {
  server: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export function buildCatalog(_servers: { name: string; title: string; version: string; tools: ListedTool[] }[], _policy: Policy): Catalog {
  return notImplemented("buildCatalog");
}
