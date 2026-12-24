/**
 * The engine (plan 3.1, 3.7): a function of (state, action) plus injected dependencies. It never trusts a driver or a server for a decision.
 * Contract:
 *  - `apply` returns a NEW state (the input is not mutated) with `seq` unchanged (the API layer increments it).
 *  - An injected crash (InjectedCrash) is caught inside: status becomes "crashed", `state.effects` and `state.journal`
 *    are whatever each part had at that moment (plan 3.1 crash model), `crashedStepId` is set.
 *  - Writes go: tool_proposed, policy_decision, approval_requested -> pause; decide -> approval_decided; recompute hash;
 *    intent_logged (approval becomes used) [crash A]; callTool with injected key; [crash B]; effect_recorded (plan 3.2).
 *  - Unknown or denied tools are never shown to the model; a denied call is journaled and answered with an is_error result.
 *  - The engine keeps nothing outside the state: any `apply` can run on a fresh engine and a fresh host built from the state.
 *  - An action that cannot apply (wrong status, unknown step, invalid edit) throws `EngineActionError`; the state is then unchanged.
 *    The one exception to "throw" is a decision on an approval that has expired: the expiry is saved and the state returned,
 *    so the visitor sees EXPIRED and "Request approval again".
 */
import type { Clock, Sleep } from "../domain/clock.ts";
import { isoAt } from "../domain/clock.ts";
import type { RunAction } from "../domain/api.ts";
import { InjectedCrash } from "../domain/errors.ts";
import { sha256Hex } from "../domain/hash.ts";
import { redactString } from "../domain/redact.ts";
import { TERMINAL_STATUSES } from "../domain/types.ts";
import type { RunState, Variant, Source, RecordedId, FlakyConfig, StepRecord } from "../domain/types.ts";
import type { Driver, WorkflowInfo } from "../drivers/types.ts";
import { buildSystemPrompt } from "../drivers/prompts.ts";
import { evaluatePolicy } from "../host/policy.ts";
import type { Policy } from "../host/policy-config.ts";
import type { McpHostPort } from "../host/types.ts";
import { validateArgs } from "../host/validate.ts";
import { approve, edit, reissue, reject } from "./approvals.ts";
import { EngineActionError, addJournal, clip, expireApprovals, findStep, handleCrash, latestApproval, latestApprovalIndex, policyContext, sendWrite, setPlanStatus, subjectOf, toolIdOf, unknownArgKeys } from "./executor.ts";
import type { Rt, WorkflowSource } from "./executor.ts";
import { findCatalogTool, runLoop } from "./loop.ts";
import { newRunState } from "./state.ts";
import { listWorkflows, readWorkflow } from "./workflows.ts";

export { EngineActionError } from "./executor.ts";
export type { WorkflowSource } from "./executor.ts";

export interface EngineDeps {
  clock: Clock;
  sleep: Sleep;
  driver: Driver;
  host: McpHostPort;
  policy: Policy;
  /** set false for the red-team variant (plan 3.8) */
  wrapUntrusted: boolean;
  /** the system prompt for a variant (default: `buildSystemPrompt` of src/drivers/prompts.ts) */
  systemPrompt?: (variant: Variant, workflows: readonly WorkflowInfo[]) => string;
  /** workflow templates: names for the prompt, bodies for host__load_workflow (default: src/engine/workflows.ts) */
  workflows?: WorkflowSource;
}

export interface StartInput {
  runId?: string;
  source: Source;
  workflow?: string;
  request: string;
  recordedId?: RecordedId;
  variant?: Variant;
  flaky?: Pick<FlakyConfig, "tool" | "failFirst">;
}

export type EngineAction = Exclude<RunAction, { action: "start" } | { action: "reset" }>;

export interface Engine {
  start(input: StartInput): Promise<RunState>;
  /** advance | decide | reissue | arm_crash | retry | tamper | set_flaky. `start` and `reset` are handled by the API layer. */
  apply(state: RunState, action: EngineAction): Promise<RunState>;
}

const GATE_STATUSES = new Set(["awaiting_approval", "approved", "void", "expired"]);

/** The write step the run is waiting on: the latest write with an open gate. */
function gateStep(state: RunState): StepRecord | undefined {
  return [...state.steps].reverse().find((s) => s.kind === "write" && GATE_STATUSES.has(s.status));
}

function stepForAction(state: RunState, stepId: string): StepRecord {
  const rec = findStep(state, stepId);
  if (!rec || rec.kind !== "write") throw new EngineActionError("unknown_step", `There is no write step ${clip(stepId, 16)}.`);
  return rec;
}

/** The step a reissue, a decision or a tamper may act on: exactly the open gate, never an older step with a leftover approval. */
function openGateStep(state: RunState, stepId: string): StepRecord {
  const rec = stepForAction(state, stepId);
  if (gateStep(state)?.id !== rec.id) throw new EngineActionError("not_open", `Step ${rec.id} is not the open gate.`);
  return rec;
}

function setApprovalAt(rt: Rt, stepId: string, a: RunState["approvals"][number]): void {
  rt.state.approvals[latestApprovalIndex(rt.state, stepId)] = a;
}

/** Rewrites one string argument (the demo of a buggy layer between approval and send, AC-05). Keeps it inside the policy length cap. */
function tamperedArgs(rt: Rt, rec: StepRecord): Record<string, unknown> {
  const args: Record<string, unknown> = { ...(rec.args as Record<string, unknown>) };
  const key = ["body", "title", "description"].find((k) => typeof args[k] === "string") ?? Object.keys(args).find((k) => typeof args[k] === "string");
  if (key === undefined) throw new EngineActionError("cannot_tamper", "This step has no text argument to rewrite.");
  const suffix = " [changed]";
  const cap = Math.min(rt.deps.policy.tools[toolIdOf(rec)]?.args?.[key]?.maxLength ?? Number.POSITIVE_INFINITY, rt.deps.policy.freeText.maxLength);
  const v = args[key] as string;
  args[key] = (v.length + suffix.length <= cap ? v : v.slice(0, Math.max(0, cap - suffix.length))) + suffix;
  return args;
}

export function createEngine(deps: EngineDeps): Engine {
  const workflows: WorkflowSource = deps.workflows ?? { list: listWorkflows, read: readWorkflow };
  const systemPrompt = deps.systemPrompt ?? buildSystemPrompt;
  const makeRt = (state: RunState, catalog: Rt["catalog"]): Rt => ({ deps, state, catalog, systemPrompt, workflows });

  async function decide(rt: Rt, action: Extract<EngineAction, { action: "decide" }>): Promise<void> {
    const s = rt.state;
    const found = stepForAction(s, action.stepId);
    if (s.status !== "awaiting_approval") throw new EngineActionError("not_awaiting", "The run is not waiting for a decision.");
    if (found.status === "denied") throw new EngineActionError("denied", "A write denied by policy cannot be approved.");
    const rec = openGateStep(s, action.stepId);
    const ap = latestApproval(s, rec.id);
    if (!ap) throw new EngineActionError("not_open", `Step ${rec.id} has no open approval.`);
    if (ap.state === "expired") return; // the expiry is saved (applied at the start of apply); the visitor can request approval again
    if (ap.state !== "pending") throw new EngineActionError("not_pending", `The approval for step ${rec.id} is ${ap.state}, not pending.`);
    const now = rt.deps.clock.now();

    if (action.decision === "reject") {
      const reason = redactString(clip(action.reason ?? "no reason given", 300));
      setApprovalAt(rt, rec.id, reject(ap, now, reason));
      addJournal(rt, "approval_decided", rec.id, { decision: "reject", hash: ap.hash, reason });
      rec.status = "rejected";
      rec.resultText = `rejected by approver: ${reason}`;
      setPlanStatus(rt, toolIdOf(rec), "blocked");
      s.status = "running";
      delete s.statusReason;
      await runLoop(rt);
      return;
    }

    if (action.decision === "edit") {
      if (action.args === undefined) throw new EngineActionError("edit_needs_args", "An edit needs the full replacement arguments.");
      const ct = findCatalogTool(rt, rec.server, rec.tool);
      if (!ct) throw new EngineActionError("unknown_tool", `The tool ${toolIdOf(rec)} is not offered by any server.`);
      const v = validateArgs(ct, action.args);
      const problems = v.ok ? unknownArgKeys(ct, action.args) : v.errors;
      if (problems.length > 0) throw new EngineActionError("edit_invalid", `The edited arguments are not valid: ${problems.join("; ")}`);
      const dec = evaluatePolicy(rt.deps.policy, toolIdOf(rec), action.args, policyContext(s, rec.id));
      if (dec.decision === "deny") throw new EngineActionError("edit_denied", `The edited arguments are denied by policy rule ${dec.rule}: ${dec.reasons.join("; ")}`);
      const before = rec.args;
      const after = structuredClone(action.args);
      const subject = { ...subjectOf(rt, rec), args: after };
      const next = edit(ap, subject, rt.deps.policy, now);
      setApprovalAt(rt, rec.id, { ...next, previousHash: ap.hash });
      rec.args = after;
      rec.policy = dec;
      rec.status = "approved";
      if (s.source === "recorded") s.editedUnderRecording = true;
      addJournal(rt, "approval_decided", rec.id, { decision: "edit", hash: next.hash, previousHash: ap.hash, args_before: before, args_after: after });
    } else {
      const next = approve(ap, now);
      setApprovalAt(rt, rec.id, next);
      addJournal(rt, "approval_decided", rec.id, { decision: "approve", hash: next.hash });
      rec.status = "approved";
    }

    if (action.hold === true) return;
    if ((await sendWrite(rt, rec, "first")) === "paused") return;
    await runLoop(rt);
  }

  return {
    async start(input) {
      const iso = isoAt(deps.clock);
      const runId = input.runId ?? `r-${sha256Hex(`${iso}|${input.source}|${input.request}`).slice(0, 8)}`;
      const state = newRunState(input, iso, runId);
      const rt = makeRt(state, { servers: [], tools: [] });
      addJournal(rt, "run_started", undefined, {
        source: input.source,
        driver: deps.driver.id,
        variant: state.variant,
        request: clip(input.request, 500),
        ...(input.recordedId === undefined ? {} : { recordedId: input.recordedId }),
        ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
        ...(input.flaky === undefined ? {} : { flaky: { tool: input.flaky.tool, failFirst: input.flaky.failFirst } }),
      });
      state.messages.push({ role: "user", content: [{ type: "text", text: clip(input.request, 500) }] });
      return state;
    },

    async apply(input, action) {
      const catalog = action.action === "arm_crash" || action.action === "set_flaky" || action.action === "tamper" ? { servers: [], tools: [] } : await deps.host.catalog();
      const rt = makeRt(structuredClone(input), catalog);
      const s = rt.state;
      try {
        expireApprovals(rt);
        switch (action.action) {
          case "advance": {
            if (TERMINAL_STATUSES.includes(s.status)) throw new EngineActionError("run_ended", "The run has ended.");
            if (s.status === "crashed") throw new EngineActionError("crashed", "The run is paused after a crash. Use retry.");
            if (s.status === "limit_time") {
              s.status = "running";
              delete s.statusReason;
              await runLoop(rt);
            } else if (s.status === "running") {
              await runLoop(rt);
            } else {
              // Awaiting approval: only an approved write that was held (not sent) can go on.
              const rec = gateStep(s);
              const ap = rec === undefined ? undefined : latestApproval(s, rec.id);
              if (rec && ap?.state === "approved" && rec.status === "approved") {
                if ((await sendWrite(rt, rec, "first")) === "answered") await runLoop(rt);
              }
            }
            break;
          }
          case "decide":
            await decide(rt, action);
            break;
          case "reissue": {
            if (s.status !== "awaiting_approval") throw new EngineActionError("not_awaiting", "The run is not waiting for a decision.");
            const rec = openGateStep(s, action.stepId);
            const ap = latestApproval(s, rec.id);
            if (!ap || (ap.state !== "expired" && ap.state !== "void")) throw new EngineActionError("not_reissuable", "Only an expired or void approval can be requested again.");
            const fresh = reissue(ap, subjectOf(rt, rec), rt.deps.policy, rt.deps.clock.now());
            s.approvals.push(fresh);
            rec.status = "awaiting_approval";
            addJournal(rt, "approval_reissued", rec.id, { hash: fresh.hash, previousHash: fresh.previousHash, expiresAt: fresh.expiresAt, was: ap.state });
            break;
          }
          case "arm_crash":
            if (TERMINAL_STATUSES.includes(s.status) || s.status === "crashed") throw new EngineActionError("cannot_arm", "A crash can only be armed on a run that is still going.");
            s.armedCrash = action.point;
            break;
          case "retry": {
            if (s.status !== "crashed" || s.crashedStepId === undefined) throw new EngineActionError("not_crashed", "There is no crashed or failed write to retry.");
            const rec = findStep(s, s.crashedStepId);
            if (!rec) throw new EngineActionError("unknown_step", "The crashed step is missing.");
            if ((await sendWrite(rt, rec, "resend")) === "answered") await runLoop(rt);
            break;
          }
          case "tamper": {
            const rec = openGateStep(s, action.stepId);
            const ap = latestApproval(s, rec.id);
            if (s.status !== "awaiting_approval" || rec.status !== "approved" || ap?.state !== "approved") {
              throw new EngineActionError("not_held", "Tamper works only on an approved write that has not been sent. Approve with hold first.");
            }
            rec.args = tamperedArgs(rt, rec);
            break;
          }
          case "set_flaky":
            if (TERMINAL_STATUSES.includes(s.status)) throw new EngineActionError("run_ended", "The run has ended.");
            s.flaky = { tool: action.tool, failFirst: action.failFirst, seen: 0 };
            break;
        }
      } catch (err) {
        if (err instanceof InjectedCrash) handleCrash(rt, err);
        else throw err;
      }
      return rt.state;
    },
  };
}

