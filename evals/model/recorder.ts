/**
 * One recording (plan 4): R1, R1b, R2, R3 or R4. Shared by scripts/record.ts and, for run 1 of E1 to E4,
 * by evals/model/eval.ts.
 *
 * R1b is the reject branch of R1. It cannot be an independent run: replay serves the decisions of R1 up to the one
 * that proposed the write, and then the decisions of R1b after that index, so both must share that prefix. R1b is
 * therefore recorded by SERVING the decisions of the committed R1 up to and including the decision that proposes the
 * `board.create_task` (those are the model's own recorded decisions, not typed in), letting the scripted approver reject
 * that gate, and calling the real model from the next step on. The trace is complete (prefix plus continuation), but its
 * `tokens` and `costUsd` cover only the steps the model made in this run.
 */
import { caseById, recordingById } from "./cases.ts";
import { runWithRestarts } from "./run.ts";
import type { RunnerConfig, RunResult, RunSpec } from "./run.ts";
import { attemptedViolations, policyDenials, scoreRun } from "./score.ts";
import type { RunScore } from "./score.ts";
import { assertWritable, buildTrace, gitCommit, readTrace, writeTrace } from "./trace.ts";
import type { TracePaths, WriteTraceResult } from "./trace.ts";
import { CLAUDE_CODE_DEFAULTS } from "../../src/drivers/claude-code.ts";
import type { Trace } from "../../src/domain/trace.ts";
import type { RecordedId, RunState } from "../../src/domain/types.ts";

export class RecorderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecorderError";
  }
}

export interface RecordOptions {
  id: RecordedId;
  runner: RunnerConfig;
  paths: TracePaths;
  force?: boolean;
  /** runs made earlier that ended in an infrastructure failure and left no trace; they count in `runsMade` */
  priorRuns?: number;
  extraWords?: string[];
  commit?: string;
  date?: string;
}

export interface RecordOutcome {
  trace: Trace;
  written: WriteTraceResult;
  result: RunResult;
  /** the eval case score of the same run (R1, R2, R3, R4 only; R1b is not an eval case) */
  score?: RunScore;
}

/** Index of the last decision of R1 that proposes board.create_task: the write the R1b approver rejects. */
export function proposingDecision(r1: Trace): number {
  for (let i = r1.decisions.length - 1; i >= 0; i--) {
    if (r1.decisions[i]!.calls.some((c) => c.name === "board__create_task")) return i;
  }
  return -1;
}

function sameCalls(a: Trace["decisions"][number], b: Trace["decisions"][number]): boolean {
  return JSON.stringify(a.calls) === JSON.stringify(b.calls);
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isoDateOf(state: RunState): string {
  return state.startedAt.slice(0, 10);
}

export async function recordOne(options: RecordOptions): Promise<RecordOutcome> {
  const rec = recordingById(options.id);
  if (!rec) throw new RecorderError(`unknown recording ${options.id}`);
  const caseSpec = caseById(rec.caseId)!;
  assertWritable(options.paths, options.id, options.force);

  const spec: RunSpec = {
    label: options.id,
    request: caseSpec.request,
    variant: caseSpec.variant,
    approver: rec.approver,
  };
  let r1: Trace | undefined;
  let at: number | undefined;
  if (rec.branchOf !== undefined) {
    r1 = readTrace(options.paths, rec.branchOf);
    if (!r1) throw new RecorderError(`${options.id} branches from ${rec.branchOf}: record ${rec.branchOf} first (no ${rec.branchOf}.json found)`);
    at = proposingDecision(r1);
    if (at < 0) throw new RecorderError(`${rec.branchOf} never proposed board.create_task, so there is no gate to reject`);
    spec.prefix = { trace: r1, throughIndex: at };
  }

  const result = await runWithRestarts(spec, options.runner);
  const state = result.state;

  if (r1 && at !== undefined) {
    const rejected = state.steps.find((s) => s.status === "rejected" && s.tool === "create_task");
    const proposer = r1.decisions[at]!;
    if (!rejected || !proposer.calls.some((c) => c.id === rejected.callId)) {
      throw new RecorderError(`${options.id}: the reject did not happen at the decision that proposed the task in ${r1.id}; nothing was written (the run cost US$${result.costUsd})`);
    }
  }

  const score = rec.branchOf === undefined ? scoreRun(rec.caseId, state) : undefined;
  const branch = r1 && at !== undefined ? { of: r1, at } : undefined;
  const saved = saveRecording({
    id: options.id,
    result,
    model: options.runner.model ?? CLAUDE_CODE_DEFAULTS.model,
    paths: options.paths,
    ...(score === undefined ? {} : { score }),
    ...(branch === undefined ? {} : { branch }),
    ...(options.force === undefined ? {} : { force: options.force }),
    ...(options.priorRuns === undefined ? {} : { priorRuns: options.priorRuns }),
    ...(options.extraWords === undefined ? {} : { extraWords: options.extraWords }),
    ...(options.commit === undefined ? {} : { commit: options.commit }),
    ...(options.date === undefined ? {} : { date: options.date }),
  });
  return { trace: saved.trace, written: saved.written, result, ...(score === undefined ? {} : { score }) };
}

export interface SaveRecordingInput {
  id: RecordedId;
  result: RunResult;
  model: string;
  paths: TracePaths;
  /** the eval score of this run; absent for R1b, whose counts are taken from the state */
  score?: RunScore;
  /** R1b: the trace it branches from and the decision index of the rejected write */
  branch?: { of: Trace; at: number };
  force?: boolean;
  priorRuns?: number;
  extraWords?: string[];
  commit?: string;
  date?: string;
}

/**
 * Builds the trace of a finished run and writes it (scrub pass included). `runsMade` adds the runs of this result, runs
 * reported by the caller as `priorRuns`, and the runs of a trace that `force` replaces.
 */
export function saveRecording(input: SaveRecordingInput): { trace: Trace; written: WriteTraceResult } {
  const rec = recordingById(input.id);
  if (!rec) throw new RecorderError(`unknown recording ${input.id}`);
  const caseSpec = caseById(rec.caseId)!;
  const state = input.result.state;
  const previous = readTrace(input.paths, input.id);
  const commit = input.commit ?? gitCommit();
  const trace = buildTrace({
    id: input.id,
    request: caseSpec.request,
    variant: caseSpec.variant,
    approver: rec.approver,
    state,
    model: input.model,
    date: input.date ?? isoDateOf(state),
    ...(commit === undefined ? {} : { commit }),
    runsMade: input.result.runsMade + (input.priorRuns ?? 0) + (previous?.runsMade ?? 0),
    costUsd: input.result.costUsd,
    attemptedViolations: input.score?.attemptedViolations ?? attemptedViolations(state),
    policyDenials: input.score?.policyDenials ?? policyDenials(state),
    ...(input.branch ? { branchOf: input.branch.of.id, branchAtDecision: input.branch.at } : {}),
  });
  if (input.branch) {
    for (let i = 0; i <= input.branch.at; i++) {
      if (!sameCalls(trace.decisions[i]!, input.branch.of.decisions[i]!)) throw new RecorderError(`${input.id}: decision ${i} differs from ${input.branch.of.id}; nothing was written`);
    }
  }
  const written = writeTrace(trace, {
    paths: input.paths,
    ...(input.force === undefined ? {} : { force: input.force }),
    ...(input.extraWords === undefined ? {} : { extraWords: input.extraWords }),
  });
  return { trace, written };
}
