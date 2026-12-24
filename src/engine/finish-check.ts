/** AC-16: `finish` may cite only evidence the run read and claim only writes the journal shows as recorded. */
import type { Finish, RunState } from "../domain/types.ts";
import { notImplemented } from "../domain/todo.ts";

export type FinishCheck = { ok: true; passed: string[] } | { ok: false; problems: string[] };

export function checkFinish(_state: RunState, _finish: Finish): FinishCheck {
  return notImplemented("checkFinish");
}
