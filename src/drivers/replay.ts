/**
 * Driver "replay" (plan 3.9, 4, AC-18).
 *
 * Only the MODEL's decisions are replayed. Tools, validators, policy and the gate run for real on every request, so a
 * replay can disagree with its recording; when it does, this driver says so and never hides it.
 *
 * How a call works (`next`):
 *  1. Pick the trace being followed: `state.branchTaken` if a branch was taken, else `state.recordedId`
 *     (a branch trace such as R1b selects its parent R1 for the start).
 *  2. Look at the decision served last (`cursor - 1`). Compare the result hash the engine computed for each of its calls
 *     (`state.steps[].resultHash`, matched by `callId`) with the hash in the recording.
 *      - A difference is reported once as `diverged` (the first differing call). The engine keeps the sticky flag.
 *      - After a divergence the replay continues, unless the next recorded call is not offered in `ctx.tools`, or a call
 *        that had a result in the recording now ended in an error or a policy denial: then `halt: halted_diverged`.
 *      - A visitor edit (`state.editedUnderRecording`) never halts. A write whose arguments differ from the recording is
 *        explained by the edit, so its changed result is not reported as a divergence either.
 *  3. A reject at a write gate looks for a trace with `branchOf` = the current trace and `branchAtDecision` = the index of
 *     the decision that proposed the rejected write. Found: continue with that trace's decisions after that index and
 *     return `branch` once. Not found: `halt: stopped` ("no recorded branch for this decision"), never halted_diverged.
 *  4. Otherwise return `decisions[cursor]`, with call ids as recorded and `cursor + 1`.
 *  5. Out of decisions without a finish: an empty-call step with `final` text, so the engine can end the run.
 * A prompt hash that differs from the recording sets `promptHashDrift` on the returned step and changes nothing else.
 *
 * `cursor` is an absolute index into the decisions of the trace being followed. A branch trace repeats the shared
 * prefix, so after a branch the cursor keeps counting in the branch trace.
 *
 * Limit: result hashes cannot tell a recorded error from a recorded success, so a changed result that is an error or a
 * denial now counts as "the recording had a result for it".
 */
import { hashOf } from "../domain/hash.ts";
import type { Trace, TraceDecision } from "../domain/trace.ts";
import type { DivergedInfo, RecordedId, RunState, StepRecord, Variant } from "../domain/types.ts";
import type { Driver, DriverContext, DriverStep } from "./types.ts";
import { promptHash as defaultPromptHash } from "./prompts.ts";
import { traces as committedTraces } from "../traces.ts";

export interface ReplayOptions {
  /** recordings to replay; default: the committed ones in src/traces.ts */
  traces?: readonly Trace[];
  /** the current prompt hash, or a function from variant to it; default: `promptHash` of src/drivers/prompts.ts */
  currentPromptHash?: string | ((variant: Variant) => string);
}

export const NO_BRANCH_REASON = "no recorded branch for this decision";
export const END_OF_RECORDING_TEXT = "The recording ended without a finish call.";

/** Statuses of a step whose result is not comparable with the recording (the run did not execute it). */
const NOT_COMPARABLE = new Set(["rejected", "not_executed"]);

function findTrace(list: readonly Trace[], id: string | undefined): Trace | undefined {
  return id === undefined ? undefined : list.find((t) => t.id === id);
}

/**
 * The trace a run starts in. A branch trace (R1b) is not a start of its own: it selects the trace it branches from (R1).
 * @returns the trace, or undefined when it is not in `list`
 */
export function selectStartTrace(list: readonly Trace[], recordedId: RecordedId | undefined): Trace | undefined {
  const named = findTrace(list, recordedId);
  if (named?.branchOf === undefined) return named;
  return findTrace(list, named.branchOf);
}

/** The trace being followed now: the branch if one was taken, else the start trace. */
function currentTrace(list: readonly Trace[], state: Readonly<RunState>): Trace | undefined {
  if (state.branchTaken !== undefined) return findTrace(list, state.branchTaken);
  return selectStartTrace(list, state.recordedId);
}

/** The latest step the engine recorded for a model tool_use id. */
function stepFor(state: Readonly<RunState>, callId: string): StepRecord | undefined {
  for (let i = state.steps.length - 1; i >= 0; i--) {
    if (state.steps[i].callId === callId) return state.steps[i];
  }
  return undefined;
}

interface HashDiff {
  info: DivergedInfo;
  step: StepRecord;
  /** the call ended in an error or a policy denial */
  failed: boolean;
}

/** Compare what the engine produced for the calls of `prev` with the recorded hashes, in call order. */
function compareDecision(state: Readonly<RunState>, prev: TraceDecision): HashDiff[] {
  const diffs: HashDiff[] = [];
  prev.calls.forEach((call, i) => {
    const expected = prev.resultHashes[i] ?? "";
    if (expected === "") return; // the recording did not execute this call
    const step = stepFor(state, call.id);
    if (step === undefined || NOT_COMPARABLE.has(step.status)) return;
    // The visitor changed this call's arguments: a different result is the edit's doing, not drift.
    if (state.editedUnderRecording && hashOf(step.args) !== hashOf(call.input)) return;
    const actual = step.resultHash ?? "";
    if (actual === expected) return;
    diffs.push({
      info: { stepId: step.id, expectedHash: expected, actualHash: actual },
      step,
      failed: step.error !== undefined || step.status === "denied",
    });
  });
  return diffs;
}

/** Index of the decision in `trace` that proposed `callId`, looking back from `from` first. */
function proposerIndex(trace: Trace, callId: string, from: number): number {
  for (let i = Math.min(from, trace.decisions.length - 1); i >= 0; i--) {
    if (trace.decisions[i].calls.some((c) => c.id === callId)) return i;
  }
  for (let i = trace.decisions.length - 1; i > from; i--) {
    if (trace.decisions[i].calls.some((c) => c.id === callId)) return i;
  }
  return -1;
}

/** Branch traces of `trace` that diverge at decision `index`. */
function branchesAt(list: readonly Trace[], trace: Trace, index: number): Trace[] {
  return list.filter((t) => t.branchOf === trace.id && t.branchAtDecision === index);
}

/** The scripted approver's reject reason for a tool in a trace's approver script (matched in order by tool id). */
function scriptedRejectReason(trace: Trace, toolId: string): string | undefined {
  const gate = trace.approver.gates.find((g) => g.tool === toolId);
  return gate !== undefined && gate.decision === "reject" ? gate.reason : undefined;
}

export interface BranchInfo {
  /** a recorded branch exists for the write at this gate, so a reject continues a recording */
  hasBranch: boolean;
  /** the scripted approver's reason stored in the branch trace; the Desk shows it read-only */
  reason?: string;
}

function isRunState(x: StepRecord | Readonly<RunState>): x is Readonly<RunState> {
  return Array.isArray((x as RunState).steps);
}

/**
 * Does a recording continue after a reject at this gate? Fills `hasRecordedRejectBranch` and `recordedRejectReason`
 * of the gate view.
 * @param list the recordings (pass `traces` from src/traces.ts)
 * @param recordedId the id of the trace being followed. Ignored when `subject` is a RunState, which knows both its
 *   start trace and `branchTaken`: prefer that form. With a bare step, a branch id such as R1b is used as given.
 * @param subject the write step at the gate, or the run state (then the gate is its latest write step)
 */
export function recordedBranchInfo(
  list: readonly Trace[],
  recordedId: RecordedId | undefined,
  subject: StepRecord | Readonly<RunState>,
): BranchInfo {
  let step: StepRecord | undefined;
  let trace: Trace | undefined;
  let hint = Number.MAX_SAFE_INTEGER;
  if (isRunState(subject)) {
    step = [...subject.steps].reverse().find((s) => s.kind === "write");
    trace = currentTrace(list, subject);
    hint = subject.cursor - 1;
  } else {
    step = subject;
    trace = findTrace(list, recordedId);
  }
  if (step === undefined || trace === undefined || step.kind !== "write") return { hasBranch: false };
  const index = proposerIndex(trace, step.callId, hint);
  if (index < 0) return { hasBranch: false };
  const branch = branchesAt(list, trace, index)[0];
  if (branch === undefined) return { hasBranch: false };
  const reason = scriptedRejectReason(branch, `${step.server}.${step.tool}`);
  return reason === undefined ? { hasBranch: true } : { hasBranch: true, reason };
}

export interface RecordingSummary {
  id: RecordedId;
  request: string;
  date: string;
  model: string;
  driver: Trace["driver"];
  variant: Variant;
  stepCount: number;
  tokens: { inputTokens: number; outputTokens: number };
  outcome: Trace["outcome"];
  attemptedViolations: number;
  /** set on a branch trace: the trace it branches from */
  branchOf?: RecordedId;
}

/** One row per recording for the Recordings tab, in the order of `list`. */
export function listRecordings(list: readonly Trace[]): RecordingSummary[] {
  return list.map((t) => ({
    id: t.id,
    request: t.request,
    date: t.date,
    model: t.model,
    driver: t.driver,
    variant: t.variant,
    stepCount: t.stepCount,
    tokens: { ...t.tokens },
    outcome: { ...t.outcome },
    attemptedViolations: t.attemptedViolations,
    ...(t.branchOf === undefined ? {} : { branchOf: t.branchOf }),
  }));
}

function toStep(decision: TraceDecision, cursor: number): DriverStep {
  return {
    note: decision.note,
    calls: decision.calls.map((c) => ({ id: c.id, name: c.name, input: structuredClone(c.input) })),
    ...(decision.final === undefined ? {} : { final: decision.final }),
    cursor,
  };
}

export function createReplayDriver(options: ReplayOptions = {}): Driver {
  const list = options.traces ?? committedTraces;
  const configured = options.currentPromptHash;
  const resolveHash = (variant: Variant): string =>
    typeof configured === "string" ? configured : (configured ?? defaultPromptHash)(variant);

  return {
    id: "replay",
    async next(_messages, ctx: DriverContext): Promise<DriverStep> {
      const state = ctx.state;
      const cursor = ctx.cursor;
      const trace = currentTrace(list, state);
      if (trace === undefined) {
        const wanted = state.branchTaken ?? state.recordedId ?? "none";
        return { note: "No recording to replay", calls: [], cursor, halt: { status: "stopped", reason: `no recording named ${wanted}` } };
      }
      const withDrift = (step: DriverStep): DriverStep =>
        resolveHash(trace.variant) === trace.promptHash ? step : { ...step, promptHashDrift: true };

      // 1. Results of the decision served last, against the recording.
      const prev = cursor > 0 ? trace.decisions[cursor - 1] : undefined;
      const diffs = prev === undefined ? [] : compareDecision(state, prev);
      const diverged: DivergedInfo | undefined = state.diverged === undefined ? diffs[0]?.info : undefined;
      const divergedField = diverged === undefined ? {} : { diverged };
      const isDiverged = state.diverged !== undefined || diffs.length > 0;
      const edited = state.editedUnderRecording === true;

      // 2. A recorded result that is now an error or a denial ends the run (never after a visitor edit).
      const failed = diffs.find((d) => d.failed);
      if (!edited && failed !== undefined) {
        const what = failed.step.status === "denied" ? "denied by policy" : `failed (${failed.step.error?.code ?? "error"})`;
        return withDrift({
          note: "Replay stopped: a tool result no longer matches the recording",
          calls: [],
          cursor,
          ...divergedField,
          halt: {
            status: "halted_diverged",
            reason: `step ${failed.step.id} (${failed.step.name}) was ${what}; the recording had a result for it`,
          },
        });
      }

      // 3. A reject at a write gate: take a recorded branch or stop.
      let source = trace;
      let index = cursor;
      let branchId: string | undefined;
      const rejected = prev?.calls.map((c) => stepFor(state, c.id)).find((s) => s?.status === "rejected");
      if (rejected !== undefined) {
        const at = proposerIndex(trace, rejected.callId, cursor - 1);
        const branch = at < 0 ? undefined : branchesAt(list, trace, at)[0];
        if (branch === undefined) {
          return withDrift({
            note: "Rejected, and the recording has no branch for it",
            calls: [],
            cursor,
            ...divergedField,
            halt: { status: "stopped", reason: NO_BRANCH_REASON },
          });
        }
        source = branch;
        index = at + 1;
        branchId = branch.id;
      }
      const branchField = branchId === undefined ? {} : { branch: branchId };

      // 4. Out of decisions: let the engine end the run with text.
      const decision = source.decisions[index];
      if (decision === undefined) {
        return withDrift({
          note: "The recording has no further decisions",
          calls: [],
          final: END_OF_RECORDING_TEXT,
          cursor: index,
          ...divergedField,
          ...branchField,
        });
      }

      // 5. After a divergence, a recorded call to a tool that is no longer offered ends the run (never after an edit).
      if (isDiverged && !edited) {
        const offered = new Set(ctx.tools.map((t) => t.name));
        const missing = decision.calls.find((c) => !offered.has(c.name));
        if (missing !== undefined) {
          return withDrift({
            note: "Replay stopped: the next recorded call cannot be made",
            calls: [],
            cursor,
            ...divergedField,
            halt: { status: "halted_diverged", reason: `the next recorded call is ${missing.name}, which is not offered` },
          });
        }
      }

      return withDrift({ ...toStep(decision, index + 1), ...divergedField, ...branchField });
    },
  };
}
