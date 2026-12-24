/**
 * Host contracts (plan 3.1, 3.3, 3.4). The host is the MCP client side. Single owner: the lead.
 * The engine depends on McpHostPort only, so it can be tested with a fake host.
 */
import type { ToolError } from "../domain/errors.ts";
import type { FlakyConfig, LedgerEntry, PolicyDecision, ServerName, Severity, Team, ToolId } from "../domain/types.ts";

export type JsonSchema = Record<string, unknown>;

export interface McpAnnotations {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface CatalogTool {
  server: ServerName;
  name: string;
  /** policy key: tracker.get_issue */
  id: ToolId;
  /** model-facing name: tracker__get_issue */
  modelName: string;
  description: string;
  /** as discovered (writes include `idempotency_key`); validated with Ajv */
  inputSchema: JsonSchema;
  /** what the model sees: same schema without `idempotency_key` */
  modelInputSchema: JsonSchema;
  annotations: McpAnnotations;
  annotationClass: "read" | "write" | "unknown";
  /** from policy.json only. "denied" = not in policy */
  policyClass: "read" | "write" | "denied";
  /** annotation class disagrees with policy class (flagged, changes nothing) */
  mismatch: boolean;
  /** policyClass !== "denied"; denied tools are never shown to a model */
  listedToModel: boolean;
  trust?: "untrusted";
}

export interface CatalogServerInfo {
  name: ServerName;
  title: string;
  version: string;
}

export interface Catalog {
  servers: CatalogServerInfo[];
  tools: CatalogTool[];
}

export interface HostCallRequest {
  server: ServerName;
  tool: string;
  args: Record<string, unknown>;
  /** injected as `idempotency_key` for writes; the model never supplies it */
  idempotencyKey?: string;
  timeoutMs: number;
}

export interface HostCallResult {
  ok: boolean;
  /** structuredContent of the tool result when present */
  structured?: unknown;
  /** text of the result, used for hashing and for the model */
  text: string;
  error?: ToolError;
  /** the transport closed or the call timed out: the effect is unknown (maps to a retryable error) */
  transportFailure?: boolean;
}

export interface McpHostPort {
  /** discovered with tools/list, memoised per host instance */
  catalog(): Promise<Catalog>;
  callTool(req: HostCallRequest): Promise<HostCallResult>;
  /** current service-side state, to persist into RunState */
  snapshot(): { effects: LedgerEntry[]; flaky?: FlakyConfig };
  close(): Promise<void>;
}

/** What policy evaluation knows about the run so far (kept in RunState by the engine). */
export interface PolicyContext {
  /** issues read so far through get_issue (and list_issues rows) */
  issues: Record<string, { severity: Severity; owner_team: Team | null }>;
  /** id of the last accepted get_issue */
  lastIssueId?: string;
  /** write proposals already accepted per tool in this run (max_per_run) */
  writeCounts: Partial<Record<ToolId, number>>;
}

export type EvaluatePolicy = (tool: string, args: unknown, ctx: PolicyContext) => PolicyDecision;
