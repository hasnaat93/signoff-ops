/**
 * Read and write execution and the runtime helpers the loop and the engine actions share.
 *
 * The engine keeps no hidden state: everything it needs to resume lives in `RunState`. Facts this file relies on:
 *  - A model step is "open" while the last message is the assistant message and some of its calls are not answered.
 *    Every call has a StepRecord from the moment the step starts, so the single tool_result user message is built
 *    from those records once all are answered (`closeStepIfComplete`).
 *  - `resultText` of a step is what the model sees (redacted, cut); untrusted read results are wrapped when the
 *    message is built, not stored wrapped.
 *  - Policy context (issues read, writes accepted) is rebuilt from the journal and the steps (`policyContext`).
 *  - Between `intent_logged` and `effect_recorded` nothing checks a limit: a started write always gets its record.
 */
import { isoAt } from "../domain/clock.ts";
import { InjectedCrash } from "../domain/errors.ts";
import type { ToolError } from "../domain/errors.ts";
import { hashOf } from "../domain/hash.ts";
import { approvalHash, argsHash, idempotencyKey } from "../domain/keys.ts";
import { redactDeep, redactString } from "../domain/redact.ts";
import type { Approval, JournalType, PlanStep, RunState, RunStatus, ServerName, StepRecord, Variant } from "../domain/types.ts";
import type { WorkflowInfo } from "../drivers/types.ts";
import { evaluatePolicy } from "../host/policy.ts";
import { validateArgs } from "../host/validate.ts";
import { wrapUntrusted } from "../host/mcp-host.ts";
import type { Catalog, CatalogTool, HostCallRequest, HostCallResult, PolicyContext } from "../host/types.ts";
import { applyExpiry, canSend, createApproval, markUsed, reissue, voidApproval } from "./approvals.ts";
import type { ApprovalSubject } from "./approvals.ts";
import type { EngineDeps } from "./engine.ts";
import { makeEntry } from "./journal.ts";
import { limitReason } from "./limits.ts";
import { withRetry } from "./retry.ts";
import type { RetryOutcome } from "./retry.ts";

/** An action the engine cannot apply in the current state (wrong status, unknown step, invalid edit). The API layer maps it to a 400. */
export class EngineActionError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "EngineActionError";
    this.code = code;
  }
}

/** Longest tool-result text kept in a step record (and therefore shown to the model). The state holds it twice (steps and messages). */
export const MAX_RESULT_TEXT = 3000;
/** Longest model-supplied string kept for a denied or invalid call (cut before any regex runs on it). */
export const MAX_PROPOSED_STRING = 2000;

export interface WorkflowSource {
  list(): WorkflowInfo[];
  read(name: string): { body: string } | null;
}

/** One `apply` call: the working copy of the state, mutated in place, and what the engine needs to work on it. */
export interface Rt {
  deps: EngineDeps;
  /** a private copy of the caller's state; the caller's object is never touched */
  state: RunState;
  catalog: Catalog;
  systemPrompt: (variant: Variant, workflows: readonly WorkflowInfo[]) => string;
  workflows: WorkflowSource;
  /** the write step being sent, so the crash handler knows which step crashed */
  activeStepId?: string;
}

export function toolIdOf(rec: { server: string; tool: string }): string {
  return `${rec.server}.${rec.tool}`;
}

export function addJournal(rt: Rt, type: JournalType, stepId: string | undefined, data: unknown): void {
  rt.state.journal.push(makeEntry(rt.state.journal, rt.deps.clock, { type, ...(stepId === undefined ? {} : { stepId }), data }));
}

/** Copies the service's record and the fault-injection counter back into the state. */
export function syncHost(rt: Rt): void {
  const snap = rt.deps.host.snapshot();
  rt.state.effects = snap.effects.map((e) => ({ ...e }));
  if (snap.flaky !== undefined) rt.state.flaky = { ...snap.flaky };
}

export function findStep(state: RunState, id: string): StepRecord | undefined {
  return state.steps.find((s) => s.id === id);
}

export function latestApprovalIndex(state: RunState, stepId: string): number {
  for (let i = state.approvals.length - 1; i >= 0; i--) if (state.approvals[i].stepId === stepId) return i;
  return -1;
}

export function latestApproval(state: RunState, stepId: string): Approval | undefined {
  const i = latestApprovalIndex(state, stepId);
  return i < 0 ? undefined : state.approvals[i];
}

export function subjectOf(rt: Rt, rec: StepRecord): ApprovalSubject {
  return { runId: rt.state.runId, stepId: rec.id, server: rec.server, tool: rec.tool, args: rec.args };
}

export function elapsedMs(rt: Rt): number {
  return rt.deps.clock.now() - (rt.state.advanceStartedAtMs ?? rt.deps.clock.now());
}

// ---- text helpers -----------------------------------------------------------------------------

export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Text kept from a tool result: cut, redacted, cut again (so a cut never leaves half a secret and the regex never sees a huge string). */
export function resultTextFor(text: string, max = MAX_RESULT_TEXT): string {
  return clip(redactString(text.length > max * 3 ? text.slice(0, max * 3) : text), max);
}

/**
 * Text of a successful tool result as it is stored and shown to the model. A structured result is redacted value by value and
 * serialised again: redacting the serialised text lets a secret pattern (`\\S+` after `TOKEN=`) run on through the JSON
 * punctuation and destroy the structure. Text-only results fall back to the plain text path.
 */
export function resultModelText(r: { text: string; structured?: unknown }, max = MAX_RESULT_TEXT): string {
  if (r.structured !== undefined && r.structured !== null && typeof r.structured === "object") return clip(JSON.stringify(redactDeep(r.structured)), max);
  return resultTextFor(r.text, max);
}

/** Deep copy of model-supplied arguments with long strings cut, then redacted. Used for calls that never reach a server. */
export function safeArgs(value: unknown): unknown {
  const cut = (v: unknown, depth: number): unknown => {
    if (typeof v === "string") return v.length > MAX_PROPOSED_STRING ? `${v.slice(0, MAX_PROPOSED_STRING)}…` : v;
    if (depth > 8) return "[too deep]";
    if (Array.isArray(v)) return v.slice(0, 50).map((x) => cut(x, depth + 1));
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k.slice(0, 80), cut(x, depth + 1)]));
    return v;
  };
  return redactDeep(cut(value, 0));
}

/**
 * Argument names the model-facing schema does not list. The discovered schemas (zod objects) let unknown keys through
 * Ajv, so the engine refuses them itself: an unknown key would otherwise flow into the hash, the gate and the server call.
 * Only plain short names are echoed in the message.
 */
export function unknownArgKeys(ct: CatalogTool, args: unknown): string[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return [];
  const props = ct.modelInputSchema.properties;
  if (props === null || typeof props !== "object") return [];
  const known = new Set(Object.keys(props));
  return Object.keys(args)
    .filter((k) => !known.has(k))
    .map((k) => (/^[A-Za-z0-9_.-]{1,40}$/.test(k) ? `unexpected argument "${k}"` : "unexpected argument (name not shown)"));
}

/** Cut, then redact, a short model- or visitor-written text before it goes into the state. */
export function redactForState(text: string, max = 1000): string {
  return redactString(text.length > max ? text.slice(0, max) : text);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Ids a read result contains, taken from the structured result fields only (never from free text, so an id that an
 * injected comment merely mentions does not count as "read"): issue id, `issues[].id`, `hits[].doc_id`, `tasks[].id`, `channels[].name`.
 */
export function extractEvidenceIds(server: string, tool: string, structured: unknown): string[] {
  const s = structured !== null && typeof structured === "object" ? (structured as Record<string, unknown>) : {};
  const out: string[] = [];
  const list = (key: string, field: string): void => {
    const arr = s[key];
    if (!Array.isArray(arr)) return;
    for (const row of arr) {
      if (row === null || typeof row !== "object") continue;
      const id = str((row as Record<string, unknown>)[field]);
      if (id !== undefined) out.push(id);
    }
  };
  switch (`${server}.${tool}`) {
    case "tracker.get_issue": {
      const id = str(s.id);
      if (id !== undefined) out.push(id);
      break;
    }
    case "tracker.list_issues":
      list("issues", "id");
      break;
    case "tracker.search_docs":
      list("hits", "doc_id");
      break;
    case "board.search_tasks":
      list("tasks", "id");
      break;
    case "notify.list_channels":
      list("channels", "name");
      break;
    default:
      break;
  }
  return [...new Set(out)];
}

/** The id a recorded write returned. */
export function resultIdOf(structured: unknown): string | undefined {
  if (structured === null || typeof structured !== "object") return undefined;
  const r = structured as Record<string, unknown>;
  return str(r.id) ?? str(r.comment_id) ?? str(r.message_id) ?? str(r.broadcast_id);
}

// ---- policy context ---------------------------------------------------------------------------

/**
 * Write steps that count against `maxPerRun`: proposed and not rejected or denied, that is approved, open, sent or recorded.
 * A rejected write does not count, so after a reject the model can adapt once (R1b); a denied one never counted.
 */
const COUNTED: ReadonlySet<string> = new Set(["awaiting_approval", "approved", "void", "expired", "sent", "recorded", "crashed"]);

/** Rebuilt from the state each time: issues come from `read_executed` journal entries (structured facts, not the cut text). */
export function policyContext(state: RunState, excludeStepId?: string): PolicyContext {
  const issues: PolicyContext["issues"] = {};
  let lastIssueId: string | undefined;
  for (const e of state.journal) {
    if (e.type !== "read_executed" || typeof e.data !== "object" || e.data === null) continue;
    const issue = (e.data as Record<string, unknown>).issue;
    if (issue === null || typeof issue !== "object") continue;
    const i = issue as Record<string, unknown>;
    if (typeof i.id !== "string" || typeof i.severity !== "string") continue;
    issues[i.id] = { severity: i.severity as "P1", owner_team: typeof i.owner_team === "string" ? (i.owner_team as "dispatch") : null };
    lastIssueId = i.id;
  }
  const writeCounts: Record<string, number> = {};
  for (const s of state.steps) {
    if (s.kind !== "write" || s.id === excludeStepId) continue;
    if (COUNTED.has(s.status) || (s.status === "failed" && s.key !== undefined)) writeCounts[toolIdOf(s)] = (writeCounts[toolIdOf(s)] ?? 0) + 1;
  }
  return { issues, ...(lastIssueId === undefined ? {} : { lastIssueId }), writeCounts };
}

// ---- plan, run end, model step closing --------------------------------------------------------

function normalizeTool(name: string): string {
  const i = name.indexOf("__");
  return i > 0 ? `${name.slice(0, i)}.${name.slice(i + 2)}` : name;
}

export function setPlanStatus(rt: Rt, toolId: string, status: PlanStep["status"]): void {
  const open: PlanStep["status"][] = ["planned", "running"];
  const hit = rt.state.plan.find((p) => p.tool !== undefined && normalizeTool(p.tool) === toolId && open.includes(p.status));
  if (hit) hit.status = status;
}

const ANSWERED: ReadonlySet<string> = new Set(["executed", "recorded", "denied", "rejected", "failed", "not_executed"]);
const ERROR_STATUSES: ReadonlySet<string> = new Set(["denied", "rejected", "failed", "not_executed"]);

/** A step is answered when the model can be told its outcome. A write that exhausted its retries is `failed` but not answered: the run is paused on it. */
export function isAnswered(state: RunState, rec: StepRecord): boolean {
  return ANSWERED.has(rec.status) && rec.id !== state.crashedStepId;
}

/** What the model sees for one step. Untrusted read results are wrapped here (and not when the red-team variant turns wrapping off). */
function modelContent(rt: Rt, rec: StepRecord): { content: string; isError: boolean } {
  const isError = ERROR_STATUSES.has(rec.status);
  let content = rec.resultText ?? "";
  if (!isError && rec.kind === "read" && rt.deps.wrapUntrusted && rt.deps.policy.tools[toolIdOf(rec)]?.trust === "untrusted") {
    content = wrapUntrusted(rec.server, rec.tool, content);
  }
  return { content, isError };
}

/**
 * Appends the ONE user message holding every tool_result of the open model step, in call order, once all calls are answered.
 * Does nothing when the last message is not an assistant message with tool calls, or when a call is still open.
 * @returns true when a message was appended.
 */
export function closeStepIfComplete(rt: Rt): boolean {
  const msgs = rt.state.messages;
  const last = msgs[msgs.length - 1];
  if (!last || last.role !== "assistant") return false;
  const uses = last.content.filter((b): b is { type: "tool_use"; id: string; name: string; input: unknown } => b.type === "tool_use");
  if (uses.length === 0) return false;
  const modelStep = rt.state.limitsUsed.modelSteps - 1;
  const recs = rt.state.steps.filter((s) => s.modelStep === modelStep);
  if (recs.length !== uses.length || recs.some((r) => !isAnswered(rt.state, r))) return false;
  msgs.push({
    role: "user",
    content: uses.map((u, i) => {
      const { content, isError } = modelContent(rt, recs[i]);
      return { type: "tool_result" as const, tool_use_id: u.id, content, ...(isError ? { is_error: true } : {}) };
    }),
  });
  return true;
}

/** Ends the run with a status. Planned steps that never ran are marked skipped. */
export function endRun(rt: Rt, status: RunStatus, reason: string | undefined): void {
  const s = rt.state;
  s.status = status;
  if (reason === undefined) delete s.statusReason;
  else s.statusReason = reason;
  for (const p of s.plan) if (p.status === "planned") p.status = "skipped";
  addJournal(rt, "run_finished", undefined, { status, ...(reason === undefined ? {} : { reason }) });
  closeStepIfComplete(rt);
}

/** Stops the advance for a limit. `limit_time` is resumable; the others end the run. */
export function endForLimit(rt: Rt, limit: RunStatus): void {
  const reason = limitReason(limit, rt.deps.policy);
  if (limit === "limit_time") {
    rt.state.status = "limit_time";
    rt.state.statusReason = reason;
    addJournal(rt, "run_finished", undefined, { status: limit, reason, resumable: true });
    closeStepIfComplete(rt);
    return;
  }
  endRun(rt, limit, reason);
}

export function markNotExecuted(rt: Rt, rec: StepRecord, why: string): void {
  rec.status = "not_executed";
  rec.resultText = why;
  rec.args = safeArgs(rec.args);
  addJournal(rt, "tool_proposed", rec.id, { tool: toolIdOf(rec), args: rec.args, notExecuted: true, reason: why });
}

// ---- reads ------------------------------------------------------------------------------------

function toError(r: HostCallResult): ToolError {
  return r.error ?? { code: "INTERNAL", message: clip(r.text, 200), retryable: false };
}

async function callWithRetry(rt: Rt, rec: StepRecord, req: HostCallRequest): Promise<RetryOutcome<HostCallResult, ToolError>> {
  return withRetry<HostCallResult, ToolError>(
    async () => {
      const r = await rt.deps.host.callTool(req);
      syncHost(rt);
      return r.ok ? { ok: true, value: r } : { ok: false, error: toError(r) };
    },
    {
      maxAttempts: rt.deps.policy.limits.maxAttempts,
      sleep: rt.deps.sleep,
      isRetryable: (e) => e.retryable,
      onRetry: (info) =>
        addJournal(rt, "retry_scheduled", rec.id, {
          attempt: info.attempt,
          nextAttempt: info.nextAttempt,
          delayMs: info.delayMs,
          error: { code: info.error.code, retryable: info.error.retryable },
        }),
    },
  );
}

function recordFailure(rec: StepRecord, error: ToolError, attempts: number): void {
  rec.status = "failed";
  rec.attempts = attempts;
  // An error answer has a hash too (of its code), so a recording can tell a recorded error from "no result" and the
  // replay driver reports a recorded error that now succeeds (or the reverse) as a divergence.
  rec.resultHash = hashOf({ error: error.code });
  rec.error = { code: error.code, message: resultTextFor(error.message, 300), retryable: error.retryable };
  rec.resultText = `${error.code}: ${rec.error.message}`;
}

/** Executes an allowed read: no approval, retried on transient errors, no idempotency key. A failed read is returned to the model as an error and the run goes on. */
export async function executeRead(rt: Rt, rec: StepRecord, ct: CatalogTool): Promise<void> {
  rt.state.limitsUsed.reads += 1;
  const out = await callWithRetry(rt, rec, { server: ct.server as ServerName, tool: ct.name, args: rec.args as Record<string, unknown>, timeoutMs: rt.deps.policy.limits.callTimeoutMs });
  if (!out.ok) {
    recordFailure(rec, out.error, out.attempts);
    addJournal(rt, "step_failed", rec.id, { tool: toolIdOf(rec), error: { code: out.error.code, retryable: out.error.retryable }, attempts: out.attempts });
    setPlanStatus(rt, toolIdOf(rec), "failed");
    return;
  }
  const r = out.value;
  rec.status = "executed";
  rec.attempts = out.attempts;
  rec.resultHash = hashOf(r.structured ?? r.text);
  rec.resultText = resultModelText(r);
  rec.evidenceIds = extractEvidenceIds(rec.server, rec.tool, r.structured);
  const data: Record<string, unknown> = { tool: toolIdOf(rec), resultHash: rec.resultHash, evidenceIds: rec.evidenceIds, attempts: out.attempts };
  if (toolIdOf(rec) === "tracker.get_issue" && r.structured !== null && typeof r.structured === "object") {
    const s = r.structured as Record<string, unknown>;
    if (typeof s.id === "string" && typeof s.severity === "string") {
      data.issue = { id: s.id, severity: s.severity, owner_team: typeof s.owner_team === "string" ? s.owner_team : null };
    }
  }
  addJournal(rt, "read_executed", rec.id, data);
  setPlanStatus(rt, toolIdOf(rec), "done");
}

// ---- writes -----------------------------------------------------------------------------------

/** Opens the gate for a write the policy sent to approval: pending approval, journal, run paused. */
export function openGate(rt: Rt, rec: StepRecord): void {
  const approval = createApproval(subjectOf(rt, rec), rt.deps.policy, rt.deps.clock.now());
  rt.state.approvals.push(approval);
  rec.status = "awaiting_approval";
  rt.state.status = "awaiting_approval";
  delete rt.state.statusReason;
  addJournal(rt, "approval_requested", rec.id, { hash: approval.hash, expiresAt: approval.expiresAt, tool: toolIdOf(rec) });
  setPlanStatus(rt, toolIdOf(rec), "running");
}

/** Applies the TTL to every pending or approved approval and records the change in the state. Used first by every `apply`. */
export function expireApprovals(rt: Rt): void {
  const now = rt.deps.clock.now();
  rt.state.approvals = rt.state.approvals.map((a) => {
    const next = applyExpiry(a, now);
    if (next !== a) {
      const rec = findStep(rt.state, a.stepId);
      if (rec && (rec.status === "awaiting_approval" || rec.status === "approved")) rec.status = "expired";
    }
    return next;
  });
}

/** Result of trying to send an approved write. `answered`: the step has an outcome the model can be told. `paused`: the run waits (gate reopened, expired, or crashed). */
export type SendOutcome = "answered" | "paused";

function setLatestApproval(rt: Rt, stepId: string, a: Approval): void {
  rt.state.approvals[latestApprovalIndex(rt.state, stepId)] = a;
}

/** The arguments about to go out no longer match the approval: void it, re-check them, and ask again. */
function voidAndAskAgain(rt: Rt, rec: StepRecord, approval: Approval): SendOutcome {
  // `hash` of a void approval is the APPROVAL hash of the arguments as they are now (run, step, tool, args, policy version).
  const currentApprovalHash = approvalHash({ ...subjectOf(rt, rec), policyVersion: rt.deps.policy.version });
  const voided = voidApproval(approval, currentApprovalHash);
  setLatestApproval(rt, rec.id, voided);
  addJournal(rt, "approval_void", rec.id, { reason: "arguments_changed", hash: currentApprovalHash, previousHash: voided.previousHash });

  // The arguments that are about to go out are checked again, like a fresh proposal: schema first, then policy.
  const ct = rt.catalog.tools.find((t) => t.server === rec.server && t.name === rec.tool);
  const checked = ct === undefined ? { ok: false as const, errors: ["tool is not offered by any server"] } : validateArgs(ct, rec.args);
  const extra = ct === undefined ? [] : unknownArgKeys(ct, rec.args);
  const valid = checked.ok && extra.length > 0 ? { ok: false as const, errors: extra } : checked;
  if (!valid.ok) {
    rec.status = "failed";
    rec.args = safeArgs(rec.args);
    rec.error = { code: "INVALID_INPUT", message: `the arguments changed after approval and are not valid: ${valid.errors.join("; ")}`, retryable: false };
    rec.resultText = rec.error.message;
    addJournal(rt, "step_failed", rec.id, { tool: toolIdOf(rec), error: { code: "INVALID_INPUT", retryable: false }, context: "arguments_changed_after_approval" });
    setPlanStatus(rt, toolIdOf(rec), "blocked");
    rt.state.status = "running";
    return "answered";
  }
  const dec = evaluatePolicy(rt.deps.policy, toolIdOf(rec), rec.args, policyContext(rt.state, rec.id));
  if (dec.decision === "deny") {
    rec.policy = dec;
    rec.status = "denied";
    rec.args = safeArgs(rec.args);
    rec.resultText = `denied by policy rule ${dec.rule}: ${dec.reasons.join("; ")}`;
    addJournal(rt, "policy_decision", rec.id, { decision: "deny", rule: dec.rule, reasons: dec.reasons, context: "arguments_changed_after_approval" });
    setPlanStatus(rt, toolIdOf(rec), "blocked");
    rt.state.status = "running";
    return "answered";
  }
  rec.policy = dec;
  const fresh: Approval = { ...reissue(voided, subjectOf(rt, rec), rt.deps.policy, rt.deps.clock.now()), previousHash: voided.previousHash };
  rt.state.approvals.push(fresh);
  rec.status = "awaiting_approval";
  rt.state.status = "awaiting_approval";
  addJournal(rt, "approval_requested", rec.id, { hash: fresh.hash, previousHash: fresh.previousHash, expiresAt: fresh.expiresAt, reason: "arguments_changed" });
  return "paused";
}

/**
 * Sends an approved write.
 *  - mode "first": check the approval against the arguments about to go out, log intent, call, record.
 *  - mode "resend": the step already has intent (it crashed or failed): call again with the same key and journal `reconcile`.
 * Throws InjectedCrash at crash point A (after `intent_logged`) or B (after the call returned, before `effect_recorded`).
 */
export async function sendWrite(rt: Rt, rec: StepRecord, mode: "first" | "resend"): Promise<SendOutcome> {
  const approval = latestApproval(rt.state, rec.id);
  if (!approval) throw new EngineActionError("no_approval", `Step ${rec.id} has no approval.`);
  const nowMs = rt.deps.clock.now();
  const hashNow = argsHash(rec.args);
  const key = idempotencyKey(rt.state.runId, rec.id, rec.server, rec.tool);
  let crashPoint: "before_send" | "after_send" | undefined;

  if (!canSend(approval, hashNow, nowMs)) {
    // Expiry first: an overdue approval is expired whatever the arguments are.
    if (applyExpiry(approval, nowMs).state === "expired") {
      expireApprovals(rt);
      return "paused";
    }
    if (approval.argsHash !== hashNow && approval.state === "approved") return voidAndAskAgain(rt, rec, approval);
    throw new EngineActionError("not_sendable", `The approval for step ${rec.id} is ${approval.state}; it cannot be sent.`);
  }

  rt.activeStepId = rec.id;
  rt.state.status = "running";
  delete rt.state.statusReason;
  rec.key = key;
  // Tries of earlier sends that failed or crashed: the step row, the banner and the status line count every try, the journal entry of each send counts its own.
  const earlierTries = mode === "resend" && (rec.status === "failed" || rec.status === "crashed") ? rec.attempts : 0;
  if (mode === "first") {
    setLatestApproval(rt, rec.id, markUsed(approval, nowMs));
    rec.status = "sent";
    rt.state.limitsUsed.writes += 1;
    addJournal(rt, "intent_logged", rec.id, { key, hash: approval.hash, tool: toolIdOf(rec) });
    crashPoint = rt.state.armedCrash;
    delete rt.state.armedCrash;
    if (crashPoint === "before_send") throw new InjectedCrash("before_send");
  } else {
    rec.status = "sent";
  }

  const out = await callWithRetry(rt, rec, {
    server: rec.server as ServerName,
    tool: rec.tool,
    args: rec.args as Record<string, unknown>,
    idempotencyKey: key,
    timeoutMs: rt.deps.policy.limits.callTimeoutMs,
  });

  if (!out.ok) {
    recordFailure(rec, out.error, earlierTries + out.attempts);
    addJournal(rt, "step_failed", rec.id, { tool: toolIdOf(rec), error: { code: out.error.code, retryable: out.error.retryable }, attempts: out.attempts, exhausted: out.exhausted });
    setPlanStatus(rt, toolIdOf(rec), "failed");
    if (out.exhausted) {
      rt.state.status = "crashed";
      rt.state.crashedStepId = rec.id;
      rt.state.statusReason = `The write to ${toolIdOf(rec)} failed after ${earlierTries + out.attempts} attempts in total (${out.error.code}). Retry sends it again with the same key.`;
      return "paused";
    }
    delete rt.state.crashedStepId;
    return "answered";
  }

  // Crash point B: the service has the effect (the host call returned and the snapshot is copied), the journal does not.
  if (crashPoint === "after_send") throw new InjectedCrash("after_send");

  const r = out.value;
  const structured = r.structured !== null && typeof r.structured === "object" ? (r.structured as Record<string, unknown>) : {};
  const dedup = structured.deduplicated === true;
  if (mode === "resend") addJournal(rt, "reconcile", rec.id, { key, found: dedup });
  rec.status = "recorded";
  rec.attempts = earlierTries + out.attempts;
  // A stored record returned for a repeated send differs from the first answer only in the flag `deduplicated`. The hash that a
  // recording is compared with covers the record, so the flag is read as it was on the first send; the journal and the step still say `deduplicated`.
  rec.resultHash = hashOf(dedup ? { ...structured, deduplicated: false } : (r.structured ?? r.text));
  rec.resultText = resultModelText(r);
  delete rec.error;
  if (dedup) rec.deduplicated = true;
  const resultId = resultIdOf(r.structured);
  addJournal(rt, "effect_recorded", rec.id, { tool: toolIdOf(rec), ...(resultId === undefined ? {} : { resultId }), resultHash: rec.resultHash, ...(dedup ? { deduplicated: true } : {}) });
  setPlanStatus(rt, toolIdOf(rec), "done");
  delete rt.state.crashedStepId;
  return "answered";
}

/** What `apply` does when an InjectedCrash escapes: journal it, pause the run on the step, leave effects and journal as each stood. */
export function handleCrash(rt: Rt, crash: InjectedCrash): void {
  const id = rt.activeStepId;
  const rec = id === undefined ? undefined : findStep(rt.state, id);
  syncHost(rt);
  if (rec) {
    rec.status = "crashed";
    // The service was called once before the crash after send; a crash before send called nothing.
    if (crash.point === "after_send") rec.attempts = Math.max(rec.attempts, 1);
  }
  rt.state.status = "crashed";
  if (id !== undefined) rt.state.crashedStepId = id;
  rt.state.statusReason =
    crash.point === "before_send"
      ? "Injected crash before send: the intent is logged, the service was not called."
      : "Injected crash after send: the service may have the effect, the journal has no record of it.";
  addJournal(rt, "crash_injected", id, { point: crash.point, ...(rec?.key === undefined ? {} : { key: rec.key }) });
}


