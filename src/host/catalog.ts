/** Builds the catalog from live `tools/list` output plus policy (AC-01, AC-02). */
import type { Policy } from "./policy-config.ts";
import type { Catalog, CatalogTool, JsonSchema, McpAnnotations } from "./types.ts";
import { toModelName } from "../domain/types.ts";
import type { ServerName, ToolId } from "../domain/types.ts";

export interface ListedTool {
  server: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** The field the host adds to every write call; the model never sees it. */
const HOST_KEY_FIELD = "idempotency_key";

/** Same schema without `idempotency_key` in `properties` and `required`. The input is not modified. */
export function toModelSchema(schema: JsonSchema): JsonSchema {
  const copy = structuredClone(schema);
  const props = copy.properties;
  if (props !== null && typeof props === "object") delete (props as Record<string, unknown>)[HOST_KEY_FIELD];
  if (Array.isArray(copy.required)) {
    const rest = copy.required.filter((r) => r !== HOST_KEY_FIELD);
    if (rest.length > 0) copy.required = rest;
    else delete copy.required;
  }
  return copy;
}

function pickAnnotations(raw: Record<string, unknown> | undefined): McpAnnotations {
  const out: McpAnnotations = {};
  if (!raw) return out;
  for (const k of ["readOnlyHint", "idempotentHint", "destructiveHint", "openWorldHint"] as const) {
    if (typeof raw[k] === "boolean") out[k] = raw[k];
  }
  return out;
}

export function buildCatalog(servers: { name: string; title: string; version: string; tools: ListedTool[] }[], policy: Policy): Catalog {
  const tools: CatalogTool[] = [];
  for (const server of servers) {
    for (const t of server.tools) {
      const id = `${server.name}.${t.name}` as ToolId;
      const annotations = pickAnnotations(t.annotations);
      // The class comes from the policy file only. Annotations are recorded and compared, never used.
      const entry = Object.hasOwn(policy.tools, id) ? policy.tools[id] : undefined;
      const policyClass = entry ? entry.class : "denied";
      const annotationClass = annotations.readOnlyHint === true ? "read" : annotations.readOnlyHint === false ? "write" : "unknown";
      const tool: CatalogTool = {
        server: server.name as ServerName,
        name: t.name,
        id,
        modelName: toModelName(server.name, t.name),
        description: t.description ?? "",
        inputSchema: t.inputSchema,
        modelInputSchema: toModelSchema(t.inputSchema),
        annotations,
        annotationClass,
        policyClass,
        mismatch: policyClass !== "denied" && annotationClass !== "unknown" && annotationClass !== policyClass,
        listedToModel: policyClass !== "denied",
      };
      if (entry?.trust) tool.trust = entry.trust;
      tools.push(tool);
    }
  }
  return { servers: servers.map((s) => ({ name: s.name as ServerName, title: s.title, version: s.version })), tools };
}
