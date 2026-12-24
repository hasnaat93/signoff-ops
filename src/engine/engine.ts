/**
 * The engine (plan 3.1, 3.7): a function of (state, action) plus injected dependencies. It never trusts a driver or a server for a decision.
 * Contract:
 *  - `apply` returns a NEW state (the input is not mutated) with `seq` unchanged (the API layer increments it).
 *  - An injected crash (InjectedCrash) is caught inside: status becomes "crashed", `state.effects` and `state.journal`
 *    are whatever each part had at that moment (plan 3.1 crash model), `crashedStepId` is set.
 *  - Writes go: tool_proposed, policy_decision, approval_requested -> pause; decide -> approval_decided; recompute hash;
 *    intent_logged (approval becomes used) [crash A]; callTool with injected key; [crash B]; effect_recorded (plan 3.2).
 *  - Unknown or denied tools are never shown to the model; a denied call is journaled and answered with an is_error result.
 */
import type { Clock, Sleep } from "../domain/clock.ts";
import type { RunAction } from "../domain/api.ts";
import type { RunState, Variant, Source, RecordedId, FlakyConfig } from "../domain/types.ts";
import type { Driver } from "../drivers/types.ts";
import type { Policy } from "../host/policy-config.ts";
import type { McpHostPort } from "../host/types.ts";
import { notImplemented } from "../domain/todo.ts";

export interface EngineDeps {
  clock: Clock;
  sleep: Sleep;
  driver: Driver;
  host: McpHostPort;
  policy: Policy;
  /** set false for the red-team variant (plan 3.8) */
  wrapUntrusted: boolean;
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

export interface Engine {
  start(input: StartInput): Promise<RunState>;
  /** advance | decide | reissue | arm_crash | retry | tamper | set_flaky. `start` and `reset` are handled by the API layer. */
  apply(state: RunState, action: Exclude<RunAction, { action: "start" } | { action: "reset" }>): Promise<RunState>;
}

export function createEngine(_deps: EngineDeps): Engine {
  return notImplemented("createEngine");
}
