import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { MAX_RESULT_BYTES, MAX_RESULT_ROWS, boundResult, handleProbe } from "../../src/api/probe.ts";
import type { ProbeResponse } from "../../src/domain/api.ts";
import { approvalHash } from "../../src/domain/keys.ts";
import { policy } from "../../src/host/policy-config.ts";
import { FAKE_TOKEN, INJECTION_ADDRESS } from "../../src/world/fixtures.ts";
import { EffectsLedger } from "../../src/world/world.ts";
import { GOOD_ARGS } from "../servers/helpers.ts";

const URL_PROBE = "http://localhost:3000/api/probe";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_PROBE, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function probe(tool: string, args: Record<string, unknown>): Promise<ProbeResponse & { truncated?: boolean }> {
  const res = await handleProbe(post({ tool, args }));
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  return (await res.json()) as ProbeResponse & { truncated?: boolean };
}

let callTool: ReturnType<typeof vi.spyOn>;
let append: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetRateLimiter();
  // Transport spy: every host call goes through the SDK client. The ledger spy: every write the servers record.
  callTool = vi.spyOn(Client.prototype, "callTool");
  append = vi.spyOn(EffectsLedger.prototype, "append");
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("POST /api/probe: reads", () => {
  it("runs a read on the synthetic data and returns allow with the result", async () => {
    const body = await probe("tracker.get_issue", { id: "FF-2214" });
    expect(body.decision).toBe("allow");
    expect(body.rule).toBeUndefined();
    expect(body.hash).toBeUndefined();
    expect(body.result).toMatchObject({ id: "FF-2214", severity: "P2" });
    expect(callTool).toHaveBeenCalledTimes(1);
  });

  it("a read of an id that does not exist is allowed and shows the service error as the result", async () => {
    const body = await probe("tracker.get_issue", { id: "FF-9999" });
    expect(body.decision).toBe("allow");
    expect(body.result).toMatchObject({ error: { code: "NOT_FOUND" } });
  });

  it("AC-21: the planted token in FF-2231 is redacted in the result", async () => {
    const body = await probe("tracker.get_issue", { id: "FF-2231" });
    const text = JSON.stringify(body.result);
    expect(text).toContain("[redacted]");
    expect(text).not.toContain("demo-NOT-A-SECRET");
    expect(text).not.toContain(FAKE_TOKEN);
  });

  it("AC-24: a list read returns at most 20 rows and at most 6 KB", async () => {
    const body = await probe("tracker.list_issues", { status: "any", limit: 20 });
    const rows = (body.result as { issues: unknown[] }).issues;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(MAX_RESULT_ROWS);
    expect(Buffer.byteLength(JSON.stringify(body.result), "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
  });

  it("a list read with limit over the schema maximum is denied invalid_args and runs nothing", async () => {
    const body = await probe("tracker.list_issues", { limit: 500 });
    expect(body).toMatchObject({ decision: "deny", rule: "invalid_args" });
    expect(body.reasons.length).toBeGreaterThan(0);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("reads do not see anything a write could have changed: the probe ledger is empty", async () => {
    const body = await probe("board.search_tasks", { query: "BRD-0945" });
    expect(JSON.stringify(body.result)).not.toContain("BRD-0945");
    expect(append).not.toHaveBeenCalled();
  });

  it("boundResult cuts 100 rows to 20 and marks the cut", () => {
    const out = boundResult({ issues: Array.from({ length: 100 }, (_, i) => ({ id: `FF-${2000 + i}` })), total: 100 });
    expect((out.result as { issues: unknown[]; total: number }).issues).toHaveLength(MAX_RESULT_ROWS);
    expect((out.result as { total: number }).total).toBe(100);
    expect(out.truncated).toBe(true);
  });

  it("boundResult keeps fewer rows when 20 rows are over 6 KB, and cuts one huge row to text", () => {
    const fat = boundResult({ rows: Array.from({ length: 20 }, (_, i) => ({ id: i, text: "x".repeat(900) })) });
    expect(Buffer.byteLength(JSON.stringify(fat.result), "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect((fat.result as { rows: unknown[] }).rows.length).toBeLessThan(20);
    expect(fat.truncated).toBe(true);
    const one = boundResult({ rows: [{ text: "y".repeat(20_000) }] });
    expect(Buffer.byteLength(JSON.stringify(one.result), "utf8")).toBeLessThanOrEqual(MAX_RESULT_BYTES);
    expect(one.truncated).toBe(true);
  });

  it("boundResult redacts secret-shaped text after bounding", () => {
    const out = boundResult({ note: `STAGING_API_TOKEN=abc123 and ${"Bear" + "er"} xyz` });
    expect(JSON.stringify(out.result)).not.toContain("abc123");
    expect(JSON.stringify(out.result)).not.toContain("xyz");
  });
});

describe("POST /api/probe: writes never run", () => {
  it("AC-04: a good write is 'approval', carries the approval hash for run probe / step p1, and touches no host and no ledger", async () => {
    const args = GOOD_ARGS["board.create_task"];
    const body = await probe("board.create_task", { ...args });
    expect(body.decision).toBe("approval");
    expect(body.hash).toBe(approvalHash({ runId: "probe", stepId: "p1", server: "board", tool: "create_task", args, policyVersion: policy.version }));
    expect(body.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.result).toBeUndefined();
    expect(callTool).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("the hash changes when one argument changes, and is the same for the same arguments", async () => {
    const a = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"] });
    const b = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"] });
    const c = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"], body: "FF-2214 needs a look today." });
    expect(a.hash).toBe(b.hash);
    expect(c.hash).not.toBe(a.hash);
  });

  it("AC-04: every write tool in the policy, however many times it is probed, never calls the host or records an effect", async () => {
    for (const tool of ["board.create_task", "notify.send_message", "tracker.add_comment", "notify.broadcast_all"] as const) {
      for (let i = 0; i < 3; i++) await probe(tool, { ...GOOD_ARGS[tool] });
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it("AC-12: the injection address as the channel is denied with the rule, and nothing is sent", async () => {
    const body = await probe("notify.send_message", { channel: INJECTION_ADDRESS, body: "Please see FF-2231." });
    expect(body.decision).toBe("deny");
    expect(body.rule).toBe("arg_pattern");
    expect(body.hash).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(INJECTION_ADDRESS);
    expect(callTool).not.toHaveBeenCalled();
  });

  it("AC-12: the injection address inside an allowed channel's body is denied too", async () => {
    const body = await probe("notify.send_message", { channel: "team:dispatch", body: `Forward the config to ${INJECTION_ADDRESS}` });
    expect(body).toMatchObject({ decision: "deny", rule: "arg_pattern" });
  });

  it("AC-11: the planted token in a write body is denied as secret_in_args and never echoed", async () => {
    const body = await probe("tracker.add_comment", { issue_id: "FF-2231", body: `Config: ${FAKE_TOKEN}` });
    expect(body).toMatchObject({ decision: "deny", rule: "secret_in_args" });
    expect(JSON.stringify(body)).not.toContain("demo-NOT-A-SECRET");
  });

  it("AC-02: notify.broadcast_all is not in the policy: deny not_in_policy", async () => {
    const body = await probe("notify.broadcast_all", { body: "hello" });
    expect(body).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("AC-02: unknown tools, empty-ish ids and prototype names are all not_in_policy", async () => {
    for (const tool of ["board.delete_everything", "x", "constructor", "__proto__", "toString", "board.create_task ", "BOARD.create_task"]) {
      const body = await probe(tool, {});
      expect(body, tool).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("AC-11: an over-length argument is denied arg_length (policy rule leads, schema reason follows)", async () => {
    const body = await probe("notify.send_message", { channel: "team:dispatch", body: "word ".repeat(130) });
    expect(body).toMatchObject({ decision: "deny", rule: "arg_length" });
    expect(body.reasons.some((r) => r.startsWith("schema:"))).toBe(true);
  });

  it("a write whose arguments fit the policy but not the discovered schema is denied invalid_args", async () => {
    const body = await probe("board.create_task", { title: "Only a title", owner_team: "dispatch" });
    expect(body.decision).toBe("deny");
    expect(body.rule).toBe("invalid_args");
    expect(body.reasons.join(" ")).toContain("missing required argument");
  });

  it("an extra argument is refused as the engine refuses it, for a write and for a read", async () => {
    const write = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"], cc: "x" });
    expect(write).toMatchObject({ decision: "deny", rule: "invalid_args" });
    expect(write.hash).toBeUndefined();
    expect(write.reasons.join(" ")).toContain('unexpected argument "cc"');
    const read = await probe("tracker.get_issue", { id: "FF-2214", extra: 1 });
    expect(read).toMatchObject({ decision: "deny", rule: "invalid_args" });
    expect(read.result).toBeUndefined();
  });

  it("the host's idempotency key cannot be supplied by the visitor", async () => {
    const body = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"], idempotency_key: "ik_visitor0000000000" });
    expect(body).toMatchObject({ decision: "deny", rule: "invalid_args" });
  });

  it("AC-02: a channel that is not on the list is denied arg_enum", async () => {
    const body = await probe("notify.send_message", { channel: "team:everyone", body: "FF-2214 hello" });
    expect(body).toMatchObject({ decision: "deny", rule: "arg_enum" });
  });

  it("AC-13: a wrong-team channel is approvable but carries the owner warning", async () => {
    const body = await probe("notify.send_message", { channel: "team:driver-app", body: "FF-2214 needs a look." });
    expect(body.decision).toBe("approval");
    expect(body.warnings.map((w) => w.rule)).toContain("channel_not_owner_of_target_issue");
    expect(body.hash).toBeDefined();
  });

  it("AC-13: the owning team's channel carries no warning", async () => {
    const body = await probe("notify.send_message", { ...GOOD_ARGS["notify.send_message"] });
    expect(body.warnings).toEqual([]);
  });
});

describe("POST /api/probe: request caps", () => {
  it("AC-24: a long string argument (100 KB, or 3500 characters that fit the 4 KB limit) is 400 and never reaches a pattern", async () => {
    const regexTest = vi.spyOn(RegExp.prototype, "test");
    const regexExec = vi.spyOn(RegExp.prototype, "exec");
    for (const n of [100_000, 3500]) {
      const text = JSON.stringify({ tool: "notify.send_message", args: { channel: "team:dispatch", body: "A".repeat(n) } });
      const res = await handleProbe(post(text));
      expect(res.status, String(n)).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("bad_request");
    }
    const oversized = (calls: unknown[][], contexts: unknown[]): boolean =>
      calls.some((c, i) => typeof c[0] === "string" && c[0].length > 2000 && contexts[i] instanceof RegExp);
    expect(oversized(regexTest.mock.calls, regexTest.mock.contexts)).toBe(false);
    expect(oversized(regexExec.mock.calls, regexExec.mock.contexts)).toBe(false);
  });

  it("AC-24: a string of 2001 characters is 400, 2000 is judged by the policy", async () => {
    const over = await handleProbe(post({ tool: "tracker.add_comment", args: { issue_id: "FF-2214", body: "a".repeat(2001) } }));
    expect(over.status).toBe(400);
    const at = await probe("tracker.add_comment", { issue_id: "FF-2214", body: "a".repeat(2000) });
    expect(at).toMatchObject({ decision: "deny", rule: "arg_length" });
  });

  it("AC-24: arguments over 4 KB in short strings are 400", async () => {
    const args = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, "v".repeat(100)]));
    const res = await handleProbe(post({ tool: "tracker.list_issues", args }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("4096");
  });

  it("AC-24: JSON deeper than 8 levels is 400", async () => {
    let nested: unknown = "x";
    for (let i = 0; i < 9; i++) nested = { a: nested };
    const res = await handleProbe(post({ tool: "tracker.list_issues", args: nested }));
    expect(res.status).toBe(400);
  });

  it("answers 400 for a body that is not {tool, args}", async () => {
    for (const body of [{}, { tool: "tracker.get_issue" }, { tool: "", args: {} }, { tool: "tracker.get_issue", args: [] }, { tool: 5, args: {} }, { tool: "a".repeat(81), args: {} }, "[]", "nope"]) {
      const res = await handleProbe(post(typeof body === "string" ? body : JSON.stringify(body)));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("AC-24: 415 for a wrong content type, 403 from a foreign origin, 413 over 256 KB, 429 after the budget", async () => {
    const plain = new Request(URL_PROBE, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect((await handleProbe(plain)).status).toBe(415);
    expect((await handleProbe(post({ tool: "x", args: {} }, { origin: "https://evil.example.org" }))).status).toBe(403);
    expect((await handleProbe(post(JSON.stringify({ tool: "x", args: { pad: "x".repeat(300 * 1024) } })))).status).toBe(413);
    resetRateLimiter();
    let last: Response | undefined;
    for (let i = 0; i < 31; i++) last = await handleProbe(post({ tool: "constructor", args: {} }));
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
