import { describe, expect, it } from "vitest";
import type { ContentBlock } from "../../../src/domain/types.ts";
import { makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const read = () => call("tracker__get_issue", { id: "FF-2214" }, "r1");
const DIV1 = { stepId: "s1", expectedHash: "a".repeat(64), actualHash: "b".repeat(64) };
const DIV2 = { stepId: "s2", expectedHash: "c".repeat(64), actualHash: "d".repeat(64) };

describe("what the engine does with the signals a driver can send", () => {
  for (const outcome of ["refusal", "max_tokens", "schema_enforcement_failed", "unsupported_stop"] as const) {
    it(`AC-19: outcome ${outcome} runs no tools and ends the run stopped with a named reason`, async () => {
      const driver = scriptedDriver([{ note: "cannot", calls: [read()], outcome }]);
      const env = makeEnv({ driver });
      const s = await env.begin();
      expect(s.status).toBe("stopped");
      expect(s.statusReason).toContain(outcome === "unsupported_stop" ? "does not handle" : outcome);
      expect(s.statusReason).toMatch(/No tools were run/);
      expect(env.calls).toHaveLength(0);
      expect(s.steps).toHaveLength(0);
      expect(s.journal.find((e) => e.type === "model_step")?.data).toMatchObject({ outcome });
      expect(s.journal.at(-1)).toMatchObject({ type: "run_finished", data: { status: "stopped" } });
      expect(s.messages.at(-1)?.role).toBe("assistant");
      expect(s.limitsUsed.modelSteps).toBe(1);
    });
  }

  it("AC-18: halt ends the run with the status and reason the replay driver gave", async () => {
    for (const status of ["halted_diverged", "stopped"] as const) {
      const driver = scriptedDriver([{ note: "", calls: [], halt: { status, reason: "no recorded branch for this decision" } }]);
      const s = await makeEnv({ driver }).begin();
      expect(s.status).toBe(status);
      expect(s.statusReason).toBe("no recorded branch for this decision");
      expect(s.limitsUsed.modelSteps).toBe(0);
    }
  });

  it("AC-18: diverged is set once, journaled once and never cleared, and the run goes on", async () => {
    const driver = scriptedDriver([
      { note: "a", calls: [read()], diverged: DIV1 },
      { note: "b", calls: [call("tracker__get_issue", { id: "FF-2150" }, "r2")], diverged: DIV2 },
      step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] })),
    ]);
    const s = await makeEnv({ driver }).begin();
    expect(s.status).toBe("done");
    expect(s.diverged).toEqual(DIV1);
    expect(s.journal.filter((e) => e.type === "diverged")).toHaveLength(1);
    expect(s.journal.find((e) => e.type === "diverged")?.data).toEqual(DIV1);
  });

  it("AC-18: a recorded branch is journaled and kept; cursor and usage are stored and add up", async () => {
    const driver = scriptedDriver([
      { note: "a", calls: [read()], cursor: 1, usage: { inputTokens: 100, outputTokens: 10 }, branch: "reject at the task gate" },
      { note: "b", calls: [finishCall({ summary: "ok", evidence: ["FF-2214"] })], cursor: 2, usage: { inputTokens: 50, outputTokens: 5 }, promptHashDrift: true },
    ]);
    const s = await makeEnv({ driver }).begin();
    expect(s.branchTaken).toBe("reject at the task gate");
    expect(s.journal.find((e) => e.type === "branch_taken")?.data).toEqual({ branch: "reject at the task gate" });
    expect(s.cursor).toBe(2);
    expect(s.usage).toEqual({ inputTokens: 150, outputTokens: 15 });
    expect(driver.contexts.map((c) => c.cursor)).toEqual([0, 1]);
    expect(s.journal.filter((e) => e.type === "model_step").map((e) => (e.data as { promptHashDrift?: boolean }).promptHashDrift)).toEqual([undefined, true]);
  });

  it("AC-19: assistant content from the driver (thinking blocks first) is stored unchanged; a missing tool_use block is added", async () => {
    const thinking = { type: "thinking", thinking: "private", signature: "sig-abc" } as ContentBlock;
    const text = { type: "text", text: "Reading the issue." } as ContentBlock;
    const driver = scriptedDriver([
      { note: "reading", calls: [read()], assistantContent: [thinking, text] },
      { note: "end", calls: [finishCall({ summary: "ok", evidence: ["FF-2214"] })], assistantContent: [thinking, { type: "tool_use", id: "fin", name: "host__finish", input: { status: "done", summary: "ok", evidence: ["FF-2214"], actions: [] } }] },
    ]);
    const s = await makeEnv({ driver }).begin();
    const first = s.messages[1].content;
    expect(first[0]).toEqual(thinking);
    expect(first[1]).toEqual(text);
    expect(first[2]).toMatchObject({ type: "tool_use", id: "r1", name: "tracker__get_issue" });
    expect(first).toHaveLength(3);
    // the second step's own tool_use id (fin) is kept and not duplicated; the driver call id differs, so the call is added too
    expect(s.messages[3].content[0]).toEqual(thinking);
  });

  it("AC-03: a step with no call and no final gets a nudge, counts as a model step, and the step limit bounds it", async () => {
    const driver = scriptedDriver(Array.from({ length: 13 }, () => ({ note: "hmm", calls: [] })));
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("limit_steps");
    expect(s.limitsUsed.modelSteps).toBe(12);
    expect(s.messages[2]).toMatchObject({ role: "user", content: [{ type: "text" }] });
  });

  it("AC-16: when the driver sends a final text together with a host__finish call, the finish call wins and no second finish is made", async () => {
    const driver = scriptedDriver([step("read", read()), { note: "end", calls: [finishCall({ summary: "from the call", evidence: ["FF-2214"] })], final: "ignored text" }]);
    const s = await makeEnv({ driver }).begin();
    expect(s.finish?.summary).toBe("from the call");
    expect(s.steps.filter((x) => x.tool === "finish")).toHaveLength(1);
  });

  it("AC-21: long model text is cut before it is stored or journaled, and secrets in notes are redacted", async () => {
    const driver = scriptedDriver([{ note: `API_TOKEN=abc123 ${"x".repeat(5000)}`, calls: [read()] }, step("end", finishCall({ status: "stopped", summary: "ok" }))]);
    const s = await makeEnv({ driver }).begin();
    expect(JSON.stringify(s)).not.toContain("abc123");
    const note = (s.journal.find((e) => e.type === "model_step")?.data as { note: string }).note;
    expect(note.length).toBeLessThan(500);
  });
});
