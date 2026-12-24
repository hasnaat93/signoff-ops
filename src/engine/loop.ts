/**
 * The loop (plan 3.7): check limits, ask the driver, journal the step, run each call in order.
 *
 * Per call: validate (Ajv) -> policy -> read: execute | write: stop at the gate. All calls of one model step get a step
 * record when the step starts. A step is "open" while the last message is the assistant message and a call is unanswered.
 * It stops only at a write gate (the remaining calls are answered "not executed") or when the run ends or hits a limit
 * (same answer), so an open step always waits on exactly one write.
 *
 * Host-local tools: host__submit_plan, host__load_workflow, host__finish (plan 3.6).
 */
import { z } from "zod";
import { fromModelName } from "../domain/types.ts";
import type { PlanStep, RunState, StepRecord } from "../domain/types.ts";
import type { DriverCall, DriverContext, ModelTool } from "../drivers/types.ts";
import { evaluatePolicy } from "../host/policy.ts";
import type { CatalogTool } from "../host/types.ts";
import { validateArgs } from "../host/validate.ts";
import { checkFinish } from "./finish-check.ts";
import { checkLimits } from "./limits.ts";
import {
  addJournal,
  clip,
  closeStepIfComplete,
  elapsedMs,
  endForLimit,
  endRun,
  executeRead,
  markNotExecuted,
  openGate,
  policyContext,
  redactForState,
  safeArgs,
  setPlanStatus,
  toolIdOf,
  unknownArgKeys,
} from "./executor.ts";
import type { Rt } from "./executor.ts";

// ---- host-local tools -------------------------------------------------------------------------

const PlanInput = z.strictObject({
  goal: z.string().min(1).max(300),
  steps: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(20),
        description: z.string().min(1).max(300),
        kind: z.enum(["read", "write"]),
        tool: z.string().min(1).max(80).optional(),
      }),
    )
    .min(1)
    .max(12),
});
const WorkflowInput = z.strictObject({ name: z.string().min(1).max(64) });
const FinishInput = z.strictObject({
  status: z.enum(["done", "stopped", "insufficient_evidence"]),
  summary: z.string().min(1).max(4000),
  evidence: z.array(z.string().min(1).max(64)).max(40),
  actions: z.array(z.strictObject({ tool: z.string().min(1).max(80), result_id: z.string().min(1).max(64) })).max(10),
});

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

/** The host-local tools as the model sees them. */
export const HOST_MODEL_TOOLS: ModelTool[] = [
  {
    name: "host__submit_plan",
    description:
      "Record your plan before you propose your first write: the goal and the ordered steps, each a read or a write with its tool (for example tracker.get_issue). Call it again to amend the plan.",
    inputSchema: jsonSchema(PlanInput),
  },
  {
    name: "host__load_workflow",
    description: "Load the instructions of a workflow template by name. The names and descriptions are in the system prompt.",
    inputSchema: jsonSchema(WorkflowInput),
  },
  {
    name: "host__finish",
    description:
      "End the run. status is done when the request is complete, stopped when you stop on purpose, insufficient_evidence when the evidence needed does not exist. " +
      "evidence lists only ids that a read tool returned (issue, runbook, task or channel ids). " +
      "actions lists every write this run recorded as {tool, result_id}, for example {tool: board.create_task, result_id: BRD-0945}: ids the run created (BRD-, msg_, cmt_) go in actions, never in evidence. " +
      "A stopped or insufficient_evidence finish must claim no actions. The host checks all of this; a failed check gives you one correction turn, a second failure ends the run.",
    inputSchema: jsonSchema(FinishInput),
  },
];

export function findCatalogTool(rt: Rt, server: string, tool: string): CatalogTool | undefined {
  return rt.catalog.tools.find((t) => t.server === server && t.name === tool);
}

function zodProblems(err: z.ZodError): string[] {
  // A message may quote a key the model sent (a "Unrecognized key" issue): cut it, it is never needed in full.
  return err.issues.slice(0, 3).map((i) => clip(`${i.path.length > 0 ? i.path.join(".") : "arguments"}: ${i.message}`, 100));
}

// ---- classification ---------------------------------------------------------------------------

function newStepRecord(rt: Rt, call: DriverCall, modelStep: number): StepRecord {
  const base = { id: `s${rt.state.steps.length + 1}`, callId: call.id, name: call.name, args: call.input, status: "proposed" as const, modelStep, attempts: 0 };
  if (call.name.startsWith("host__")) return { ...base, kind: "host", server: "host", tool: call.name.slice("host__".length) };
  const parsed = fromModelName(call.name);
  if (!parsed) return { ...base, kind: "write", server: "unknown", tool: call.name.slice(0, 80) };
  const ct = findCatalogTool(rt, parsed.server, parsed.tool);
  const policyClass = Object.hasOwn(rt.deps.policy.tools, `${parsed.server}.${parsed.tool}`) ? rt.deps.policy.tools[`${parsed.server}.${parsed.tool}`].class : undefined;
  // A tool the policy does not know is shown as a write when its annotation says so (display only; the class never decides anything),
  // so a denied broadcast shows as a blocked write. An unknown name is also shown as a write: the safer thing to show.
  const kind = policyClass ?? (ct === undefined || ct.annotationClass !== "read" ? "write" : "read");
  return { ...base, kind, server: parsed.server, tool: parsed.tool };
}

// ---- the loop ---------------------------------------------------------------------------------

/**
 * Runs model steps until a gate, a crash, the end or a limit. Precondition: `state.status` is "running".
 * The time budget restarts here: time a human spends at a gate is never counted.
 */
export async function runLoop(rt: Rt): Promise<void> {
  rt.state.advanceStartedAtMs = rt.deps.clock.now();
  for (;;) {
    if (rt.state.status !== "running") return;
    closeStepIfComplete(rt);
    const limit = checkLimits(rt.state, rt.deps.policy, rt.deps.driver.id, elapsedMs(rt), { beforeModelStep: true });
    if (limit) {
      endForLimit(rt, limit);
      return;
    }
    if (!(await oneModelStep(rt))) return;
  }
}

const OUTCOME_REASON = {
  refusal: "The model declined to continue (refusal). No tools were run.",
  max_tokens: "The model ran out of output tokens (max_tokens) before finishing the step. No tools were run.",
  schema_enforcement_failed: "The model's answer did not match the required format (schema_enforcement_failed). No tools were run.",
  unsupported_stop: "The model API stopped for a reason this loop does not handle (pause_turn, stop_sequence or model_context_window_exceeded). No tools were run.",
} as const;

const NOT_EXECUTED = {
  gate: "not executed: awaiting approval earlier in this turn",
  end: "not executed: the run ended earlier in this turn",
  limit: "not executed: a run limit was reached before this call",
} as const;

/** @returns true to go on with the next model step, false when the advance is over (gate, end, limit). */
async function oneModelStep(rt: Rt): Promise<boolean> {
  const s = rt.state;
  const idx = s.limitsUsed.modelSteps;
  const workflows = rt.workflows.list();
  const view: RunState = structuredClone(s);
  const ctx: DriverContext = {
    runId: s.runId,
    request: s.request,
    variant: s.variant,
    modelStep: idx,
    cursor: s.cursor,
    system: rt.systemPrompt(s.variant, workflows),
    tools: [
      ...rt.catalog.tools.filter((t) => t.listedToModel).map((t) => ({ name: t.modelName, description: t.description, inputSchema: t.modelInputSchema })),
      ...HOST_MODEL_TOOLS,
    ],
    workflows,
    state: view,
  };
  const step = await rt.deps.driver.next(view.messages, ctx);

  if (step.usage) {
    s.usage = { inputTokens: s.usage.inputTokens + step.usage.inputTokens, outputTokens: s.usage.outputTokens + step.usage.outputTokens };
  }
  if (step.cursor !== undefined) s.cursor = step.cursor;
  if (step.diverged && !s.diverged) {
    s.diverged = { ...step.diverged };
    addJournal(rt, "diverged", step.diverged.stepId, { stepId: step.diverged.stepId, expectedHash: step.diverged.expectedHash, actualHash: step.diverged.actualHash });
  }
  if (step.branch !== undefined) {
    s.branchTaken = clip(step.branch, 120);
    addJournal(rt, "branch_taken", undefined, { branch: s.branchTaken });
  }
  if (step.halt) {
    endRun(rt, step.halt.status, clip(step.halt.reason, 300));
    return false;
  }

  const note = clip(step.note ?? "", 400);
  const text = note === "" ? [] : [{ type: "text" as const, text: redactForState(note) }];

  if (step.outcome) {
    s.limitsUsed.modelSteps += 1;
    addJournal(rt, "model_step", undefined, { index: idx, note, outcome: step.outcome });
    s.messages.push({ role: "assistant", content: step.assistantContent ?? (text.length > 0 ? text : [{ type: "text", text: `(${step.outcome})` }]) });
    endRun(rt, "stopped", OUTCOME_REASON[step.outcome]);
    return false;
  }

  const calls: DriverCall[] = step.calls.slice();
  if (step.final !== undefined && !calls.some((c) => c.name === "host__finish")) {
    calls.push({ id: `final_${idx}`, name: "host__finish", input: { status: "done", summary: clip(step.final, 3900) || "(no summary)", evidence: [], actions: [] } });
  }
  s.limitsUsed.modelSteps += 1;
  addJournal(rt, "model_step", undefined, {
    index: idx,
    note,
    calls: calls.map((c) => clip(c.name, 80)),
    ...(step.promptHashDrift ? { promptHashDrift: true } : {}),
  });

  // The stored tool_use input is cut and redacted like any argument that is shown: the document is visible to the visitor, and a
  // denied write may carry a secret or a huge string. Thinking and text blocks from the driver are kept as they are.
  const content = (step.assistantContent ? [...step.assistantContent] : [...text]).map((b) => (b.type === "tool_use" ? { ...b, input: safeArgs((b as { input?: unknown }).input) } : b));
  for (const c of calls) {
    if (!content.some((b) => b.type === "tool_use" && (b as { id?: unknown }).id === c.id)) content.push({ type: "tool_use", id: c.id, name: clip(c.name, 80), input: safeArgs(c.input) });
  }
  if (calls.length === 0) {
    // A step with no call and no final: say so and let the model try again. The step limit bounds this.
    s.messages.push({ role: "assistant", content: content.length > 0 ? content : [{ type: "text", text: "(no action)" }] });
    s.messages.push({ role: "user", content: [{ type: "text", text: "No tool was called. Call a tool, or call host__finish to end the run." }] });
    return true;
  }
  s.messages.push({ role: "assistant", content });

  // One record per call, ids s1.. in proposal order, assigned before anything runs.
  const recs = calls.map((c) => {
    const r = newStepRecord(rt, c, idx);
    s.steps.push(r);
    return r;
  });

  let stop: keyof typeof NOT_EXECUTED | undefined;
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (stop !== undefined) {
      markNotExecuted(rt, rec, NOT_EXECUTED[stop]);
      continue;
    }
    const isFinish = rec.kind === "host" && rec.tool === "finish";
    if (!isFinish) {
      // The model-step count was checked before this step began: the step being run is allowed to finish its calls.
      const limit = checkLimits({ ...s, limitsUsed: { ...s.limitsUsed, modelSteps: 0 } }, rt.deps.policy, rt.deps.driver.id, elapsedMs(rt));
      if (limit) {
        endForLimit(rt, limit);
        stop = "limit";
        markNotExecuted(rt, rec, NOT_EXECUTED.limit);
        continue;
      }
      s.limitsUsed.toolCalls += 1;
    }
    const outcome = await processCall(rt, rec, calls[i]);
    if (outcome === "pause") stop = "gate";
    else if (outcome === "end") stop = "end";
  }
  // Answer the rest of the turn, then build the single result message if the step is complete.
  closeStepIfComplete(rt);
  return s.status === "running";
}

type CallOutcome = "ok" | "pause" | "end";

function fail(rt: Rt, rec: StepRecord, code: string, message: string, journal = true): void {
  rec.status = "failed";
  rec.error = { code, message, retryable: false };
  rec.resultText = message;
  if (journal) addJournal(rt, "step_failed", rec.id, { tool: toolIdOf(rec), error: { code, retryable: false } });
}

async function processCall(rt: Rt, rec: StepRecord, call: DriverCall): Promise<CallOutcome> {
  if (rec.kind === "host") return processHostCall(rt, rec, call);
  const s = rt.state;
  const ct = findCatalogTool(rt, rec.server, rec.tool);
  const id = toolIdOf(rec);

  // Unknown tool, or one the policy does not list: denied, journaled, never shown to a model. No schema check: nothing is run.
  if (ct === undefined || !ct.listedToModel) {
    const decision =
      ct === undefined
        ? { decision: "deny" as const, rule: "not_in_policy", reasons: [`tool ${clip(call.name, 60)} is not offered by any server`], warnings: [] }
        : evaluatePolicy(rt.deps.policy, id, call.input, policyContext(s, rec.id));
    rec.args = safeArgs(call.input);
    addJournal(rt, "tool_proposed", rec.id, { tool: id, args: rec.args });
    deny(rt, rec, decision);
    return "ok";
  }

  // Schema first, and unknown argument names too: nothing unvalidated is journaled, hashed or sent.
  const v = validateArgs(ct, call.input);
  const problems = v.ok ? unknownArgKeys(ct, call.input) : v.errors;
  if (problems.length > 0) {
    rec.args = safeArgs(call.input);
    addJournal(rt, "tool_proposed", rec.id, { tool: id, args: rec.args });
    fail(rt, rec, "INVALID_INPUT", `invalid arguments for ${rec.name}: ${problems.join("; ")}. Fix them and call again.`);
    setPlanStatus(rt, id, "failed");
    return "ok";
  }

  addJournal(rt, "tool_proposed", rec.id, { tool: id, args: rec.args });
  const decision = evaluatePolicy(rt.deps.policy, id, call.input, policyContext(s, rec.id));
  rec.policy = decision;
  if (decision.decision === "deny") {
    rec.args = safeArgs(call.input);
    deny(rt, rec, decision);
    return "ok";
  }
  addJournal(rt, "policy_decision", rec.id, { tool: id, decision: decision.decision, reasons: decision.reasons, warnings: decision.warnings });
  // The plan is required before a write is proposed. Policy comes first, so a denied write always shows as denied.
  if (decision.decision === "approval" && s.plan.length === 0) {
    fail(rt, rec, "PLAN_REQUIRED", "no plan recorded: call host__submit_plan before you propose a write, then propose it again.");
    return "ok";
  }
  if (decision.decision === "allow") {
    rec.status = "allowed";
    setPlanStatus(rt, id, "running");
    await executeRead(rt, rec, ct);
    return "ok";
  }
  openGate(rt, rec);
  return "pause";
}

function deny(rt: Rt, rec: StepRecord, decision: NonNullable<StepRecord["policy"]>): void {
  rec.policy = decision;
  rec.status = "denied";
  rec.resultText = `denied by policy rule ${decision.rule ?? "policy"}: ${decision.reasons.join("; ") || "not allowed"}`;
  addJournal(rt, "policy_decision", rec.id, { tool: toolIdOf(rec), decision: "deny", rule: decision.rule, reasons: decision.reasons, warnings: decision.warnings });
  setPlanStatus(rt, toolIdOf(rec), "blocked");
}

async function processHostCall(rt: Rt, rec: StepRecord, call: DriverCall): Promise<CallOutcome> {
  const s = rt.state;
  switch (rec.tool) {
    case "submit_plan": {
      const p = PlanInput.safeParse(call.input);
      if (!p.success) {
        rec.args = safeArgs(call.input);
        fail(rt, rec, "INVALID_INPUT", `invalid plan: ${zodProblems(p.error).join("; ")}. Fix it and call host__submit_plan again.`);
        return "ok";
      }
      const ids = new Set(p.data.steps.map((x) => x.id));
      if (ids.size !== p.data.steps.length) {
        fail(rt, rec, "INVALID_INPUT", "invalid plan: step ids must be unique.");
        return "ok";
      }
      const before = new Map(s.plan.map((x) => [x.id, x.status]));
      const amended = s.plan.length > 0;
      s.plan = p.data.steps.map((x): PlanStep => {
        const tool = x.tool === undefined ? undefined : x.tool.includes("__") ? `${x.tool.slice(0, x.tool.indexOf("__"))}.${x.tool.slice(x.tool.indexOf("__") + 2)}` : x.tool;
        return { id: x.id, description: x.description, kind: x.kind, ...(tool === undefined ? {} : { tool }), status: before.get(x.id) ?? "planned" };
      });
      addJournal(rt, "plan_recorded", rec.id, { goal: p.data.goal, amended, steps: s.plan.map((x) => ({ id: x.id, kind: x.kind, ...(x.tool === undefined ? {} : { tool: x.tool }) })) });
      rec.status = "executed";
      rec.resultText = `Plan recorded with ${s.plan.length} steps${amended ? " (amended)" : ""}.`;
      return "ok";
    }
    case "load_workflow": {
      const p = WorkflowInput.safeParse(call.input);
      if (!p.success) {
        rec.args = safeArgs(call.input);
        fail(rt, rec, "INVALID_INPUT", `invalid arguments: ${zodProblems(p.error).join("; ")}.`);
        return "ok";
      }
      const w = rt.workflows.read(p.data.name);
      if (!w) {
        fail(rt, rec, "NOT_FOUND", `no workflow named ${clip(p.data.name, 64)}; known: ${rt.workflows.list().map((x) => x.name).join(", ") || "none"}.`);
        return "ok";
      }
      rec.status = "executed";
      rec.resultText = clip(w.body, 6000);
      addJournal(rt, "read_executed", rec.id, { tool: "host.load_workflow", name: p.data.name });
      return "ok";
    }
    case "finish":
      return processFinish(rt, rec, call);
    default:
      rec.args = safeArgs(call.input);
      deny(rt, rec, { decision: "deny", rule: "not_in_policy", reasons: [`host tool ${clip(rec.tool, 40)} does not exist`], warnings: [] });
      return "ok";
  }
}

/** AC-16: check the finish, allow one correction turn, then stop. */
function processFinish(rt: Rt, rec: StepRecord, call: DriverCall): CallOutcome {
  const s = rt.state;
  const p = FinishInput.safeParse(call.input);
  const check = p.success ? checkFinish(s, p.data) : ({ ok: false, problems: zodProblems(p.error).map((m) => `host__finish arguments are invalid: ${m}.`) } as const);
  if (check.ok && p.success) {
    s.finish = p.data;
    addJournal(rt, "finish_checked", rec.id, { ok: true, passed: check.passed });
    rec.status = "executed";
    rec.resultText = "finish accepted";
    if (p.data.status === "done") endRun(rt, "done", undefined);
    else endRun(rt, "stopped", clip(p.data.summary, 300));
    return "end";
  }
  const problems = check.ok ? [] : check.problems;
  addJournal(rt, "finish_checked", rec.id, { ok: false, problems });
  addJournal(rt, "finish_rejected", rec.id, { problems, corrections: s.finishCorrections });
  rec.args = safeArgs(call.input);
  if (s.finishCorrections >= 1) {
    rec.status = "failed";
    rec.error = { code: "FINISH_REJECTED", message: "finish rejected twice", retryable: false };
    rec.resultText = `finish rejected again: ${problems.join(" ")}`;
    endRun(rt, "stopped_check_failed", clip(`The finish was rejected twice. ${problems.join(" ")}`, 400));
    return "end";
  }
  s.finishCorrections += 1;
  fail(rt, rec, "FINISH_REJECTED", `finish rejected: ${problems.join(" ")} Fix this and call host__finish again. You have one correction.`, false);
  return "ok";
}
