/** State helpers (plan 3.4a). */
import { MAX_STATE_BYTES } from "../domain/api.ts";
import type { RunState } from "../domain/types.ts";
import { STATE_VERSION } from "../domain/types.ts";
import type { StartInput } from "./engine.ts";

/**
 * The initial state of a run.
 * @param input what the visitor or script asked for; `variant` defaults to "standard"
 * @param nowIso start time from the injected clock
 * @param runId the run id the caller generated
 * @returns status `running`, `seq` 0, `cursor` 0, empty plan/messages/steps/approvals/journal/effects, limits at zero,
 *   no diverged, `editedUnderRecording` false. The caller writes `run_started` to the journal and adds the first message.
 */
export function newRunState(input: StartInput, nowIso: string, runId: string): RunState {
  return {
    v: STATE_VERSION,
    runId,
    seq: 0,
    source: input.source,
    ...(input.recordedId === undefined ? {} : { recordedId: input.recordedId }),
    ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
    variant: input.variant ?? "standard",
    request: input.request,
    startedAt: nowIso,
    plan: [],
    messages: [],
    steps: [],
    approvals: [],
    journal: [],
    effects: [],
    cursor: 0,
    status: "running",
    limitsUsed: { modelSteps: 0, toolCalls: 0, reads: 0, writes: 0 },
    ...(input.flaky === undefined ? {} : { flaky: { tool: input.flaky.tool, failFirst: input.flaky.failFirst, seen: 0 } }),
    editedUnderRecording: false,
    finishCorrections: 0,
    usage: { inputTokens: 0, outputTokens: 0 },
  };
}

const encoder = new TextEncoder();

/** Size of the state document as JSON, in UTF-8 bytes (what `limit_state` compares with MAX_STATE_BYTES). */
export function stateSize(state: RunState): number {
  return encoder.encode(JSON.stringify(state)).length;
}

/** true when the state is larger than the cap. */
export function stateTooLarge(state: RunState): boolean {
  return stateSize(state) > MAX_STATE_BYTES;
}
