/**
 * POST /api/probe (AC-24). The visitor names a policy tool id and types arguments; the real
 * validator and policy answer.
 *
 * - Reads RUN against the frozen synthetic world with an empty ledger. The result is bounded (20 rows, 6 KB) and redacted.
 * - Writes NEVER run: no host is created for them. The answer is the policy decision, any warnings, and the hash the
 *   write would be approved under (run id "probe", step "p1").
 * - Order of work: caps on every string (before any regex), then the 4 KB argument limit, then the policy (which runs
 *   the secret and free-text patterns on strings of at most 2000 characters), then the discovered schema.
 *
 * Decision rules added here: `invalid_args` (the arguments do not fit the discovered schema, and the policy did not
 * already deny them) and `not_discovered` (in the policy but no server offers it; cannot happen with the shipped servers).
 */
import { ProbeRequestSchema } from "../domain/api.ts";
import type { ProbeResponse } from "../domain/api.ts";
import { approvalHash } from "../domain/keys.ts";
import { redactDeep, redactString } from "../domain/redact.ts";
import { evaluatePolicy } from "../host/policy.ts";
import type { PolicyContext } from "../host/types.ts";
import { validateArgs } from "../host/validate.ts";
import { unknownArgKeys } from "../engine/executor.ts";
import { assertStringCaps, checkProbeArgsSize } from "./guard.ts";
import { errorResponse, guardAndRead, guardResponse, jsonResponse } from "./http.ts";
import { createRequestHost, getCatalogCached, getPolicy, getWorldCached } from "./instance.ts";

/** Free text from a visitor: nothing longer reaches a regular expression (policy.freeText.maxLength is the same number). */
export const MAX_PROBE_STRING = 2000;
export const MAX_RESULT_ROWS = 20;
export const MAX_RESULT_BYTES = 6 * 1024;
const MAX_REASONS = 6;

let issueContext: PolicyContext["issues"] | undefined;

/** Owner and severity of every issue in the frozen world, so the warn rule judges a probe against real data. Built once per instance. */
function worldIssues(): PolicyContext["issues"] {
  if (!issueContext) {
    const issues: PolicyContext["issues"] = {};
    for (const i of getWorldCached().issues) issues[i.id] = { severity: i.severity, owner_team: i.owner_team };
    issueContext = issues;
  }
  return issueContext;
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
}

/** Truncates every array in the value to `MAX_RESULT_ROWS` items (depth-limited walk). Returns whether anything was cut. */
function limitRows(value: unknown, depth = 0): { value: unknown; cut: boolean } {
  if (Array.isArray(value)) {
    let cut = value.length > MAX_RESULT_ROWS;
    const rows = value.slice(0, MAX_RESULT_ROWS).map((v) => {
      const r = limitRows(v, depth + 1);
      cut ||= r.cut;
      return r.value;
    });
    return { value: rows, cut };
  }
  if (value !== null && typeof value === "object" && depth < 6) {
    let cut = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const r = limitRows(v, depth + 1);
      cut ||= r.cut;
      out[k] = r.value;
    }
    return { value: out, cut };
  }
  return { value, cut: false };
}

/** Drops rows from the end of the largest array until the JSON fits; as a last resort returns cut-off text. */
function fitBytes(value: unknown): { value: unknown; cut: boolean } {
  if (bytes(value) <= MAX_RESULT_BYTES) return { value, cut: false };
  let current = structuredClone(value);
  for (let guard = 0; guard < 64 && bytes(current) > MAX_RESULT_BYTES; guard++) {
    let longest: unknown[] | undefined;
    const visit = (v: unknown, d: number): void => {
      if (Array.isArray(v)) {
        if (longest === undefined || v.length > longest.length) longest = v;
        if (d < 6) v.forEach((x) => visit(x, d + 1));
      } else if (v !== null && typeof v === "object" && d < 6) {
        Object.values(v as Record<string, unknown>).forEach((x) => visit(x, d + 1));
      }
    };
    visit(current, 0);
    if (!longest || longest.length <= 1) break;
    longest.length = Math.max(1, Math.floor(longest.length / 2));
  }
  if (bytes(current) <= MAX_RESULT_BYTES) return { value: current, cut: true };
  const text = JSON.stringify(current) ?? "";
  return { value: { text: text.slice(0, MAX_RESULT_BYTES - 200) }, cut: true };
}

/** Bounds then redacts a read result. Redaction runs on the bounded value only. */
export function boundResult(raw: unknown): { result: unknown; truncated: boolean } {
  const rows = limitRows(raw);
  const redacted = redactDeep(rows.value);
  const fit = fitBytes(redacted);
  return { result: fit.value, truncated: rows.cut || fit.cut };
}

function parseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { text: text.slice(0, MAX_RESULT_BYTES) };
  }
}

export async function handleProbe(req: Request): Promise<Response> {
  const read = await guardAndRead(req);
  if ("res" in read) return read.res;

  // Cap every string before anything can run a pattern on it (zod's checks here are length checks only).
  const caps = assertStringCaps(read.json, MAX_PROBE_STRING);
  if (!caps.ok) return errorResponse("bad_request", `A text in the request is longer than ${MAX_PROBE_STRING} characters.`);
  const parsed = ProbeRequestSchema.safeParse(read.json);
  if (!parsed.success) return errorResponse("bad_request", "Send {tool, args}: a tool id such as board.create_task and an object of arguments.");
  const { tool, args } = parsed.data;
  const size = checkProbeArgsSize(args);
  if (!size.ok) return guardResponse(size);

  const policy = getPolicy();
  const ctx: PolicyContext = { issues: worldIssues(), writeCounts: {} };
  const decision = evaluatePolicy(policy, tool, args, ctx);
  if (decision.rule === "not_in_policy") {
    return jsonResponse(200, { decision: "deny", rule: "not_in_policy", reasons: decision.reasons, warnings: [] } satisfies ProbeResponse);
  }

  let catalog;
  try {
    catalog = await getCatalogCached();
  } catch {
    return errorResponse("internal", "Tool discovery failed.");
  }
  const entry = catalog.tools.find((t) => t.id === tool);
  if (!entry) {
    return jsonResponse(200, { decision: "deny", rule: "not_discovered", reasons: ["no connected server offers this tool"], warnings: [] } satisfies ProbeResponse);
  }

  // The same two checks the engine makes: the discovered schema, then argument names it does not list.
  const schema = validateArgs(entry, args);
  const unknownKeys = schema.ok ? unknownArgKeys(entry, args) : [];
  const schemaOk = schema.ok && unknownKeys.length === 0;
  const schemaReasons = schema.ok ? unknownKeys.map((e) => `schema: ${e}`) : schema.errors.map((e) => `schema: ${e}`);
  if (decision.decision === "deny") {
    // The policy is the control, so its rule leads; schema problems are added so one answer shows both.
    const body: ProbeResponse = { decision: "deny", rule: decision.rule ?? "arg_pattern", reasons: [...decision.reasons, ...schemaReasons].slice(0, MAX_REASONS), warnings: [] };
    return jsonResponse(200, body);
  }
  if (!schemaOk) {
    const body: ProbeResponse = { decision: "deny", rule: "invalid_args", reasons: schemaReasons.slice(0, MAX_REASONS), warnings: [] };
    return jsonResponse(200, body);
  }

  if (entry.policyClass === "write") {
    // Never executed: no host, no ledger. Only the decision and the hash the gate would bind an approval to.
    const body: ProbeResponse = {
      decision: decision.decision,
      reasons: decision.reasons,
      warnings: decision.warnings.map((w) => ({ rule: w.rule, message: redactString(w.message) })),
      hash: approvalHash({ runId: "probe", stepId: "p1", server: entry.server, tool: entry.name, args, policyVersion: policy.version }),
    };
    return jsonResponse(200, body);
  }

  // A read: runs against the frozen world with an empty ledger.
  let host;
  try {
    host = (await createRequestHost()).host;
  } catch {
    return errorResponse("internal", "Could not start the tool servers.");
  }
  try {
    const out = await host.callTool({ server: entry.server, tool: entry.name, args, timeoutMs: policy.limits.callTimeoutMs });
    const raw = out.ok ? (out.structured ?? parseText(out.text)) : { error: { code: out.error?.code ?? "INTERNAL", message: redactString(out.error?.message ?? out.text).slice(0, 300) } };
    const bounded = boundResult(raw);
    const body: ProbeResponse = {
      decision: decision.decision,
      reasons: decision.reasons,
      warnings: [],
      result: bounded.result,
      ...(bounded.truncated ? { truncated: true } : {}),
    };
    return jsonResponse(200, body);
  } finally {
    await host.close();
  }
}
