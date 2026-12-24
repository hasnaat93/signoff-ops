/** RunState -> RunView (plan 5). Pure. `nowMs` drives approval countdowns. All text is redacted. */
import type { RunView } from "../domain/view.ts";
import type { RunState } from "../domain/types.ts";
import type { Catalog } from "../host/types.ts";
import type { Policy } from "../host/policy-config.ts";
import { notImplemented } from "../domain/todo.ts";

export function buildView(_state: RunState, _ctx: { nowMs: number; policy: Policy; catalog?: Catalog }): RunView {
  return notImplemented("buildView");
}
