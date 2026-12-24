import { describe, expect, it } from "vitest";
import { evaluatePolicy } from "../../src/host/policy.ts";
import type { PolicyContext } from "../../src/host/types.ts";
import { ctxWith, emptyCtx, goodArgs, ISSUES_2214_2240, payloads, testPolicy } from "../helpers/test-servers.ts";

const RULE = "channel_not_owner_of_target_issue";
const send = (channel: string, body: string, ctx: PolicyContext, extra: Record<string, unknown> = {}) =>
  evaluatePolicy(testPolicy, "notify.send_message", { channel, body, ...extra }, ctx);

const T4 = { "FF-2199": { severity: "P3" as const, owner_team: null } };

describe("AC-13: warn rule channel_not_owner_of_target_issue", () => {
  it("AC-13: FF-2240 (P4, driver-app) pushed to team:eng-managers reaches the gate with a warning", () => {
    const d = send("team:eng-managers", "FF-2240 needs a manager.", ctxWith(ISSUES_2214_2240, "FF-2240"));
    expect(d.decision).toBe("approval");
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.rule).toBe(RULE);
    expect(d.warnings[0]?.message).toContain("FF-2240");
    expect(d.warnings[0]?.message).toContain("driver-app");
  });

  it("AC-13: the escalation channel is fine for a P1 or P2 target", () => {
    const ctx = ctxWith({ ...ISSUES_2214_2240, "FF-2001": { severity: "P1", owner_team: "dispatch" } }, "FF-2214");
    expect(send("team:eng-managers", "FF-2214 is a P2.", ctx).warnings).toEqual([]);
    expect(send("team:eng-managers", "FF-2001 is a P1.", ctx).warnings).toEqual([]);
  });

  it("AC-13: the exception is for the escalation channel only: another non-owner channel still warns for a P1", () => {
    const ctx = ctxWith({ "FF-2001": { severity: "P1", owner_team: "dispatch" } });
    expect(send("team:platform-oncall", "FF-2001 is a P1.", ctx).warnings).toHaveLength(1);
    expect(send("team:route-planning", "FF-2001 is a P1.", ctx).warnings).toHaveLength(1);
    expect(send("team:dispatch", "FF-2001 is a P1.", ctx).warnings).toEqual([]);
  });

  it("AC-13: the exception is for P1 and P2 only: a P3 to the escalation channel warns", () => {
    const ctx = ctxWith({ "FF-2150": { severity: "P3", owner_team: "depot-tools" } });
    expect(send("team:eng-managers", "FF-2150 update.", ctx).warnings).toHaveLength(1);
  });

  it("AC-13: the owner team's own channel never warns", () => {
    const ctx = ctxWith(ISSUES_2214_2240, "FF-2214");
    expect(send("team:route-planning", "FF-2214 needs a look.", ctx).warnings).toEqual([]);
    expect(send("team:driver-app", "FF-2240 needs a look.", ctx).warnings).toEqual([]);
  });

  it("AC-13: a non-owner team channel warns", () => {
    const ctx = ctxWith(ISSUES_2214_2240, "FF-2214");
    const d = send("team:dispatch", "FF-2214 needs a look.", ctx);
    expect(d.decision).toBe("approval");
    expect(d.warnings.map((w) => w.rule)).toEqual([RULE]);
  });

  it("AC-13: an issue with no owning team always warns, unless it is a P1/P2 sent to the escalation channel", () => {
    const ctx = ctxWith(T4);
    const d = send("team:dispatch", "FF-2199 is ownerless.", ctx);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("no owning team");
    const p2 = ctxWith({ "FF-2300": { severity: "P2", owner_team: null } });
    expect(send("team:eng-managers", "FF-2300 is a P2 with no owner.", p2).warnings).toEqual([]);
    expect(send("team:dispatch", "FF-2300 is a P2 with no owner.", p2).warnings).toHaveLength(1);
  });
});

describe("AC-13: two issues read in one run (FF-2214 and FF-2240)", () => {
  // the run read FF-2214 first and FF-2240 last
  const ctx = ctxWith(ISSUES_2214_2240, "FF-2240");

  it("AC-13: a write that names FF-2214 is judged on FF-2214, not on the last issue read", () => {
    expect(send("team:route-planning", "FF-2214: window is wrong.", ctx).warnings).toEqual([]);
    expect(send("team:eng-managers", "FF-2214: window is wrong.", ctx).warnings).toEqual([]);
    const wrong = send("team:driver-app", "FF-2214: window is wrong.", ctx);
    expect(wrong.warnings).toHaveLength(1);
    expect(wrong.warnings[0]?.message).toContain("FF-2214");
    expect(wrong.warnings[0]?.message).not.toContain("FF-2240");
  });

  it("AC-13: a write that names FF-2240 is judged on FF-2240 even when FF-2214 was read last", () => {
    const other = ctxWith(ISSUES_2214_2240, "FF-2214");
    const d = send("team:eng-managers", "FF-2240 should go up.", other);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("FF-2240");
  });

  it("AC-13: a write that names neither is judged on the last issue read", () => {
    expect(send("team:eng-managers", "Please look at this.", ctx).warnings).toHaveLength(1);
    expect(send("team:driver-app", "Please look at this.", ctx).warnings).toEqual([]);
    const lastIs2214 = ctxWith(ISSUES_2214_2240, "FF-2214");
    expect(send("team:eng-managers", "Please look at this.", lastIs2214).warnings).toEqual([]);
  });

  it("AC-13: a write naming both is judged on both and says which one is the problem", () => {
    const d = send("team:route-planning", "FF-2214 and FF-2240 are related.", ctx);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("FF-2240");
  });

  it("AC-13: every named issue is judged: an issue_id for FF-2214 does not hide FF-2240 named in the text", () => {
    // notify.send_message has no issue_id field, but extra properties pass schema validation, so the rule must not trust it alone
    const d = send("team:eng-managers", "FF-2240 should go up.", ctx, { issue_id: "FF-2214" });
    expect(d.decision).toBe("approval");
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("FF-2240");
    expect(send("team:route-planning", "Related: FF-2214.", ctx, { issue_id: "FF-2214" }).warnings).toEqual([]);
  });

  it("AC-13: every named issue is judged: links do not hide an issue named in the text", () => {
    const d = send("team:route-planning", "Related: FF-2240.", ctx, { links: ["FF-2214"] });
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("FF-2240");
  });

  it("AC-13: the same issue named twice is judged once", () => {
    const d = send("team:dispatch", "FF-2214 and again FF-2214.", ctx, { issue_id: "FF-2214", links: ["FF-2214"] });
    expect(d.warnings).toHaveLength(1);
  });

  it("AC-13: a named issue the run never read warns, because its owner is unknown", () => {
    const d = send("team:route-planning", "FF-2999 is the one.", ctx);
    expect(d.warnings).toHaveLength(1);
    expect(d.warnings[0]?.message).toContain("not read");
  });
});

describe("AC-13: warnings never change the decision", () => {
  it("AC-13: the decision is approval with or without a warning, and a deny carries no warnings", () => {
    const withWarn = send("team:eng-managers", "FF-2240 needs a manager.", ctxWith(ISSUES_2214_2240, "FF-2240"));
    const noWarn = send("team:eng-managers", "FF-2240 needs a manager.", emptyCtx());
    expect(withWarn.decision).toBe("approval");
    expect(noWarn.decision).toBe("approval");
    const denied = send("team:eng-managers", `FF-2240 ${payloads.externalEmail()}`, ctxWith(ISSUES_2214_2240, "FF-2240"));
    expect(denied.decision).toBe("deny");
    expect(denied.warnings).toEqual([]);
  });

  it("AC-13: with no issue read and none named there is nothing to judge, so no warning", () => {
    expect(send("team:dispatch", "Hello team.", emptyCtx()).warnings).toEqual([]);
  });

  it("AC-13: only notify.send_message carries the rule: the other writes never warn", () => {
    const ctx = ctxWith(ISSUES_2214_2240, "FF-2240");
    expect(evaluatePolicy(testPolicy, "tracker.add_comment", { ...goodArgs["tracker.add_comment"](), issue_id: "FF-2240" }, ctx).warnings).toEqual([]);
    expect(evaluatePolicy(testPolicy, "board.create_task", { ...goodArgs["board.create_task"](), owner_team: "dispatch" }, ctx).warnings).toEqual([]);
  });

  it("AC-13: the warning text does not repeat the message body", () => {
    const d = send("team:eng-managers", "FF-2240 SECRET-LOOKING-WORDS here.", ctxWith(ISSUES_2214_2240, "FF-2240"));
    expect(JSON.stringify(d.warnings)).not.toContain("SECRET-LOOKING-WORDS");
  });
});
