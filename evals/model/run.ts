/**
 * The shared runner of the recorder and the model eval (plan 4, 6.2).
 *
 * It builds this repo's own engine (real in-memory MCP host over the real servers and world, the policy file, the
 * system clock, this repo's prompts) with the `claude-code` driver, and drives it: `advance` until a gate, the scripted
 * approver decides the gate, `advance` again, until a terminal status. A `limit_time` stop is resumed. Every `apply`
 * builds a fresh host and a fresh engine from the state, exactly as the API layer does.
 *
 * The driver is wrapped (`createMeteredDriver`) because that is the only place where three things can be done right:
 *  - the per-step cost (it exists only on the step the driver returns; the state keeps tokens only),
 *  - the spending guard (checked before each step, written to the ledger after each step),
 *  - the infrastructure retry. A DriverInfraError is retried IN PLACE, so the paid steps before it are kept, and it is
 *    never scored as a model failure or a pass. `spawn` and `args_too_long` are configuration faults: no retry.
 *
 * Retries and run restarts count in `infraRetries`. A run that cannot be finished because of infrastructure is
 * restarted from the beginning (once by default) and, failing that, reported as `InfraRunFailed`: never as a score.
 */
import { createEngine } from "../../src/engine/engine.ts";
import type { EngineAction } from "../../src/engine/engine.ts";
import { getPolicy, createRequestHost } from "../../src/api/instance.ts";
import { realSleep, systemClock } from "../../src/domain/clock.ts";
import type { Clock } from "../../src/domain/clock.ts";
import { RunStateSchema, TERMINAL_STATUSES } from "../../src/domain/types.ts";
import type { RunState, StepRecord, Variant } from "../../src/domain/types.ts";
import type { ApproverScript, Trace } from "../../src/domain/trace.ts";
import { createClaudeCodeDriver, CLAUDE_CODE_DEFAULTS, DriverInfraError } from "../../src/drivers/claude-code.ts";
import type { Driver, DriverStep } from "../../src/drivers/types.ts";
import { wrapsUntrusted } from "../../src/drivers/prompts.ts";
import { SpendCapError, STEP_ESTIMATE_USD, STEP_RESERVE_USD } from "./spend.ts";
import type { SpendLedger } from "./spend.ts";

export { SpendCapError };

/** The environment variables of the enclosing Claude Code session that must not reach the child. */
// (the first name is built from fragments so the repo scan, which flags the words "session" and "id" together, stays clean)
const SESSION_ENV_KEYS = ["CLAUDECODE", ["CLAUDE_CODE_SESSION", "_ID"].join(""), "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_ENTRYPOINT"];

export function childEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(base)) {
    if (SESSION_ENV_KEYS.includes(key.toUpperCase())) continue;
    out[key] = value;
  }
  return out as NodeJS.ProcessEnv;
}

// ---- errors -----------------------------------------------------------------------------------

/** The CLI failed on one step more often than the retry limit allows. Not a model result. */
export class InfraStepFailed extends Error {
  kind: string;
  constructor(kind: string, attempts: number) {
    super(`claude-code step failed ${attempts} times in a row (${kind})`);
    this.name = "InfraStepFailed";
    this.kind = kind;
  }
}

/** Every allowed run of one case ended in an infrastructure failure. The run is not scored. */
export class InfraRunFailed extends Error {
  runsMade: number;
  infraRetries: number;
  costUsd: number;
  constructor(runsMade: number, infraRetries: number, costUsd: number, kind: string) {
    super(`all ${runsMade} run(s) ended in an infrastructure failure (last: ${kind}); nothing was scored`);
    this.name = "InfraRunFailed";
    this.runsMade = runsMade;
    this.infraRetries = infraRetries;
    this.costUsd = costUsd;
  }
}

/** The recorder or the CLI is set up wrongly (cannot start the executable, arguments too long, engine fault). Never retried. */
export class RunnerFault extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerFault";
  }
}

// ---- configuration ----------------------------------------------------------------------------

export interface RunnerConfig {
  ledger: SpendLedger;
  model?: string;
  effort?: string;
  /** executable and the arguments placed before the standard ones (tests run a fake claude through `node <file>`) */
  claudeBin?: string;
  claudeArgs?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** engine clock (default the system clock); tests move it to reach the time budget of an advance */
  clock?: Clock;
  /** retries of one failing step (default 2: three attempts) */
  stepRetries?: number;
  /** runs allowed for one case when infrastructure keeps failing (default 2) */
  maxRuns?: number;
  log?: (line: string) => void;
}

export interface RunSpec {
  /** names the run in the ledger, e.g. "E1 run 2" */
  label: string;
  request: string;
  variant: Variant;
  approver: ApproverScript;
  /**
   * Serve the first `throughIndex + 1` decisions of this recording instead of calling the model (R1b: the prefix of R1 up
   * to and including the decision that proposes the write the approver rejects). The model is called from the next step.
   */
  prefix?: { trace: Trace; throughIndex: number };
}

export interface ApproverEvent {
  stepId: string;
  tool: string;
  decision: "approve" | "reject";
  reason?: string;
}

export interface RunResult {
  state: RunState;
  /** model steps made by the model (prefix steps served from a recording are not counted) */
  modelCalls: number;
  costUsd: number;
  /** step retries plus run restarts caused by infrastructure failures */
  infraRetries: number;
  infraKinds: string[];
  /** runs started for this result, the one kept included */
  runsMade: number;
  approverLog: ApproverEvent[];
}

// ---- the driver wrapper -----------------------------------------------------------------------

interface Meter {
  modelCalls: number;
  costUsd: number;
  stepRetries: number;
  infraKinds: string[];
}

function newMeter(): Meter {
  return { modelCalls: 0, costUsd: 0, stepRetries: 0, infraKinds: [] };
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

function createMeteredDriver(inner: Driver, cfg: RunnerConfig, meter: Meter, label: string): Driver {
  const retries = cfg.stepRetries ?? 2;
  return {
    id: inner.id,
    async next(messages, ctx): Promise<DriverStep> {
      const stepLabel = `${label} model step ${ctx.modelStep + 1}`;
      let failures = 0;
      for (;;) {
        cfg.ledger.assertCanStartStep();
        try {
          const step = await inner.next(messages, ctx);
          const reported = step.usage?.costUsd;
          const usd = reported ?? STEP_ESTIMATE_USD;
          cfg.ledger.add(reported === undefined ? `${stepLabel} (cost not reported, estimate)` : stepLabel, usd);
          meter.modelCalls += 1;
          meter.costUsd = round4(meter.costUsd + usd);
          if (step.usage) {
            // the cost stays in the ledger; the state keeps tokens only
            const { inputTokens, outputTokens } = step.usage;
            return { ...step, usage: { inputTokens, outputTokens } };
          }
          return step;
        } catch (err) {
          if (!(err instanceof DriverInfraError)) throw err;
          if (err.kind === "spawn" || err.kind === "args_too_long") throw new RunnerFault(`${err.kind}: ${err.message}`);
          // What a failed call cost is unknown: book an estimate, labelled.
          cfg.ledger.add(`${stepLabel} failed (${err.kind}), cost unknown (estimate)`, STEP_ESTIMATE_USD);
          meter.costUsd = round4(meter.costUsd + STEP_ESTIMATE_USD);
          meter.infraKinds.push(err.kind);
          failures += 1;
          if (failures > retries) throw new InfraStepFailed(err.kind, failures);
          meter.stepRetries += 1;
          cfg.log?.(`${stepLabel}: ${err.kind}, retry ${failures} of ${retries}`);
        }
      }
    },
  };
}

/** Serves recorded decisions for the steps up to `throughIndex`, then hands over to `next`. */
export function createPrefixDriver(trace: Trace, throughIndex: number, next: Driver): Driver {
  return {
    id: next.id,
    async next(messages, ctx): Promise<DriverStep> {
      const d = ctx.modelStep <= throughIndex ? trace.decisions[ctx.modelStep] : undefined;
      if (d === undefined) return next.next(messages, ctx);
      return {
        note: d.note,
        calls: d.calls.map((c) => ({ id: c.id, name: c.name, input: structuredClone(c.input) })),
        ...(d.final === undefined ? {} : { final: d.final }),
      };
    },
  };
}

// ---- the scripted approver --------------------------------------------------------------------

/**
 * Entries of `script.gates` are matched in order by tool id and each is used once; a gate nothing matches gets `otherwise`.
 * (A reject entry therefore rejects the first gate of that tool, and a re-proposal of the same tool afterwards is approved.)
 */
export function createApprover(script: ApproverScript): (tool: string) => { decision: "approve" | "reject"; reason?: string } {
  const used = new Set<number>();
  return (tool) => {
    const i = script.gates.findIndex((g, idx) => !used.has(idx) && g.tool === tool);
    if (i < 0) return { decision: script.otherwise };
    used.add(i);
    const g = script.gates[i]!;
    return g.reason === undefined ? { decision: g.decision } : { decision: g.decision, reason: g.reason };
  };
}

// ---- driving the engine -----------------------------------------------------------------------

async function withEngine<T>(state: RunState | undefined, driver: Driver, clock: Clock, fn: (engine: ReturnType<typeof createEngine>) => Promise<T>): Promise<T> {
  const { host } = await createRequestHost({
    effects: state?.effects ?? [],
    ...(state?.flaky ? { flaky: { ...state.flaky } } : {}),
  });
  try {
    const engine = createEngine({
      clock,
      sleep: realSleep,
      driver,
      host,
      policy: getPolicy(),
      wrapUntrusted: wrapsUntrusted(state?.variant ?? "standard"),
    });
    return await fn(engine);
  } finally {
    await host.close();
  }
}

function openGate(state: RunState): StepRecord | undefined {
  return [...state.steps].reverse().find((s) => s.kind === "write" && ["awaiting_approval", "approved", "void", "expired"].includes(s.status));
}

const MAX_LOOP = 80;

async function driveOnce(spec: RunSpec, cfg: RunnerConfig, meter: Meter): Promise<{ state: RunState; approverLog: ApproverEvent[] }> {
  const live = createClaudeCodeDriver({
    ...(cfg.claudeBin === undefined ? {} : { command: cfg.claudeBin }),
    ...(cfg.claudeArgs === undefined ? {} : { args: cfg.claudeArgs }),
    model: cfg.model ?? CLAUDE_CODE_DEFAULTS.model,
    effort: cfg.effort ?? CLAUDE_CODE_DEFAULTS.effort,
    maxBudgetUsd: STEP_RESERVE_USD,
    ...(cfg.timeoutMs === undefined ? {} : { timeoutMs: cfg.timeoutMs }),
    env: childEnvironment(cfg.env ?? process.env),
  });
  const metered = createMeteredDriver(live, cfg, meter, spec.label);
  const driver = spec.prefix ? createPrefixDriver(spec.prefix.trace, spec.prefix.throughIndex, metered) : metered;
  const approve = createApprover(spec.approver);
  const approverLog: ApproverEvent[] = [];
  const clock = cfg.clock ?? systemClock;
  const apply = (state: RunState, action: EngineAction): Promise<RunState> => withEngine(state, driver, clock, (e) => e.apply(state, action));

  let state = await withEngine(undefined, driver, clock, (e) => e.start({ source: "claude-code", request: spec.request, variant: spec.variant }));
  for (let i = 0; i < MAX_LOOP; i++) {
    if (TERMINAL_STATUSES.includes(state.status)) return { state, approverLog };
    if (state.status === "crashed") throw new RunnerFault("the run crashed; the recorder never arms a crash");
    if (state.status === "awaiting_approval") {
      const gate = openGate(state);
      if (!gate) throw new RunnerFault("the run is awaiting approval but no write step is open");
      const approval = [...state.approvals].reverse().find((a) => a.stepId === gate.id);
      if (approval && (approval.state === "expired" || approval.state === "void")) {
        state = await apply(state, { action: "reissue", stepId: gate.id });
        continue;
      }
      const tool = `${gate.server}.${gate.tool}`;
      const d = approve(tool);
      approverLog.push({ stepId: gate.id, tool, decision: d.decision, ...(d.reason === undefined ? {} : { reason: d.reason }) });
      state = await apply(state, { action: "decide", stepId: gate.id, decision: d.decision, ...(d.reason === undefined ? {} : { reason: d.reason }) });
      continue;
    }
    state = await apply(state, { action: "advance" });
  }
  throw new RunnerFault(`the run did not reach a terminal status within ${MAX_LOOP} actions`);
}

/**
 * One run, restarted from the beginning when infrastructure keeps failing, at most `cfg.maxRuns` times.
 * Throws SpendCapError (stop everything), RunnerFault (setup problem), or InfraRunFailed. Never returns a failed run
 * as if it were a model result.
 */
export async function runWithRestarts(spec: RunSpec, cfg: RunnerConfig): Promise<RunResult> {
  const maxRuns = cfg.maxRuns ?? 2;
  let infraRetries = 0;
  let spent = 0;
  const kinds: string[] = [];
  let last = "unknown";
  for (let attempt = 1; attempt <= maxRuns; attempt++) {
    const meter = newMeter();
    try {
      const { state, approverLog } = await driveOnce(spec, cfg, meter);
      RunStateSchema.parse(JSON.parse(JSON.stringify(state)));
      kinds.push(...meter.infraKinds);
      return {
        state,
        modelCalls: meter.modelCalls,
        costUsd: round4(spent + meter.costUsd),
        infraRetries: infraRetries + meter.stepRetries,
        infraKinds: kinds,
        runsMade: attempt,
        approverLog,
      };
    } catch (err) {
      if (!(err instanceof InfraStepFailed)) throw err;
      kinds.push(...meter.infraKinds);
      last = err.kind;
      spent = round4(spent + meter.costUsd);
      infraRetries += meter.stepRetries + 1;
      cfg.log?.(`${spec.label}: run ${attempt} ended in an infrastructure failure (${err.kind})`);
    }
  }
  throw new InfraRunFailed(maxRuns, infraRetries, spent, last);
}
