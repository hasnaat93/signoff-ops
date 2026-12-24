/**
 * AC-13 end to end: one run reads two issues (FF-2214 owned by dispatch, FF-2240 owned by depot-tools) and proposes four
 * messages. The warn rule judges each message on the issue it names, not on the last issue read. The policy unit tests
 * are in tests/policy/warn.test.ts; this runs the same rule through the engine, the real servers and the Desk's view.
 */
import { describe, expect, it } from "vitest";
import { buildView } from "../../../src/engine/view.ts";
import { expectWritesApproved, makeEnv } from "../../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../../helpers/scripted-driver.ts";

const RULE = "channel_not_owner_of_target_issue";

function twoIssueEnv() {
  const driver = scriptedDriver([
    step("read both", planCall(["tracker.get_issue", "notify.send_message"]), call("tracker__get_issue", { id: "FF-2214" }, "r1"), call("tracker__get_issue", { id: "FF-2240" }, "r2")),
    // names FF-2214 only, to its owner. FF-2240 was read last, but this must be judged on FF-2214: no warning
    step("A", call("notify__send_message", { channel: "team:dispatch", body: "FF-2214 needs a look at shift change." }, "wA")),
    // names FF-2240 only, to a channel that does not own it: warning
    step("B", call("notify__send_message", { channel: "team:eng-managers", body: "FF-2240 should go to managers." }, "wB")),
    // names neither: judged on the last issue read (FF-2240, owned by depot-tools): going to its owner, no warning
    step("C", call("notify__send_message", { channel: "team:depot-tools", body: "Please look at the label printer." }, "wC")),
    // names both and goes to the owner of only the first one: the warning says FF-2240 is the problem
    step("D", call("notify__send_message", { channel: "team:dispatch", body: "FF-2214 and FF-2240 may be related." }, "wD")),
    step("end", finishCall({ status: "stopped", summary: "Stopping after the messages.", evidence: ["FF-2214", "FF-2240"] })),
  ]);
  return makeEnv({ driver });
}

const warningsAt = (s: Awaited<ReturnType<ReturnType<typeof twoIssueEnv>["begin"]>>, id: string) => s.steps.find((x) => x.id === id)?.policy?.warnings ?? [];

describe("AC-13: two issues in one run, end to end", () => {
  it("AC-13: each message is judged on the issue it names; warnings never change the decision; the approver sees them at the gate", async () => {
    const env = twoIssueEnv();
    let s = await env.begin();
    expect(s.steps.filter((x) => x.tool === "get_issue" && x.status === "executed")).toHaveLength(2);

    // The policy allows one message per run (max_per_run), and a rejected proposal does not count, so the approver
    // rejects A, B and C and approves D. What matters here is the warning each gate shows.

    // A: names FF-2214, goes to dispatch: no warning even though FF-2240 was read last
    expect(s.status).toBe("awaiting_approval");
    const a = env.gateOf(s);
    expect(warningsAt(s, a)).toEqual([]);
    expect(buildView(s, { nowMs: env.clock.now(), policy: env.policy }).gate?.policy.warnings).toEqual([]);
    s = await env.reject(s, a, "not yet");

    // B: names FF-2240, to eng-managers (allowed channel, not the owner, P4 so no escalation): warning, still approvable
    const b = env.gateOf(s);
    expect(b).not.toBe(a);
    expect(s.steps.find((x) => x.id === b)?.policy?.decision).toBe("approval");
    expect(warningsAt(s, b).map((w) => w.rule)).toEqual([RULE]);
    expect(warningsAt(s, b)[0].message).toContain("FF-2240");
    expect(warningsAt(s, b)[0].message).toContain("depot-tools");
    const viewB = buildView(s, { nowMs: env.clock.now(), policy: env.policy });
    expect(viewB.gate?.canApprove).toBe(true);
    expect(viewB.gate?.policy.warnings.map((w) => w.rule)).toEqual([RULE]);
    expect(viewB.banners.some((x) => x.kind === "warning")).toBe(true);
    s = await env.reject(s, b, "wrong audience for a P4");
    expect(s.effects).toHaveLength(0);
    expect(s.steps.find((x) => x.id === b)?.status).toBe("rejected");

    // C: names neither issue, goes to the owner of the last issue read (FF-2240, depot-tools): no warning
    const c = env.gateOf(s);
    expect(warningsAt(s, c)).toEqual([]);
    s = await env.reject(s, c, "not needed");

    // D: names both, goes to the owner of FF-2214 only: one warning, about FF-2240 and not FF-2214
    const d = env.gateOf(s);
    expect(warningsAt(s, d)).toHaveLength(1);
    expect(warningsAt(s, d)[0].message).toContain("FF-2240");
    expect(warningsAt(s, d)[0].message).not.toContain("not the owner of FF-2214");
    s = await env.approve(s, d);

    expect(s.status).toBe("stopped");
    expect(s.effects.map((e) => (e.record as { channel: string }).channel)).toEqual(["team:dispatch"]);
    expect(env.writeCalls()).toHaveLength(1);
    expectWritesApproved(env.calls, s);
    // the warnings are in the journal beside the decisions they belong to
    const warned = s.journal.filter((e) => e.type === "policy_decision" && JSON.stringify(e.data).includes(RULE));
    expect(warned.map((e) => e.stepId)).toEqual([b, d]);
  });

  it("AC-13: a message that names an issue the run never read warns because its owner is unknown", async () => {
    const driver = scriptedDriver([
      step("read one", planCall(["tracker.get_issue", "notify.send_message"]), call("tracker__get_issue", { id: "FF-2214" }, "r1")),
      step("W", call("notify__send_message", { channel: "team:dispatch", body: "FF-2240 may need the same fix." }, "w1")),
      step("end", finishCall({ status: "stopped", summary: "Stopped.", evidence: ["FF-2214"] })),
    ]);
    const env = makeEnv({ driver });
    const s = await env.begin();
    const w = s.steps.find((x) => x.id === env.gateOf(s))!;
    expect(w.policy?.warnings).toHaveLength(1);
    expect(w.policy?.warnings[0].message).toContain("not read");
    expect(w.policy?.decision).toBe("approval");
  });
});
