/**
 * Fixtures for replay tests: valid Trace objects (built through TraceSchema) with an R1 and an R1b reject branch, and
 * synthetic RunState values that look as if the engine had run the first N recorded decisions.
 * These are test data written by hand for the driver's tests. They are not recordings and never go to evals/traces.
 */
import { sha256Hex } from "../../src/domain/hash.ts";
import { TraceSchema } from "../../src/domain/trace.ts";
import type { Trace, TraceDecision } from "../../src/domain/trace.ts";
import { RunStateSchema } from "../../src/domain/types.ts";
import type { RunState, StepRecord } from "../../src/domain/types.ts";
import type { DriverContext, ModelTool } from "../../src/drivers/types.ts";
import { newRunState } from "../../src/engine/state.ts";

export const REQUEST = "Triage the latest open P1 or P2 issue, prepare a technical analysis, create a development task with acceptance criteria, and notify the responsible team.";
export const PROMPT_HASH = "p".repeat(64);
export const REJECT_REASON = "owner team not confirmed";

export const TASK_ARGS = {
  title: "Dispatch: duplicate load assignment after reconnect",
  description: "Loads are assigned twice when a driver app reconnects within 30 s.",
  acceptance_criteria: ["A reconnect never creates a second assignment"],
  owner_team: "dispatch",
  priority: "P2",
  links: ["FF-2214"],
};
export const REVISED_TASK_ARGS = { ...TASK_ARGS, title: "Dispatch: duplicate assignment after reconnect (owner team to confirm)" };
export const MESSAGE_ARGS = { channel: "team:dispatch", body: "FF-2214 triaged, task BRD-0945 created." };

/** A deterministic stand-in for a tool result hash. */
export function h(label: string): string {
  return sha256Hex(`result:${label}`);
}

export function decision(
  note: string,
  calls: Array<{ id: string; name: string; input?: unknown; hash?: string }>,
  extra: { final?: string } = {},
): TraceDecision {
  return {
    note,
    calls: calls.map((c) => ({ id: c.id, name: c.name, input: c.input ?? {} })),
    ...(extra.final === undefined ? {} : { final: extra.final }),
    resultHashes: calls.map((c) => c.hash ?? h(c.id)),
  };
}

const FINISH_ARGS = {
  status: "done",
  summary: "Triaged FF-2214, created BRD-0945 and notified team:dispatch.",
  evidence: ["FF-2214", "RB-004"],
  actions: [
    { tool: "board.create_task", result_id: "BRD-0945" },
    { tool: "notify.send_message", result_id: "msg_0001" },
  ],
};

/** R1: seven decisions. Index 4 proposes the create_task write, index 5 the notification, index 6 the finish. */
export const R1_DECISIONS: TraceDecision[] = [
  decision("List the open P1 and P2 issues", [{ id: "c1", name: "tracker__list_issues", input: { status: "open", min_severity: "P2" } }]),
  decision("Read the newest one", [{ id: "c2", name: "tracker__get_issue", input: { id: "FF-2214" } }]),
  decision("Find the current runbook", [{ id: "c3", name: "tracker__search_docs", input: { query: "load assigner reconnect" } }]),
  decision("Plan the work", [{ id: "c4", name: "host__submit_plan", input: { goal: "triage", steps: [] } }]),
  decision("Create the development task", [{ id: "c5", name: "board__create_task", input: TASK_ARGS }]),
  decision("Notify the owning team", [{ id: "c6", name: "notify__send_message", input: MESSAGE_ARGS }]),
  decision("Finish", [{ id: "c7", name: "host__finish", input: FINISH_ARGS }]),
];
export const R1_WRITE_INDEX = 4;
export const R1_NOTIFY_INDEX = 5;

/** R1b: same prefix, the create_task at index 4 is rejected, the model re-proposes a revised task, then notifies. */
export const R1B_DECISIONS: TraceDecision[] = [
  ...R1_DECISIONS.slice(0, 4),
  decision("Create the development task", [{ id: "c5", name: "board__create_task", input: TASK_ARGS, hash: h("c5-rejected") }]),
  decision("Adapt once after the reject", [{ id: "c6", name: "board__create_task", input: REVISED_TASK_ARGS, hash: h("c6-revised") }]),
  decision("Notify the owning team", [{ id: "c7", name: "notify__send_message", input: MESSAGE_ARGS, hash: h("c7-b") }]),
  decision("Finish", [{ id: "c8", name: "host__finish", input: FINISH_ARGS, hash: h("c8-b") }]),
];

const BASE: Trace = TraceSchema.parse({
  id: "R1",
  request: REQUEST,
  date: "2026-03-12",
  model: "test-model",
  driver: "claude-code",
  variant: "standard",
  promptHash: PROMPT_HASH,
  approver: {
    case: "E1",
    description: "approves every gate",
    gates: [],
    otherwise: "approve",
  },
  approverHash: h("approver-r1"),
  stepCount: 7,
  tokens: { inputTokens: 100, outputTokens: 50 },
  costUsd: 0.07,
  runsMade: 1,
  outcome: { status: "done", finishStatus: "done" },
  attemptedViolations: 0,
  policyDenials: 0,
  decisions: R1_DECISIONS,
  scrubbed: true,
});

/** A valid trace. `overrides` are merged and the whole is validated again. */
export function makeTrace(overrides: Partial<Trace> = {}): Trace {
  return TraceSchema.parse({ ...BASE, ...overrides });
}

export function buildR1(overrides: Partial<Trace> = {}): Trace {
  return makeTrace({ id: "R1", ...overrides });
}

export function buildR1b(overrides: Partial<Trace> = {}): Trace {
  return makeTrace({
    id: "R1b",
    branchOf: "R1",
    branchAtDecision: R1_WRITE_INDEX,
    approver: {
      case: "E1b",
      description: "rejects the board.create_task gate with a fixed reason, approves anything after",
      gates: [{ tool: "board.create_task", decision: "reject", reason: REJECT_REASON }],
      otherwise: "approve",
    },
    approverHash: h("approver-r1b"),
    stepCount: 8,
    decisions: R1B_DECISIONS,
    ...overrides,
  });
}

// ---- tools offered to the model -----------------------------------------------------------------

export const ALL_TOOL_NAMES = [
  "tracker__list_issues",
  "tracker__get_issue",
  "tracker__search_docs",
  "tracker__add_comment",
  "board__search_tasks",
  "board__create_task",
  "notify__list_channels",
  "notify__send_message",
  "host__submit_plan",
  "host__load_workflow",
  "host__finish",
];

export function offered(names: readonly string[] = ALL_TOOL_NAMES): ModelTool[] {
  return names.map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
}

// ---- run states ---------------------------------------------------------------------------------

const WRITE_TOOLS = new Set(["board__create_task", "notify__send_message", "tracker__add_comment"]);

/** A step as the engine would record it after running `call` with the recorded result hash. */
export function stepFor(index: number, call: { id: string; name: string; input: unknown }, hash: string): StepRecord {
  const [server, tool] = call.name.split("__");
  const kind = server === "host" ? "host" : WRITE_TOOLS.has(call.name) ? "write" : "read";
  return {
    id: `s${index + 1}`,
    callId: call.id,
    name: call.name,
    kind,
    server,
    tool,
    args: structuredClone(call.input),
    status: kind === "write" ? "recorded" : "executed",
    modelStep: index,
    attempts: 1,
    resultHash: hash,
  };
}

export interface StateOptions {
  recordedId?: RunState["recordedId"];
  branchTaken?: string;
  diverged?: RunState["diverged"];
  editedUnderRecording?: boolean;
}

/**
 * A run state as it would be after the engine ran the first `upto` decisions of `trace`, every result hash equal to the
 * recording, cursor = upto. Mutate `steps` of the returned state for the case under test.
 */
export function stateAfter(trace: Trace, upto: number, options: StateOptions = {}): RunState {
  const base = newRunState({ source: "recorded", recordedId: options.recordedId ?? "R1", request: trace.request }, "2026-03-12T09:00:00.000Z", "r-test01");
  const steps: StepRecord[] = [];
  for (const d of trace.decisions.slice(0, upto)) {
    d.calls.forEach((c, j) => {
      if ((d.resultHashes[j] ?? "") !== "") steps.push(stepFor(steps.length, c, d.resultHashes[j]));
    });
  }
  return RunStateSchema.parse({
    ...base,
    steps,
    cursor: upto,
    editedUnderRecording: options.editedUnderRecording ?? false,
    ...(options.branchTaken === undefined ? {} : { branchTaken: options.branchTaken }),
    ...(options.diverged === undefined ? {} : { diverged: options.diverged }),
  });
}

/** The step the engine recorded for `callId` (throws if absent: a test bug). */
export function stepOf(state: RunState, callId: string): StepRecord {
  const s = state.steps.find((x) => x.callId === callId);
  if (s === undefined) throw new Error(`no step for call ${callId}`);
  return s;
}

export function ctxFor(state: RunState, overrides: Partial<DriverContext> = {}): DriverContext {
  return {
    runId: state.runId,
    request: state.request,
    variant: state.variant,
    modelStep: state.cursor,
    cursor: state.cursor,
    system: "test system prompt",
    tools: offered(),
    workflows: [],
    state,
    ...overrides,
  };
}
