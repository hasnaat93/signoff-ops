/** Policy evaluator (plan 3.3). Default deny. Never reads server annotations. */
import type { PolicyDecision } from "../domain/types.ts";
import type { Policy } from "./policy-config.ts";
import type { PolicyContext } from "./types.ts";
import { notImplemented } from "../domain/todo.ts";

export function evaluatePolicy(_policy: Policy, _tool: string, _args: unknown, _ctx: PolicyContext): PolicyDecision {
  return notImplemented("evaluatePolicy");
}

/** Startup check: the policy channel list equals the world's channels (plan 3.3). Throws on mismatch. */
export function assertChannelsMatch(_policy: Policy, _worldChannels: readonly string[]): void {
  return notImplemented("assertChannelsMatch");
}
