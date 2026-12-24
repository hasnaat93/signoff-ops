/**
 * POST /api/run (plan 3.1, 3.4a, 3.7, 7, AC-15, AC-24). One stateless request per action:
 *
 *   guard (415, 403, 413, 429, 400) -> parse the action -> seal secret (503 on Vercel without SEAL_SECRET)
 *   -> open the seal (400 bad_seal | old_version) -> fresh host and engine -> apply -> seq + 1 -> size caps -> seal -> view.
 *
 * - Sources: `recorded` (replay driver), `template` (fixed workflow) and `stub` (obedient policy test). The `anthropic`
 *   and `claude-code` drivers are not available here: they run only in local scripts.
 * - `start` only creates the run (status `running`); the Desk then sends `advance`.
 * - Nothing is kept between requests: a request host is built from `state.effects` and `state.flaky` and closed in a
 *   `finally` block, so a throw never leaks a host.
 * - Errors never echo the submitted blob, never carry a stack, and every message goes through the redactor.
 * - The 8 s advance budget is the engine's own `limit_time` (resumable): the Desk calls `advance` again.
 *
 * `createRunHandler` takes injectable pieces (clock, env, traces) for tests; `handleRun` is the default handler the route
 * exports. The only module state lives in `instance.ts` and `seal.ts`.
 */
import { randomBytes } from "node:crypto";
import { MAX_BODY_BYTES, MAX_JOURNAL_ENTRIES, MAX_STATE_BYTES, RunRequestSchema } from "../domain/api.ts";
import type { RunAction } from "../domain/api.ts";
import { realSleep, systemClock } from "../domain/clock.ts";
import type { Clock, Sleep } from "../domain/clock.ts";
import { redactString } from "../domain/redact.ts";
import { getSealSecret, openSeal, sealState } from "../domain/seal.ts";
import type { OpenSealResult } from "../domain/seal.ts";
import type { Trace } from "../domain/trace.ts";
import { TERMINAL_STATUSES } from "../domain/types.ts";
import type { RunState, Source, Variant } from "../domain/types.ts";
import type { RunResponse } from "../domain/view.ts";
import type { Driver } from "../drivers/types.ts";
import { createReplayDriver, recordedBranchInfo, selectStartTrace } from "../drivers/replay.ts";
import { buildSystemPrompt, wrapsUntrusted } from "../drivers/prompts.ts";
import { createStubObedientDriver } from "../drivers/stub-obedient.ts";
import { createTemplateDriver } from "../drivers/template.ts";
import { createEngine, EngineActionError } from "../engine/engine.ts";
import type { EngineAction, EngineDeps, StartInput } from "../engine/engine.ts";
import { limitReason } from "../engine/limits.ts";
import { stateSize } from "../engine/state.ts";
import { buildView } from "../engine/view.ts";
import { listWorkflows, readWorkflow } from "../engine/workflows.ts";
import type { McpHostPort } from "../host/types.ts";
import { traces as committedTraces } from "../traces.ts";
import { assertStringCaps } from "./guard.ts";
import { errorResponse, guardAndRead, jsonResponse } from "./http.ts";
import { createRequestHost, getCatalogCached, getPolicy } from "./instance.ts";

type StartAction = Extract<RunAction, { action: "start" }>;

/** Every string a visitor sends is at most this long before any regular expression sees it (same number as policy.freeText.maxLength). */
export const MAX_ACTION_STRING = 2000;

/**
 * The seal is base64url, so a sealed state is 4/3 the size of its JSON, and it has to fit the request body cap together
 * with the action (an edit carries up to a few KB of arguments). A state above this many JSON bytes could be sealed but
 * never sent back, so the API ends such a run as `limit_state` and compacts it. The plan's 256 KB state cap
 * (MAX_STATE_BYTES) is the upper bound; this is the effective one.
 */
const ENVELOPE_ALLOWANCE_BYTES = 16 * 1024;
const SEAL_SUFFIX_CHARS = 44;
export const SEALABLE_STATE_BYTES = Math.min(MAX_STATE_BYTES, Math.floor(((MAX_BODY_BYTES - ENVELOPE_ALLOWANCE_BYTES - SEAL_SUFFIX_CHARS) * 3) / 4));

const NEW_RUN_HINT = "Start a new run.";
const API_SOURCES: readonly Source[] = ["recorded", "template", "stub"];
const LOCAL_ONLY_MESSAGE = "The anthropic and claude-code drivers run only in local scripts, not through this API. Use the recorded, template or stub source.";

export interface RunHandlerOptions {
  /** time source for approvals, expiry and the advance budget (default: the system clock) */
  clock?: Clock;
  sleep?: Sleep;
  /** environment for the seal secret rule (default: process.env, read on every request) */
  env?: () => Record<string, string | undefined>;
  /** where `.data/seal-secret` lives when no secret is configured (default: the working directory) */
  sealDataDir?: string;
  /** recordings for the replay source (default: the committed ones in src/traces.ts) */
  traces?: readonly Trace[];
  /** run id generator (default: random) */
  newRunId?: () => string;
}

function engineErrorResponse(err: EngineActionError): Response {
  // Engine codes (unknown_step, not_awaiting, denied, ...) are the public error codes of an action that cannot apply.
  return jsonResponse(400, { error: { code: err.code, message: redactString(err.message) } });
}

function sealFailure(reason: Extract<OpenSealResult, { ok: false }>["reason"]): Response {
  if (reason === "old_version") return errorResponse("old_version", `This run was made by an older version of the demo. ${NEW_RUN_HINT}`);
  if (reason === "too_large") return errorResponse("bad_seal", `The saved run is larger than the size cap. ${NEW_RUN_HINT}`);
  return errorResponse("bad_seal", `The saved run could not be verified. It was changed, cut off or made elsewhere. ${NEW_RUN_HINT}`);
}

/** A host for the one call that must never reach a service: `start` builds a state and nothing else. */
const NO_HOST: McpHostPort = {
  catalog: () => Promise.reject(new Error("start does not use the host")),
  callTool: () => Promise.reject(new Error("start does not use the host")),
  snapshot: () => ({ effects: [] }),
  close: () => Promise.resolve(),
};

function driverFor(source: Source, workflow: string | undefined, traces: readonly Trace[]): Driver {
  switch (source) {
    case "recorded":
      return createReplayDriver({ traces });
    case "template":
      return createTemplateDriver(workflow === undefined ? undefined : { workflow });
    case "stub":
      return createStubObedientDriver();
    default:
      throw new Error(`source ${source} is not served by the API`);
  }
}

function depsFor(driver: Driver, variant: Variant, host: McpHostPort, clock: Clock, sleep: Sleep): EngineDeps {
  return {
    clock,
    sleep,
    driver,
    host,
    policy: getPolicy(),
    wrapUntrusted: wrapsUntrusted(variant),
    systemPrompt: buildSystemPrompt,
    workflows: { list: listWorkflows, read: readWorkflow },
  };
}

// ---- size caps --------------------------------------------------------------------------------

/**
 * Shrinks a state to fit the seal, in stages, until it does: the model transcript first (the view and the next action
 * need the steps, approvals, journal and effects, not the messages), then long result texts, then the oldest journal
 * entries. What was dropped is said in `statusReason`. After the last stage the journal no longer starts at its first
 * entry, so a downloaded copy of it fails Verify: that is the truth about a shortened journal.
 * @throws when even the smallest form is over the cap (a bug, never a visitor's doing)
 */
export function compactState(state: RunState, maxBytes: number = SEALABLE_STATE_BYTES): RunState {
  const s: RunState = structuredClone(state);
  const notes: string[] = [];
  const fits = (): boolean => stateSize(s) <= maxBytes;
  if (!fits()) {
    s.messages = [];
    notes.push("the model transcript was dropped");
  }
  if (!fits()) {
    for (const step of s.steps) if (step.resultText !== undefined && step.resultText.length > 300) step.resultText = `${step.resultText.slice(0, 300)}... [truncated]`;
    notes.push("long results were cut");
  }
  for (const keep of [100, 40, 12]) {
    if (fits()) break;
    if (s.journal.length > keep) {
      s.journal = s.journal.slice(s.journal.length - keep);
      notes.push(`only the last ${keep} journal entries were kept`);
    }
  }
  if (!fits()) throw new Error("state cannot be compacted under the cap");
  if (notes.length > 0) {
    const text = `The run state was compacted to fit the size cap: ${notes.join("; ")}.`;
    s.statusReason = s.statusReason === undefined ? text : `${s.statusReason} ${text}`;
  }
  return s;
}

/** The state and journal caps after an action. A state that cannot be sent back ends as `limit_state`; a full journal as `limit_journal`. */
export function enforceCaps(state: RunState): RunState {
  let s = state;
  const policy = getPolicy();
  if (s.status === "running" || s.status === "limit_time") {
    if (s.journal.length >= MAX_JOURNAL_ENTRIES) s = { ...s, status: "limit_journal", statusReason: limitReason("limit_journal", policy) };
  }
  if (stateSize(s) > SEALABLE_STATE_BYTES) {
    const ended = TERMINAL_STATUSES.includes(s.status) ? s : { ...s, status: "limit_state" as const, statusReason: limitReason("limit_state", policy) };
    s = compactState(ended);
  }
  return s;
}

// ---- the handler ------------------------------------------------------------------------------

export function createRunHandler(opts: RunHandlerOptions = {}): (req: Request) => Promise<Response> {
  const clock = opts.clock ?? systemClock;
  const sleep = opts.sleep ?? realSleep;
  const readEnv = opts.env ?? ((): Record<string, string | undefined> => process.env);
  const traces = opts.traces ?? committedTraces;
  const newRunId = opts.newRunId ?? ((): string => `r-${randomBytes(4).toString("hex")}`);

  async function respond(state: RunState, secret: string): Promise<Response> {
    const next = enforceCaps(state);
    const catalog = await getCatalogCached();
    const branch = next.source === "recorded" ? recordedBranchInfo(traces, next.recordedId, next) : undefined;
    const view = buildView(next, {
      nowMs: clock.now(),
      policy: getPolicy(),
      catalog,
      ...(branch === undefined ? {} : { hasRecordedRejectBranch: branch.hasBranch, ...(branch.reason === undefined ? {} : { recordedRejectReason: branch.reason }) }),
    });
    const body: RunResponse = { sealed: sealState(next, secret), view };
    return jsonResponse(200, body);
  }

  /** The new run for a `start` (or the restart of a `reset`). Returns a response only when the request is refused. */
  async function startRun(action: StartAction, flakyFallback?: RunState["flaky"]): Promise<{ res: Response } | { state: RunState }> {
    if (!API_SOURCES.includes(action.source)) return { res: errorResponse("bad_request", LOCAL_ONLY_MESSAGE) };
    const input: StartInput = { runId: newRunId(), source: action.source, request: action.request };
    if (action.source === "recorded") {
      const id = action.recordedId;
      if (id === undefined) return { res: errorResponse("bad_request", "A recorded run needs a recordedId (R1, R2, R3 or R4).") };
      if (id === "R1b") return { res: errorResponse("bad_request", "Recorded R1b cannot be started. It is reached by rejecting the write in R1.") };
      const trace = selectStartTrace(traces, id);
      if (trace === undefined || trace.id !== id) return { res: errorResponse("bad_request", `Recording ${id} is not available in this build.`) };
      input.recordedId = id;
      input.request = trace.request;
      input.variant = id === "R3" ? "red-team" : "standard";
    } else if (action.source === "template" && action.workflow !== undefined) {
      if (readWorkflow(action.workflow) === null) return { res: errorResponse("bad_request", "There is no workflow with that name.") };
      input.workflow = action.workflow;
    }
    const flaky = action.options?.flaky ?? flakyFallback;
    if (flaky !== undefined) input.flaky = { tool: flaky.tool, failFirst: flaky.failFirst };
    const engine = createEngine(depsFor(driverFor(input.source, input.workflow, traces), input.variant ?? "standard", NO_HOST, clock, sleep));
    return { state: await engine.start(input) };
  }

  async function applyAction(state: RunState, action: EngineAction): Promise<RunState> {
    const driver = driverFor(state.source, state.workflow, traces);
    const { host } = await createRequestHost({ effects: state.effects, ...(state.flaky === undefined ? {} : { flaky: { ...state.flaky } }) });
    try {
      return await createEngine(depsFor(driver, state.variant, host, clock, sleep)).apply(state, action);
    } finally {
      await host.close().catch(() => undefined);
    }
  }

  return async function handleRun(req: Request): Promise<Response> {
    try {
      const read = await guardAndRead(req);
      if ("res" in read) return read.res;
      if (req.method !== "POST") return errorResponse("bad_request", "Use POST.");

      // No visitor string longer than the free-text cap goes any further, not even into the schema parser (zod tests record
      // keys with a pattern): the policy and redaction patterns downstream run on what is left.
      const rawAction = typeof read.json === "object" && read.json !== null ? (read.json as { action?: unknown }).action : undefined;
      if (!assertStringCaps(rawAction, MAX_ACTION_STRING).ok) return errorResponse("bad_request", `A text in the request is longer than ${MAX_ACTION_STRING} characters.`);
      const parsed = RunRequestSchema.safeParse(read.json);
      if (!parsed.success) {
        const where = redactString(parsed.error.issues[0]?.path.map(String).join(".") ?? "");
        return errorResponse("bad_request", `The request is not a valid run request${where === "" ? "" : ` (check ${where.slice(0, 60)})`}.`);
      }
      const { action, sealed } = parsed.data;

      const secret = getSealSecret(readEnv(), opts.sealDataDir === undefined ? undefined : { dataDir: opts.sealDataDir });
      if (!secret.ok) return errorResponse("not_configured", secret.message);

      if (action.action === "start") {
        const started = await startRun(action);
        if ("res" in started) return started.res;
        return await respond({ ...started.state, seq: 1 }, secret.secret);
      }

      if (sealed === undefined) return errorResponse("bad_request", "This action needs the saved run. Start a run first.");
      const opened = openSeal(sealed, secret.secret);
      if (!opened.ok) return sealFailure(opened.reason);
      const state = opened.state;
      if (!API_SOURCES.includes(state.source)) return errorResponse("bad_request", LOCAL_ONLY_MESSAGE);

      if (action.action === "reset") {
        const restart: StartAction = {
          action: "start",
          source: state.source,
          request: state.request,
          ...(state.recordedId === undefined ? {} : { recordedId: state.recordedId }),
          ...(state.workflow === undefined ? {} : { workflow: state.workflow }),
        };
        const started = await startRun(restart, state.flaky);
        if ("res" in started) return started.res;
        return await respond({ ...started.state, seq: 1 }, secret.secret);
      }

      const next = await applyAction(state, action);
      return await respond({ ...next, seq: state.seq + 1 }, secret.secret);
    } catch (err) {
      if (err instanceof EngineActionError) return engineErrorResponse(err);
      // Server side only: the name and message, never the request or a stack.
      console.error("POST /api/run failed:", err instanceof Error ? `${err.name}: ${redactString(err.message).slice(0, 300)}` : "unknown error");
      return errorResponse("internal", "The run could not be processed. Start a new run if it keeps happening.");
    }
  };
}

/** The handler the route exports. */
export const handleRun: (req: Request) => Promise<Response> = createRunHandler();
