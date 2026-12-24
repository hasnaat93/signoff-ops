/** AC-10 limits. Returns the named status to end the run with, or null. */
import { MAX_JOURNAL_ENTRIES } from "../domain/api.ts";
import type { DriverId, RunState, RunStatus } from "../domain/types.ts";
import type { Policy } from "../host/policy-config.ts";
import { stateTooLarge } from "./state.ts";

/** DriverId -> key of `policy.limits.advanceBudgetMs`. */
export const BUDGET_KEY: Record<DriverId, string> = {
  template: "template",
  replay: "replay",
  "stub-obedient": "stub",
  anthropic: "anthropic",
  "claude-code": "claude-code",
};

/** The time budget of one advance for a driver, in ms. A driver without a key gets the smallest configured budget. */
export function advanceBudgetMs(policy: Policy, driver: DriverId): number {
  const budgets = policy.limits.advanceBudgetMs;
  const own = budgets[BUDGET_KEY[driver]];
  if (own !== undefined) return own;
  const all = Object.values(budgets);
  return all.length > 0 ? Math.min(...all) : Number.POSITIVE_INFINITY;
}

/**
 * Checks every limit. Call it before each model step and before each tool call.
 * A used count AT the maximum means the budget is spent, so the next step or call is refused.
 *
 * Order (terminal limits first, so a resumable time stop never hides a terminal one):
 *  limit_steps   modelSteps >= policy.limits.maxModelSteps (12)
 *  limit_tools   toolCalls >= maxToolCalls (25) or reads >= maxReads
 *  limit_writes  writes >= maxWrites (4)
 *  limit_journal journal length >= MAX_JOURNAL_ENTRIES (200)
 *  limit_state   state JSON bytes > MAX_STATE_BYTES (256 KB)
 *  limit_time    elapsedMsInAdvance > the driver's advanceBudgetMs. The only resumable one: `advance` again continues.
 *
 * @param opts.beforeModelStep set by the loop before asking the driver for a step: skips the tool and write counts (see above).
 * @returns the status the run ends with, or null when all limits hold. Pure: no clock is read.
 */
export function checkLimits(
  state: RunState,
  policy: Policy,
  driver: DriverId,
  elapsedMsInAdvance: number,
  opts?: { beforeModelStep?: boolean },
): RunStatus | null {
  const lim = policy.limits;
  const used = state.limitsUsed;
  if (used.modelSteps >= lim.maxModelSteps) return "limit_steps";
  // Before a model step the tool and write counts are not checked: a run that spent its last tool call must still be
  // able to end with `host__finish`. They are checked before each tool call (without this option).
  if (opts?.beforeModelStep !== true) {
    if (used.toolCalls >= lim.maxToolCalls || used.reads >= lim.maxReads) return "limit_tools";
    if (used.writes >= lim.maxWrites) return "limit_writes";
  }
  if (state.journal.length >= MAX_JOURNAL_ENTRIES) return "limit_journal";
  if (stateTooLarge(state)) return "limit_state";
  if (elapsedMsInAdvance > advanceBudgetMs(policy, driver)) return "limit_time";
  return null;
}

/**
 * Plain-language reason for a limit status, used as `statusReason` and in the banner. Other statuses return "".
 * Pass the policy to include the numbers.
 */
export function limitReason(status: RunStatus, policy?: Policy): string {
  const l = policy?.limits;
  switch (status) {
    case "limit_steps":
      return `The run used all ${l ? l.maxModelSteps + " " : ""}of its model steps.`;
    case "limit_tools":
      return `The run used all ${l ? l.maxToolCalls + " " : ""}of its tool calls.`;
    case "limit_writes":
      return `The run used all ${l ? l.maxWrites + " " : ""}of its writes.`;
    case "limit_time":
      return "The time budget for this advance was used up. Advance again to continue.";
    case "limit_state":
      return "The run state grew past the size cap.";
    case "limit_journal":
      return "The journal reached its entry cap.";
    default:
      return "";
  }
}
