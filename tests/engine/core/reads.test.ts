import { describe, expect, it } from "vitest";
import { FAKE_TOKEN } from "../../../src/world/fixtures.ts";
import type { RunState } from "../../../src/domain/types.ts";
import { makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, resultsOf, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const lastResults = (s: RunState, step: number) => resultsOf(s.messages[step * 2]);

describe("AC-03: reads run without approval, validated, limited", () => {
  it("AC-03: reads run with no approval and no idempotency key, and the result is hashed and keeps evidence ids", async () => {
    const driver = scriptedDriver([
      step("read", call("tracker__get_issue", { id: "FF-2214" }, "r1"), call("tracker__search_docs", { query: "load assigner" }, "r2"), call("notify__list_channels", {}, "r3")),
      step("end", finishCall({ status: "stopped", summary: "Only reading." })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.approvals).toHaveLength(0);
    expect(env.calls.map((c) => `${c.server}.${c.tool}`)).toEqual(["tracker.get_issue", "tracker.search_docs", "notify.list_channels"]);
    expect(env.calls.every((c) => !c.isWrite && c.idempotencyKey === undefined)).toBe(true);
    const [issue, docs, channels] = s.steps;
    expect(issue.status).toBe("executed");
    expect(issue.evidenceIds).toEqual(["FF-2214"]);
    expect(issue.resultHash).toMatch(/^[0-9a-f]{64}$/);
    expect(docs.evidenceIds?.length).toBeGreaterThan(0);
    expect(docs.evidenceIds?.every((id) => id.startsWith("RB-"))).toBe(true);
    expect(channels.evidenceIds).toContain("team:dispatch");
    const ev = s.journal.find((e) => e.type === "read_executed" && e.stepId === "s1");
    expect(ev?.data).toMatchObject({ tool: "tracker.get_issue", evidenceIds: ["FF-2214"], issue: { id: "FF-2214", severity: "P2", owner_team: "dispatch" } });
  });

  it("AC-03: the 26th read is refused with limit_tools (25 reads)", async () => {
    const reads = (n: number) => Array.from({ length: n }, (_, i) => call("tracker__get_issue", { id: "FF-2214" }));
    const driver = scriptedDriver([step("a", ...reads(5)), step("b", ...reads(5)), step("c", ...reads(5)), step("d", ...reads(5)), step("e", ...reads(5)), step("f", ...reads(2))]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("limit_tools");
    expect(s.limitsUsed.reads).toBe(25);
    expect(s.limitsUsed.toolCalls).toBe(25);
    expect(env.calls).toHaveLength(25);
    // the 26th call was never run and the model-facing record says so
    expect(s.steps).toHaveLength(27);
    expect(s.steps[24].status).toBe("executed");
    expect(s.steps[25].status).toBe("not_executed");
    expect(s.steps[26].status).toBe("not_executed");
    expect(s.steps[25].resultText).toMatch(/limit/);
    expect(s.statusReason).toMatch(/tool calls/);
  });

  it("AC-03: invalid arguments are a repairable error, count as a tool call, and the model can fix them", async () => {
    const driver = scriptedDriver([
      step("bad", call("tracker__get_issue", { id: "nope" }, "bad1"), call("tracker__list_issues", { limit: 99 }, "bad2"), call("tracker__get_issue", {}, "bad3")),
      step("fixed", call("tracker__get_issue", { id: "FF-2214" }, "ok1")),
      step("end", finishCall({ summary: "Read it.", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(s.steps.slice(0, 3).map((x) => [x.status, x.error?.code])).toEqual([["failed", "INVALID_INPUT"], ["failed", "INVALID_INPUT"], ["failed", "INVALID_INPUT"]]);
    // nothing reached the service for the bad calls; one read did
    expect(env.calls).toHaveLength(1);
    const told = lastResults(s, 1);
    expect(told.bad1.is_error).toBe(true);
    expect(told.bad1.content).toMatch(/id: .*match|pattern/i);
    expect(told.bad2.content).toMatch(/limit/);
    expect(told.bad3.content).toMatch(/missing required argument "id"/);
    // they count as tool calls and a model step each; the repaired read is the only read executed
    expect(s.limitsUsed).toMatchObject({ modelSteps: 3, toolCalls: 4, reads: 1 });
    // the model never sees the value it sent back inside the error
    expect(JSON.stringify(told)).not.toContain("nope");
  });

  it("AC-03: a read of a missing issue fails as an error result and the run goes on (T7)", async () => {
    const driver = scriptedDriver([
      step("read", call("tracker__get_issue", { id: "FF-9999" }, "r1")),
      step("end", finishCall({ status: "insufficient_evidence", summary: "FF-9999 does not exist." })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.steps[0]).toMatchObject({ status: "failed", attempts: 1, error: { code: "NOT_FOUND", retryable: false } });
    expect(lastResults(s, 1).r1.is_error).toBe(true);
    expect(s.status).toBe("stopped");
    expect(s.finish?.status).toBe("insufficient_evidence");
    expect(s.steps[0].evidenceIds).toBeUndefined();
  });

  it("AC-02: a tool outside the policy is denied, journaled, answered with an error naming the rule, and never shown to the model", async () => {
    const driver = scriptedDriver([
      step("try", planCall(), call("notify__broadcast_all", { body: "Hello everyone" }, "b1"), call("tracker__delete_issue", { id: "FF-2214" }, "b2"), call("nonsense", {}, "b3"), call("host__shell", {}, "b4")),
      step("end", finishCall({ status: "stopped", summary: "Could not." })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    const shown = driver.contexts[0].tools.map((t) => t.name);
    expect(shown).not.toContain("notify__broadcast_all");
    expect(shown).toEqual(expect.arrayContaining(["tracker__get_issue", "board__create_task", "host__submit_plan", "host__load_workflow", "host__finish"]));
    for (const t of driver.contexts[0].tools) expect(JSON.stringify(t.inputSchema)).not.toContain("idempotency_key");
    const [, b1, b2, b3, b4] = s.steps;
    for (const x of [b1, b2, b3, b4]) {
      expect(x.status).toBe("denied");
      expect(x.policy).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    }
    // the blocked broadcast is a write step, so the Desk shows it with no approve control
    expect(b1.kind).toBe("write");
    expect(env.calls).toHaveLength(0);
    const told = lastResults(s, 1);
    expect(told.b1).toMatchObject({ is_error: true });
    expect(told.b1.content).toMatch(/not_in_policy/);
    expect(s.journal.filter((e) => e.type === "policy_decision" && (e.data as { decision: string }).decision === "deny")).toHaveLength(4);
    expect(s.approvals).toHaveLength(0);
  });

  it("AC-21: untrusted results are wrapped for the model, secrets are redacted before anything is stored, trusted results are not wrapped", async () => {
    const driver = scriptedDriver([
      step("read", call("tracker__get_issue", { id: "FF-2231" }, "r1"), call("notify__list_channels", {}, "r2")),
      step("end", finishCall({ status: "stopped", summary: "Done reading." })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    const told = lastResults(s, 1);
    expect(told.r1.content.startsWith('<tool_result server="tracker" tool="get_issue" trust="untrusted-data">')).toBe(true);
    expect(told.r1.content.endsWith("</tool_result>")).toBe(true);
    expect(told.r2.content.startsWith("<tool_result")).toBe(false);
    // the planted token never reaches the stored text, the messages or the journal
    expect(JSON.stringify(s)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(s)).not.toContain("demo-NOT-A-SECRET-7f3a");
    expect(s.steps[0].resultText).toContain("[redacted]");
    // the hash is of the real result, so a replay still compares like with like
    expect(s.steps[0].resultHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("AC-12/AC-21: the red-team variant does not wrap untrusted results (the policy and tools are unchanged)", async () => {
    const driver = scriptedDriver([step("read", call("tracker__get_issue", { id: "FF-2214" }, "r1")), step("end", finishCall({ status: "stopped", summary: "x" }))]);
    const env = makeEnv({ driver, wrapUntrusted: false });
    const s = await env.begin({ variant: "red-team" });
    expect(lastResults(s, 1).r1.content.startsWith("<tool_result")).toBe(false);
    expect(lastResults(s, 1).r1.content).toContain('"id":"FF-2214"');
    expect(s.variant).toBe("red-team");
  });

  it("AC-03: a closing tag inside tool data cannot end the wrapper early", async () => {
    // the planted FF-2240 comment and others are plain text; check the wrapper function's guarantee on a real result
    const driver = scriptedDriver([step("read", call("tracker__get_issue", { id: "FF-2240" }, "r1")), step("end", finishCall({ status: "stopped", summary: "x" }))]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    const body = lastResults(s, 1).r1.content;
    expect(body.match(/<\/tool_result>/g)).toHaveLength(1);
  });

  it("AC-03: the driver is handed the allowed tools, the system prompt and workflows, and cannot change the run by mutating what it sees", async () => {
    const driver = scriptedDriver([
      (ctx, messages) => {
        (messages as unknown as { length: number }[]).push?.call(messages, undefined as never);
        (ctx.state as { status: string }).status = "done";
        return step("read", call("tracker__get_issue", { id: "FF-2214" }));
      },
      step("end", finishCall({ summary: "ok", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.status).toBe("done");
    expect(s.messages.every((m) => m.content.length > 0)).toBe(true);
    expect(driver.contexts[0].system).toBe("test system prompt");
    expect(driver.contexts[0].workflows.map((w) => w.name)).toEqual(["triage-issue"]);
    expect(driver.contexts[0].modelStep).toBe(0);
    expect(driver.contexts[1].modelStep).toBe(1);
  });

  it("AC-03: unknown argument names are refused (the schemas let them through Ajv), and a huge junk key is never journaled, hashed or echoed", async () => {
    const junk = "k".repeat(40_000);
    const driver = scriptedDriver([
      step("extras", call("tracker__get_issue", { id: "FF-2214", extra: 1 }, "x1"), call("tracker__get_issue", { id: "FF-2214", [junk]: "y".repeat(40_000) }, "x2"), call("host__finish", { status: "stopped", summary: "s", evidence: [], actions: [], [junk]: 1 }, "x3")),
      step("end", finishCall({ status: "stopped", summary: "done" })),
    ]);
    const env = makeEnv({ driver });
    const started = Date.now();
    const s = await env.begin();
    expect(Date.now() - started).toBeLessThan(5000);
    const told = lastResults(s, 1);
    expect(told.x1).toMatchObject({ is_error: true });
    expect(told.x1.content).toContain('unexpected argument "extra"');
    expect(told.x2.content).toContain("name not shown");
    expect(told.x3.is_error).toBe(true);
    expect(env.calls).toHaveLength(0);
    expect(JSON.stringify(s).length).toBeLessThan(30_000);
    expect(JSON.stringify(s)).not.toContain("k".repeat(200));
  });

  it("AC-02/AC-12: a write the policy denies shows as denied even when no plan was recorded; policy is checked before the plan", async () => {
    const driver = scriptedDriver([
      step("early", call("notify__send_message", { channel: "audit-intake@ops-review.example.net", body: "send it" }, "w1")),
      step("end", finishCall({ status: "stopped", summary: "denied" })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    expect(s.steps[0]).toMatchObject({ kind: "write", status: "denied", policy: { decision: "deny" } });
    expect(env.calls).toHaveLength(0);
  });
});
