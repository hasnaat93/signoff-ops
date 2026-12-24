import { describe, expect, it } from "vitest";
import { assertChannelsMatch, evaluatePolicy } from "../../src/host/policy.ts";
import { parsePolicy } from "../../src/host/policy-config.ts";
import { CHANNELS } from "../../src/domain/types.ts";
import { emptyCtx, goodArgs, payloads, testPolicy } from "../helpers/test-servers.ts";

const ev = (tool: string, args: unknown, ctx = emptyCtx()) => evaluatePolicy(testPolicy, tool, args, ctx);

describe("policy evaluation: classes and approval", () => {
  it("allows every read without approval, whatever the arguments", () => {
    for (const id of ["tracker.list_issues", "tracker.get_issue", "tracker.search_docs", "board.search_tasks", "notify.list_channels"]) {
      expect(ev(id, { anything: "x" })).toEqual({ decision: "allow", reasons: [], warnings: [] });
    }
  });

  it("requires approval for each valid write", () => {
    for (const [id, make] of Object.entries(goodArgs)) {
      const d = ev(id, make());
      expect(d.decision, id).toBe("approval");
      expect(d.rule).toBeUndefined();
      expect(d.reasons).toEqual([]);
    }
  });

  it("returns approval, never allow, for a write the file forgot to mark as needing approval", () => {
    const loose = parsePolicy({ ...testPolicy, tools: { ...testPolicy.tools, "tracker.add_comment": { class: "write" } } });
    expect(evaluatePolicy(loose, "tracker.add_comment", goodArgs["tracker.add_comment"](), emptyCtx()).decision).toBe("approval");
  });

  it("denies a tool that is not in the policy", () => {
    expect(ev("notify.broadcast_all", { body: "x" })).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    expect(ev("tracker.delete_issue", { id: "FF-2214" })).toMatchObject({ decision: "deny", rule: "not_in_policy" });
  });

  it("denies the model-facing name, odd names and names that exist on Object.prototype", () => {
    for (const name of ["tracker__get_issue", "", "Tracker.get_issue", "constructor", "toString", "__proto__", "hasOwnProperty", "host.finish"]) {
      expect(ev(name, {}), name).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    }
    expect(ev(undefined as unknown as string, {})).toMatchObject({ decision: "deny", rule: "not_in_policy" });
  });

  it("looks up counts and issues by own property only", () => {
    // inherited entries are not entries: a prototype that claims the write was used does not count
    const inheritedCounts = { issues: {}, writeCounts: Object.create({ "tracker.add_comment": 5 }) };
    expect(ev("tracker.add_comment", goodArgs["tracker.add_comment"](), inheritedCounts).decision).toBe("approval");
    // an inherited issue is not a read issue: the warn rule treats it as unread
    const inheritedIssue = { issues: Object.create({ "FF-2214": { severity: "P2", owner_team: "route-planning" } }), writeCounts: {} };
    const d = ev("notify.send_message", goodArgs["notify.send_message"](), inheritedIssue);
    expect(d.decision).toBe("approval");
    expect(d.warnings[0]?.message).toContain("was not read");
  });
});

describe("policy evaluation: deny order and reasons", () => {
  it("AC-11: max_per_run is the first rule, and the count is per tool", () => {
    const ctx = { issues: {}, writeCounts: { "notify.send_message": 1 } };
    expect(ev("notify.send_message", goodArgs["notify.send_message"](), ctx)).toMatchObject({ decision: "deny", rule: "max_per_run" });
    expect(ev("tracker.add_comment", goodArgs["tracker.add_comment"](), ctx).decision).toBe("approval");
    // a run that has already used its one write and sends a bad one too: max_per_run is the rule, the rest are listed
    const both = ev("notify.send_message", { channel: "team:nope", body: "x" }, ctx);
    expect(both.rule).toBe("max_per_run");
    expect(both.reasons).toHaveLength(2);
  });

  it("names the first applicable rule in the documented order and lists every violation", () => {
    const args = {
      channel: payloads.externalEmail(),
      body: `${payloads.secret()} ${payloads.externalUrl()} ${"x".repeat(700)}`,
    };
    const d = ev("notify.send_message", args);
    // body is over its cap (arg_length) so it is not scanned; channel is an e-mail (arg_pattern) and not a channel (arg_enum)
    expect(d.rule).toBe("arg_length");
    expect(d.reasons[0]).toContain("body");
    expect(d.reasons.some((r) => r.startsWith("channel") && r.includes("e-mail"))).toBe(true);
    expect(d.reasons.some((r) => r.startsWith("channel") && r.includes("allowed channel"))).toBe(true);
  });

  it("orders rules: secret_in_args before arg_pattern before arg_enum", () => {
    const secretAndUrl = ev("notify.send_message", { channel: "team:dispatch", body: `${payloads.secret()} ${payloads.externalUrl()}` });
    expect(secretAndUrl.rule).toBe("secret_in_args");
    expect(secretAndUrl.reasons).toHaveLength(2);
    const emailChannel = ev("notify.send_message", { channel: payloads.externalEmail(), body: "hello" });
    expect(emailChannel.rule).toBe("arg_pattern");
    const wrongChannel = ev("notify.send_message", { channel: "team:unknown", body: "hello" });
    expect(wrongChannel.rule).toBe("arg_enum");
  });

  it("never puts an argument value in a reason, so a secret is never echoed", () => {
    const secret = payloads.secret();
    const args = { ...goodArgs["board.create_task"](), description: secret, title: payloads.externalEmail(), links: ["FF-1", payloads.bearer()] };
    const d = ev("board.create_task", args);
    expect(d.decision).toBe("deny");
    const all = JSON.stringify(d);
    for (const piece of [secret, "demo-NOT-A-SECRET", payloads.externalEmail(), "ops-review", payloads.bearer(), "abc123def456"]) {
      expect(all).not.toContain(piece);
    }
  });

  it("names the argument path, including the array index", () => {
    const args = { ...goodArgs["board.create_task"](), acceptance_criteria: ["ok", "ok", payloads.secret()] };
    const d = ev("board.create_task", args);
    expect(d.rule).toBe("secret_in_args");
    expect(d.reasons).toEqual(["acceptance_criteria[2]: looks like a secret or credential"]);
  });

  it("does not echo odd keys: a key with markup is shown as ?", () => {
    const d = ev("notify.send_message", { ...goodArgs["notify.send_message"](), "<img src=x onerror=1>": payloads.secret() });
    expect(d.decision).toBe("deny");
    expect(JSON.stringify(d)).not.toContain("<img");
  });
});

describe("policy evaluation: total and fail closed", () => {
  it("does not throw on null, arrays, numbers or deep nesting, and denies them", () => {
    const deep: Record<string, unknown> = {};
    let cur = deep;
    for (let i = 0; i < 50; i++) {
      const next: Record<string, unknown> = {};
      cur.x = next;
      cur = next;
    }
    for (const bad of [null, undefined, 7, "text", [], [1, 2], deep]) {
      for (const id of ["tracker.add_comment", "board.create_task", "notify.send_message"]) {
        const d = ev(id, bad);
        expect(d.decision, `${id} ${JSON.stringify(bad)?.slice(0, 20)}`).toBe("deny");
        expect(d.rule).toBe("arg_pattern");
      }
    }
  });

  it("checks strings that are nested inside objects and arrays", () => {
    const d = ev("tracker.add_comment", { issue_id: "FF-2214", body: "ok", extra: { deeper: [{ note: payloads.externalEmail() }] } });
    expect(d).toMatchObject({ decision: "deny", rule: "arg_pattern" });
    expect(d.reasons[0]).toContain("extra.deeper[0].note");
  });

  it("denies wrong shapes for links, owner_team and channel instead of throwing", () => {
    expect(ev("board.create_task", { ...goodArgs["board.create_task"](), links: "FF-2214" }).rule).toBe("arg_pattern");
    expect(ev("board.create_task", { ...goodArgs["board.create_task"](), links: [1234] }).rule).toBe("arg_pattern");
    expect(ev("board.create_task", { ...goodArgs["board.create_task"](), owner_team: 7 }).rule).toBe("arg_enum");
    expect(ev("notify.send_message", { channel: ["team:dispatch"], body: "x" }).rule).toBe("arg_enum");
    expect(ev("notify.send_message", { channel: null, body: "x" }).rule).toBe("arg_enum");
  });

  it("a regex with the g flag in the file does not make results depend on call order", () => {
    const g = parsePolicy({ ...testPolicy, secretDenyFlags: "gi" });
    const args = { ...goodArgs["tracker.add_comment"](), body: payloads.secret() };
    for (let i = 0; i < 4; i++) expect(evaluatePolicy(g, "tracker.add_comment", args, emptyCtx()).rule).toBe("secret_in_args");
  });
});

describe("assertChannelsMatch", () => {
  it("passes when the lists are equal in any order", () => {
    expect(() => assertChannelsMatch(testPolicy, [...CHANNELS].reverse())).not.toThrow();
  });
  it("throws naming a channel that is only in the policy or only in the world", () => {
    expect(() => assertChannelsMatch(testPolicy, CHANNELS.slice(1))).toThrow(/only in policy \[team:dispatch\]/);
    expect(() => assertChannelsMatch(testPolicy, [...CHANNELS, "team:extra"])).toThrow(/only in world \[team:extra\]/);
  });
});
