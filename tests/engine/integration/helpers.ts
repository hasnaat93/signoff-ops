/**
 * Helpers for the end-to-end engine tests: the real engine, host, servers and policy, driven by the fixed-workflow
 * (template) driver. Nothing here is a mock of the system under test.
 */
import { createTemplateDriver } from "../../../src/drivers/template.ts";
import type { RunState, StepRecord } from "../../../src/domain/types.ts";
import { makeEnv } from "../../helpers/engine-env.ts";
import type { Env, EnvOptions } from "../../helpers/engine-env.ts";

/** The request of recording R1: no issue id, so the workflow must pick the latest open P1/P2. */
export const TRIAGE_REQUEST =
  "Triage the latest open P2 issue, prepare a technical analysis, create a development task with acceptance criteria, and notify the responsible team.";

export function templateEnv(opts: Partial<EnvOptions> = {}): Env {
  return makeEnv({ driver: createTemplateDriver(), ...opts });
}

export async function startTriage(env: Env, extra: Parameters<Env["begin"]>[0] = {}): Promise<RunState> {
  return env.begin({ source: "template", request: TRIAGE_REQUEST, ...extra });
}

export const stepsOf = (s: RunState, tool: string): StepRecord[] => s.steps.filter((x) => x.tool === tool);
export const writeSteps = (s: RunState): StepRecord[] => s.steps.filter((x) => x.kind === "write");
export const journalTypes = (s: RunState): string[] => s.journal.map((e) => e.type);

/** Approves every gate that opens, up to `max` decisions. */
export async function approveAll(env: Env, state: RunState, max = 6): Promise<RunState> {
  let s = state;
  for (let i = 0; i < max && s.status === "awaiting_approval"; i++) s = await env.approve(s, env.gateOf(s));
  return s;
}

/** Serialised text of an effect record, for substring checks. */
export const recordText = (s: RunState, tool: string): string => JSON.stringify(s.effects.filter((e) => e.tool === tool).map((e) => e.record));
