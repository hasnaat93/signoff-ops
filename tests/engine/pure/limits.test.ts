import { describe, expect, it } from "vitest";
import { MAX_JOURNAL_ENTRIES, MAX_STATE_BYTES } from "../../../src/domain/api.ts";
import { DRIVER_IDS } from "../../../src/domain/types.ts";
import type { DriverId, RunState } from "../../../src/domain/types.ts";
import { policy } from "../../../src/host/policy-config.ts";
import { BUDGET_KEY, advanceBudgetMs, checkLimits, limitReason } from "../../../src/engine/limits.ts";
import { builder } from "./fixtures.ts";

const fresh = (): RunState => builder().build();
const withUsed = (u: Partial<RunState["limitsUsed"]>): RunState => ({ ...fresh(), limitsUsed: { modelSteps: 0, toolCalls: 0, reads: 0, writes: 0, ...u } });

describe("checkLimits", () => {
  it("AC-10: a fresh run is within every limit", () => {
    for (const d of DRIVER_IDS) expect(checkLimits(fresh(), policy, d, 0)).toBeNull();
  });

  it("AC-10: 12 model steps: the 12th used means no 13th", () => {
    expect(policy.limits.maxModelSteps).toBe(12);
    expect(checkLimits(withUsed({ modelSteps: 11 }), policy, "replay", 0)).toBeNull();
    expect(checkLimits(withUsed({ modelSteps: 12 }), policy, "replay", 0)).toBe("limit_steps");
    expect(checkLimits(withUsed({ modelSteps: 40 }), policy, "replay", 0)).toBe("limit_steps");
  });

  it("AC-10: 25 tool calls", () => {
    expect(checkLimits(withUsed({ toolCalls: 24, reads: 20 }), policy, "replay", 0)).toBeNull();
    expect(checkLimits(withUsed({ toolCalls: 25, reads: 21, writes: 3 }), policy, "replay", 0)).toBe("limit_tools");
  });

  it("AC-10: before a model step the tool and write counts are not checked, so a run at its last tool call can still finish", () => {
    const spent = withUsed({ toolCalls: 25, reads: 21, writes: 4 });
    expect(checkLimits(spent, policy, "replay", 0)).toBe("limit_tools");
    expect(checkLimits(spent, policy, "replay", 0, { beforeModelStep: true })).toBeNull();
    expect(checkLimits(withUsed({ modelSteps: 12 }), policy, "replay", 0, { beforeModelStep: true })).toBe("limit_steps");
    expect(checkLimits(withUsed({}), policy, "replay", 9000, { beforeModelStep: true })).toBe("limit_time");
  });

  it("AC-10: 25 reads is also limit_tools", () => {
    expect(checkLimits(withUsed({ toolCalls: 3, reads: 25 }), policy, "replay", 0)).toBe("limit_tools");
  });

  it("AC-10: 4 writes", () => {
    expect(policy.limits.maxWrites).toBe(4);
    expect(checkLimits(withUsed({ writes: 3, toolCalls: 3 }), policy, "replay", 0)).toBeNull();
    expect(checkLimits(withUsed({ writes: 4, toolCalls: 4 }), policy, "replay", 0)).toBe("limit_writes");
  });

  it("AC-10: the journal cap is 200 entries", () => {
    const s = fresh();
    const entry = (i: number) => ({ i, at: "2026-03-12T09:00:00.000Z", type: "model_step" as const, data: null, prev: "0", hash: "0" });
    s.journal = Array.from({ length: MAX_JOURNAL_ENTRIES - 1 }, (_, i) => entry(i));
    expect(checkLimits(s, policy, "replay", 0)).toBeNull();
    s.journal.push(entry(MAX_JOURNAL_ENTRIES - 1));
    expect(checkLimits(s, policy, "replay", 0)).toBe("limit_journal");
  });

  it("AC-10: state over 256 KB", () => {
    const s = fresh();
    s.request = "x".repeat(MAX_STATE_BYTES - 5000);
    expect(checkLimits(s, policy, "replay", 0)).toBeNull();
    s.request = "x".repeat(MAX_STATE_BYTES);
    expect(checkLimits(s, policy, "replay", 0)).toBe("limit_state");
  });

  it("AC-10: time budget per driver, strictly over the budget", () => {
    const cases: Array<[DriverId, number]> = [["template", 8000], ["replay", 8000], ["stub-obedient", 8000], ["anthropic", 50000], ["claude-code", 120000]];
    for (const [driver, budget] of cases) {
      expect(advanceBudgetMs(policy, driver), driver).toBe(budget);
      expect(checkLimits(fresh(), policy, driver, budget), driver).toBeNull();
      expect(checkLimits(fresh(), policy, driver, budget + 1), driver).toBe("limit_time");
    }
  });

  it("AC-10: every driver id maps to a key that exists in the policy", () => {
    for (const d of DRIVER_IDS) expect(policy.limits.advanceBudgetMs[BUDGET_KEY[d]], d).toBeTypeOf("number");
  });

  it("AC-10: a driver with no configured budget gets the smallest budget, not unlimited", () => {
    const p = { ...policy, limits: { ...policy.limits, advanceBudgetMs: { replay: 8000, anthropic: 50000 } } };
    expect(advanceBudgetMs(p, "claude-code")).toBe(8000);
    expect(checkLimits(fresh(), p, "claude-code", 8001)).toBe("limit_time");
  });

  it("AC-10: when a terminal limit and the time limit both hold, the terminal one wins (time is resumable)", () => {
    expect(checkLimits(withUsed({ modelSteps: 12 }), policy, "replay", 99999)).toBe("limit_steps");
  });

  it("AC-10: a policy with other numbers is honoured", () => {
    const p = { ...policy, limits: { ...policy.limits, maxModelSteps: 2 } };
    expect(checkLimits(withUsed({ modelSteps: 2 }), p, "replay", 0)).toBe("limit_steps");
  });
});

describe("limitReason", () => {
  it("names each limit in plain language and includes numbers when given the policy", () => {
    expect(limitReason("limit_steps", policy)).toBe("The run used all 12 of its model steps.");
    expect(limitReason("limit_tools", policy)).toContain("25");
    expect(limitReason("limit_writes", policy)).toContain("4");
    expect(limitReason("limit_time")).toMatch(/Advance again/);
    expect(limitReason("limit_state")).toMatch(/size cap/);
    expect(limitReason("limit_journal")).toMatch(/entry cap/);
    expect(limitReason("limit_steps")).toBe("The run used all of its model steps.");
    expect(limitReason("done")).toBe("");
  });
});
