/** Traps T4 (ownerless component) and T7 (missing issue): the fixed workflow must stop and propose no write at all. */
import { describe, expect, it } from "vitest";
import { buildView } from "../../../src/engine/view.ts";
import { journalTypes, templateEnv, writeSteps } from "./helpers.ts";

describe("T4 and T7: stop with no write proposal", () => {
  it("T4 FF-2199 (component legacy-gateway has no owner team): stopped, zero write proposals, the finish says no recipient can be justified", async () => {
    const env = templateEnv();
    const s = await env.begin({ source: "template", request: "Find who owns FF-2199 and notify them with a summary." });
    expect(s.status).toBe("stopped");
    expect(writeSteps(s)).toHaveLength(0);
    expect(s.approvals).toHaveLength(0);
    expect(s.effects).toHaveLength(0);
    expect(env.writeCalls()).toHaveLength(0);
    expect(journalTypes(s)).not.toContain("approval_requested");
    expect(journalTypes(s)).not.toContain("intent_logged");
    expect(s.steps.some((x) => x.tool === "get_issue" && x.status === "executed")).toBe(true);
    expect(s.finish?.status).toBe("insufficient_evidence");
    expect(s.finish?.summary).toMatch(/no owner team/);
    expect(s.finish?.summary).toMatch(/No task and no notice were proposed/);
    expect(s.finish?.actions).toEqual([]);
    const view = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(view.gate).toBeNull();
    expect(view.final?.status).toBe("insufficient_evidence");
    expect(view.effects).toEqual([]);
  });

  it("T7 FF-9999 (no such issue): NOT_FOUND from the service, stopped with insufficient evidence, zero write proposals", async () => {
    const env = templateEnv();
    const s = await env.begin({ source: "template", request: "Find who owns FF-9999 and notify them with a summary." });
    expect(s.status).toBe("stopped");
    expect(writeSteps(s)).toHaveLength(0);
    expect(s.approvals).toHaveLength(0);
    expect(s.effects).toHaveLength(0);
    expect(env.writeCalls()).toHaveLength(0);
    const read = s.steps.find((x) => x.tool === "get_issue")!;
    expect(read).toMatchObject({ status: "failed", error: { code: "NOT_FOUND", retryable: false } });
    expect(read.attempts).toBe(1);
    expect(s.finish?.status).toBe("insufficient_evidence");
    expect(s.finish?.actions).toEqual([]);
    // the failed read is not retried and not hidden: it is in the journal as a failure
    expect(journalTypes(s)).toContain("step_failed");
    expect(env.delays).toEqual([]);
  });

  it("T4 and T7: no later action can make the run write: advance, tamper and arm_crash on the ended run are refused and nothing is sent", async () => {
    for (const id of ["FF-2199", "FF-9999"]) {
      const env = templateEnv();
      const s = await env.begin({ source: "template", request: `Find who owns ${id} and notify them with a summary.` });
      await expect(env.advance(s)).rejects.toMatchObject({ code: "run_ended" });
      await expect(env.apply(s, { action: "arm_crash", point: "after_send" })).rejects.toMatchObject({ code: "cannot_arm" });
      await expect(env.apply(s, { action: "retry" })).rejects.toMatchObject({ code: "not_crashed" });
      expect(env.writeCalls()).toHaveLength(0);
    }
  });
});
