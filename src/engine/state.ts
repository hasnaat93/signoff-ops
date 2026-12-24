/** State helpers (plan 3.4a). */
import type { RunState } from "../domain/types.ts";
import type { StartInput } from "./engine.ts";
import { notImplemented } from "../domain/todo.ts";

export function newRunState(_input: StartInput, _nowIso: string, _runId: string): RunState {
  return notImplemented("newRunState");
}
/** Size of the sealed document in bytes (limit_state at 256 KB). */
export function stateSize(_state: RunState): number {
  return notImplemented("stateSize");
}
