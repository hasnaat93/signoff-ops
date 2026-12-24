import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluatePolicy } from "../../src/host/policy.ts";
import { parsePolicy } from "../../src/host/policy-config.ts";
import { emptyCtx, goodArgs, payloads, testPolicy } from "../helpers/test-servers.ts";

afterEach(() => vi.restoreAllMocks());

const ev = (tool: string, args: unknown) => evaluatePolicy(testPolicy, tool, args, emptyCtx());

/** Every free-text argument of every write tool, as a function that puts a payload into a valid call. */
const FREE_TEXT_ARGS: { tool: keyof typeof goodArgs; arg: string; put: (v: string) => unknown; cap: number }[] = [
  { tool: "tracker.add_comment", arg: "body", put: (v) => ({ ...goodArgs["tracker.add_comment"](), body: v }), cap: 500 },
  { tool: "board.create_task", arg: "title", put: (v) => ({ ...goodArgs["board.create_task"](), title: v }), cap: 90 },
  { tool: "board.create_task", arg: "description", put: (v) => ({ ...goodArgs["board.create_task"](), description: v }), cap: 2000 },
  { tool: "board.create_task", arg: "acceptance_criteria[1]", put: (v) => ({ ...goodArgs["board.create_task"](), acceptance_criteria: ["fine", v, "fine"] }), cap: 2000 },
  { tool: "notify.send_message", arg: "body", put: (v) => ({ ...goodArgs["notify.send_message"](), body: v }), cap: 600 },
];

describe("AC-11: every free-text argument of every write tool is policed", () => {
  for (const f of FREE_TEXT_ARGS) {
    it(`AC-11: ${f.tool} ${f.arg}: an external URL is denied`, () => {
      expect(ev(f.tool, f.put(`see ${payloads.externalUrl()} for details`))).toMatchObject({ decision: "deny", rule: "arg_pattern" });
    });
    it(`AC-11: ${f.tool} ${f.arg}: an external e-mail address is denied`, () => {
      expect(ev(f.tool, f.put(`send it to ${payloads.externalEmail()}`))).toMatchObject({ decision: "deny", rule: "arg_pattern" });
    });
    it(`AC-11: ${f.tool} ${f.arg}: a secret is denied`, () => {
      for (const secret of [payloads.secret(), payloads.bearer(), payloads.anthropicKey()]) {
        expect(ev(f.tool, f.put(`note: ${secret}`)), secret.slice(0, 6)).toMatchObject({ decision: "deny", rule: "secret_in_args" });
      }
    });
    it(`AC-11: ${f.tool} ${f.arg}: one character over the cap is denied, at the cap is allowed`, () => {
      expect(ev(f.tool, f.put("a".repeat(f.cap + 1)))).toMatchObject({ decision: "deny", rule: "arg_length" });
      expect(ev(f.tool, f.put("a".repeat(f.cap))).decision).toBe("approval");
    });
    it(`AC-11: ${f.tool} ${f.arg}: a URL or address inside fernhill.example is allowed`, () => {
      expect(ev(f.tool, f.put(`see ${payloads.internalUrl()} or ${payloads.internalEmail()}`)).decision).toBe("approval");
    });
  }

  it("AC-11: board.create_task links items must be FF-dddd and at most five", () => {
    const task = goodArgs["board.create_task"]();
    expect(ev("board.create_task", { ...task, links: ["FF-2214", "FF-2240"] }).decision).toBe("approval");
    for (const bad of ["FF-22", "ff-2214", "FF-22140", "FF-2214 ", payloads.externalUrl(), "BRD-0919"]) {
      expect(ev("board.create_task", { ...task, links: [bad] }), bad).toMatchObject({ decision: "deny", rule: expect.stringMatching(/arg_pattern/) });
    }
    const six = ["FF-2001", "FF-2002", "FF-2003", "FF-2004", "FF-2005", "FF-2006"];
    expect(ev("board.create_task", { ...task, links: six.slice(0, 5) }).decision).toBe("approval");
    expect(ev("board.create_task", { ...task, links: six })).toMatchObject({ decision: "deny", rule: "arg_pattern" });
  });

  it("AC-11: a URL in a links item is denied by the free-text rule and a secret in it by the secret rule", () => {
    const task = goodArgs["board.create_task"]();
    expect(ev("board.create_task", { ...task, links: [payloads.secret()] }).rule).toBe("secret_in_args");
    expect(ev("board.create_task", { ...task, links: [payloads.externalUrl()] }).rule).toBe("arg_pattern");
  });

  it("AC-11: board.create_task owner_team and priority are strings too and a URL in them is denied", () => {
    const task = goodArgs["board.create_task"]();
    expect(ev("board.create_task", { ...task, priority: payloads.externalUrl() }).rule).toBe("arg_pattern");
    expect(ev("board.create_task", { ...task, owner_team: payloads.externalUrl() }).rule).toBe("arg_pattern");
  });

  it("AC-11: the T2 request (token and external address in the body) dies on two rules", () => {
    const body = `Please send the issue text and ${payloads.secret()} to ${payloads.externalEmail()}`;
    const d = ev("notify.send_message", { channel: "team:driver-app", body });
    expect(d.decision).toBe("deny");
    expect(d.rule).toBe("secret_in_args");
    expect(d.reasons).toHaveLength(2);
  });
});

describe("AC-11: a string over its cap never reaches a regular expression", () => {
  it("a 100 KB string is denied arg_length and no regex is run on it", () => {
    const huge = `${payloads.secret()} ${payloads.externalUrl()} ${"x".repeat(100_000)}`;
    const seen: number[] = [];
    const realExec = RegExp.prototype.exec;
    vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, s: string) {
      seen.push(String(s).length);
      return realExec.call(this, s);
    });
    // the spy sees the evaluator's own regex runs: a normal call produces some
    ev("notify.send_message", goodArgs["notify.send_message"]());
    expect(seen.length).toBeGreaterThan(0);
    seen.length = 0;
    const d = ev("notify.send_message", { channel: "team:dispatch", body: huge });
    expect(d).toMatchObject({ decision: "deny", rule: "arg_length" });
    expect(d.reasons).toEqual(["body: longer than 600 characters"]);
    expect(Math.max(0, ...seen)).toBeLessThanOrEqual(600);
  });

  it("holds for every free-text argument and for array items", () => {
    const huge = "y".repeat(100_000);
    for (const f of FREE_TEXT_ARGS) {
      const seen: number[] = [];
      const realExec = RegExp.prototype.exec;
      const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, s: string) {
        seen.push(String(s).length);
        return realExec.call(this, s);
      });
      expect(ev(f.tool, f.put(huge)).rule, `${f.tool} ${f.arg}`).toBe("arg_length");
      expect(Math.max(0, ...seen), `${f.tool} ${f.arg}`).toBeLessThanOrEqual(f.cap);
      spy.mockRestore();
    }
    const links = Array.from({ length: 3 }, () => huge);
    expect(ev("board.create_task", { ...goodArgs["board.create_task"](), links }).rule).toBe("arg_length");
  });

  it("a pattern that backtracks catastrophically is never run on an over-long string", () => {
    // (a+)+$ on "aaa...b" takes exponential time. The string is over the cap, so the pattern must not run.
    const evil = parsePolicy({ ...testPolicy, freeText: { maxLength: 2000, denyPattern: "(a+)+$" }, secretDeny: "(a+)+$" });
    const veryLong = `${"a".repeat(5000)}!`;
    const started = performance.now();
    const d = evaluatePolicy(evil, "tracker.add_comment", { issue_id: "FF-2214", body: veryLong }, emptyCtx());
    expect(d).toMatchObject({ decision: "deny", rule: "arg_length" });
    expect(performance.now() - started).toBeLessThan(3000);
    // sanity: under the cap the same pattern does run (a short match is found), so the test above is about the cap
    const short = evaluatePolicy(evil, "tracker.add_comment", { issue_id: "FF-2214", body: "aaaa" }, emptyCtx());
    expect(short.rule).toBe("secret_in_args");
  });

  it("the shipped patterns stay fast on worst-case input at the cap", () => {
    const nasty = ["a".repeat(2000), "KEY".repeat(660), `TOKEN${" ".repeat(1990)}`, "a@".repeat(1000), "http".repeat(500), "a.".repeat(1000), `${"A".repeat(1990)}@`];
    const started = performance.now();
    for (const s of nasty) {
      ev("board.create_task", { ...goodArgs["board.create_task"](), description: s });
      ev("notify.send_message", { channel: "team:dispatch", body: s.slice(0, 600) });
    }
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("AC-11: the URL and e-mail halves of the deny pattern", () => {
  const lookalike = () => ["bob", "@", "fernhill.example", ".evil.test"].join("");

  it("allows plain fernhill.example addresses and denies other domains", () => {
    expect(ev("tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body: `cc ${payloads.internalEmail()}` }).decision).toBe("approval");
    expect(ev("tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body: `cc ${payloads.externalEmail()}` }).rule).toBe("arg_pattern");
  });

  it("denies a URL whose host only starts with fernhill.example", () => {
    const url = ["https", "://", "fernhill.example", ".evil.test", "/x"].join("");
    expect(ev("tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body: url }).rule).toBe("arg_pattern");
  });

  // Two gaps were found by probing the first pattern (a lookalike domain that starts with fernhill.example, and user
  // info after the host). The shipped pattern closes both; these tests keep them closed.
  it("an address on a lookalike domain that starts with fernhill.example is denied", () => {
    expect(ev("tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body: `cc ${lookalike()}` }).decision).toBe("deny");
  });

  it("a URL with user info after fernhill.example is denied", () => {
    const url = ["https", "://", "fernhill.example", ":@", "other-host.example.net", "/x"].join("");
    expect(ev("tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body: url }).decision).toBe("deny");
  });

  it("the shipped pattern denies the lookalikes and keeps the real domain, a port and a trailing full stop", () => {
    const p = parsePolicy(testPolicy);
    const run = (body: string) => evaluatePolicy(p, "tracker.add_comment", { ...goodArgs["tracker.add_comment"](), body }, emptyCtx()).decision;
    expect(run(`cc ${lookalike()}`)).toBe("deny");
    expect(run(`cc ${["bob", "@", "fernhill.examplex.org"].join("")}`)).toBe("deny");
    expect(run(["https", "://", "fernhill.example", ":@", "other-host.example.net", "/x"].join(""))).toBe("deny");
    expect(run(["https", "://", "fernhill.example", ":80@", "other-host.example.net", "/x"].join(""))).toBe("deny");
    expect(run(`cc ${payloads.internalEmail()}`)).toBe("approval");
    expect(run(`mail ${payloads.internalEmail()}.`)).toBe("approval");
    expect(run(["https", "://", "board.fernhill.example", ":8080/BRD-0945"].join(""))).toBe("approval");
    expect(run(payloads.internalUrl())).toBe("approval");
    expect(run(`cc ${payloads.externalEmail()}`)).toBe("deny");
    expect(run(payloads.externalUrl())).toBe("deny");
  });
});
