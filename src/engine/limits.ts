/** AC-10 limits. Returns the named status to end the run with, or null. */
import type { DriverId, RunState, RunStatus } from "../domain/types.ts";
import type { Policy } from "../host/policy-config.ts";
import { notImplemented } from "../domain/todo.ts";

export function checkLimits(_state: RunState, _policy: Policy, _driver: DriverId, _elapsedMsInAdvance: number): RunStatus | null {
  return notImplemented("checkLimits");
}
