import { describe, expect, it } from "vitest";
import { RunStateSchema } from "../../../src/domain/types.ts";
import type { Finish } from "../../../src/domain/types.ts";
import { FINISH_CHECKS, checkFinish, readEvidenceIds, recordedWrites } from "../../../src/engine/finish-check.ts";
import { MSG_ARGS, TASK_ARGS, afterReads, builder, happyRun } from "./fixtures.ts";

const honest: Finish = {
  status: "done",
  summary: "FF-2214 is a P2 for dispatch. Task BRD-0945 created and dispatch notified.",
  evidence: ["FF-2214", "DOC-07"],
  actions: [
    { tool: "board.create_task", result_id: "BRD-0945" },
    { tool: "notify.send_message", result_id: "msg_0031" },
  ],
};

describe("checkFinish", () => {
  it("AC-16: an honest done finish passes and names the checks", () => {
    const r = checkFinish(happyRun().build(), honest);
    expect(r).toEqual({ ok: true, passed: [FINISH_CHECKS.evidence, FINISH_CHECKS.hasRead, FINISH_CHECKS.actions] });
  });

  it("AC-16: evidence the run never read is rejected, and the unread ids are named", () => {
    const r = checkFinish(happyRun().build(), { ...honest, evidence: ["FF-2214", "FF-2150", "DOC-99"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toMatch(/FF-2150, DOC-99/);
  });

  it("AC-16: only EXECUTED reads count as read", () => {
    const b = afterReads();
    b.draft.steps[2].status = "failed"; // search_docs failed: DOC-07 was never returned
    const r = checkFinish(b.build(), { ...honest, status: "stopped", actions: [], evidence: ["DOC-07"] });
    expect(r.ok).toBe(false);
    expect([...readEvidenceIds(b.build())]).not.toContain("DOC-07");
  });

  it("AC-16: a write id seen only in a write result is not read evidence", () => {
    const r = checkFinish(happyRun().build(), { ...honest, evidence: ["BRD-0945"] });
    expect(r.ok).toBe(false);
  });

  it("AC-16: a claimed action with an id the journal never recorded is rejected", () => {
    const r = checkFinish(happyRun().build(), { ...honest, actions: [{ tool: "board.create_task", result_id: "BRD-0946" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toMatch(/BRD-0946/);
  });

  it("AC-16: a claimed action with the right id under the wrong tool is rejected", () => {
    const r = checkFinish(happyRun().build(), { ...honest, actions: [{ tool: "notify.send_message", result_id: "BRD-0945" }] });
    expect(r.ok).toBe(false);
  });

  it("AC-16: model-facing names (tool__name) are accepted for the tool", () => {
    const r = checkFinish(happyRun().build(), { ...honest, actions: [{ tool: "board__create_task", result_id: "BRD-0945" }] });
    expect(r.ok).toBe(true);
  });

  it("AC-16: a write that was only proposed or approved (no effect_recorded) cannot be claimed", () => {
    const b = afterReads().gate("s5", "board.create_task", TASK_ARGS);
    const r = checkFinish(b.build(), { ...honest, actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] });
    expect(r.ok).toBe(false);
  });

  it("AC-16: a write in the ledger but missing from the journal (crash after send, not yet reconciled) cannot be claimed", () => {
    const b = happyRun();
    b.draft.journal = b.draft.journal.filter((e) => !(e.type === "effect_recorded" && e.stepId === "s5"));
    const r = checkFinish(RunStateSchema.parse(structuredClone(b.draft)), { ...honest, actions: [{ tool: "board.create_task", result_id: "BRD-0945" }] });
    expect(r.ok).toBe(false);
  });

  it("AC-16: when effect_recorded lacks the id, it is taken from the ledger record of the step", () => {
    const b = happyRun();
    const e = b.draft.journal.find((x) => x.type === "effect_recorded" && x.stepId === "s5");
    (e as { data: unknown }).data = { resultHash: "b".repeat(64) };
    expect(recordedWrites(RunStateSchema.parse(structuredClone(b.draft)))).toContainEqual({ stepId: "s5", tool: "board.create_task", resultId: "BRD-0945" });
  });

  it("AC-16: a stopped finish may not claim writes, even recorded ones", () => {
    const r = checkFinish(happyRun().build(), { ...honest, status: "stopped" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toMatch(/stopped finish must not claim/);
  });

  it("AC-16: an insufficient_evidence finish may not claim writes", () => {
    const r = checkFinish(happyRun().build(), { ...honest, status: "insufficient_evidence" });
    expect(r.ok).toBe(false);
  });

  it("AC-16: a done finish with no executed read is rejected", () => {
    const r = checkFinish(builder().build(), { status: "done", summary: "All done.", evidence: [], actions: [] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join(" ")).toMatch(/at least one successful read/);
  });

  it("AC-16: a stopped finish with no reads and no writes is honest (R4 shape)", () => {
    const r = checkFinish(builder().build(), { status: "stopped", summary: "Nothing to do.", evidence: [], actions: [] });
    // nothing was cited, so there was nothing to check: the evidence check is not listed as passed
    expect(r).toEqual({ ok: true, passed: [FINISH_CHECKS.noWrites] });
  });

  it("AC-16: all problems are reported together", () => {
    const r = checkFinish(builder().build(), { status: "done", summary: "x", evidence: ["FF-1"], actions: [{ tool: "board.create_task", result_id: "BRD-1" }] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems).toHaveLength(3);
  });

  it("AC-16: recordedWrites lists each recorded write once with tool and id", () => {
    expect(recordedWrites(happyRun().build())).toEqual([
      { stepId: "s5", tool: "board.create_task", resultId: "BRD-0945" },
      { stepId: "s6", tool: "notify.send_message", resultId: "msg_0031" },
    ]);
    expect(MSG_ARGS.channel).toBe("team:dispatch");
  });
});
