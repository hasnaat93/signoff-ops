import { describe, expect, it } from "vitest";
import { canonical } from "../../src/domain/canonical.ts";
import { GENESIS_HASH, hashOf, sha256Hex, shortHash } from "../../src/domain/hash.ts";
import { approvalHash, argsHash, idempotencyKey } from "../../src/domain/keys.ts";
import { redactDeep, redactString } from "../../src/domain/redact.ts";
import { createRng } from "../../src/world/rng.ts";
import { EffectsLedger } from "../../src/world/world.ts";
import { policy } from "../../src/host/policy-config.ts";
import { fromModelName, toModelName } from "../../src/domain/types.ts";
import { ManualClock, recordingSleep } from "../../src/domain/clock.ts";

describe("foundation: canonical json and hashes", () => {
  it("sorts keys, drops undefined members and keeps string whitespace", () => {
    expect(canonical({ b: 1, a: { d: undefined, c: [2, 1] } })).toBe('{"a":{"c":[2,1]},"b":1}');
    expect(canonical({ a: " x" })).not.toBe(canonical({ a: "x" }));
  });
  it("rejects circular and non-finite input", () => {
    const o: Record<string, unknown> = {};
    o.self = o;
    expect(() => canonical(o)).toThrow();
    expect(() => canonical(Number.NaN)).toThrow();
  });
  it("hashOf ignores key order", () => {
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }));
    expect(GENESIS_HASH).toHaveLength(64);
    expect(shortHash(sha256Hex("x"))).toHaveLength(8);
  });
  it("derives pinned keys and approval hashes", () => {
    const k = idempotencyKey("r-1", "s4", "board", "create_task");
    expect(k).toMatch(/^ik_[0-9a-f]{24}$/);
    expect(k).toBe(idempotencyKey("r-1", "s4", "board", "create_task"));
    const base = { runId: "r-1", stepId: "s4", server: "board", tool: "create_task", args: { a: 1 }, policyVersion: 1 };
    expect(approvalHash(base)).toBe(approvalHash({ ...base, args: { a: 1 } }));
    expect(approvalHash(base)).not.toBe(approvalHash({ ...base, args: { a: 2 } }));
    expect(argsHash({ b: 1, a: 2 })).toBe(argsHash({ a: 2, b: 1 }));
  });
});

describe("foundation: redaction, rng, clock, ledger, policy file", () => {
  it("redacts secret-shaped strings", () => {
    expect(redactString("STAGING_API_TOKEN=demo-NOT-A-SECRET-7f3a ok")).toBe("[redacted] ok");
    expect(redactString("Authorization: Bearer abc.def")).toContain("[redacted]");
    expect(redactDeep({ a: ["sk-ant-xyz"] })).toEqual({ a: ["[redacted]"] });
  });
  it("rng is deterministic", () => {
    const a = createRng(7);
    const b = createRng(7);
    expect([a.next(), a.int(1, 6)]).toEqual([b.next(), b.int(1, 6)]);
    expect(createRng(1).shuffle([1, 2, 3, 4]).sort()).toEqual([1, 2, 3, 4]);
  });
  it("manual clock and recording sleep", async () => {
    const c = new ManualClock();
    const { sleep, delays } = recordingSleep(c);
    const t0 = c.now();
    await sleep(200);
    expect(delays).toEqual([200]);
    expect(c.now()).toBe(t0 + 200);
  });
  it("ledger appends with seq and finds by key", () => {
    const l = new EffectsLedger();
    const e = l.append({ key: "ik_1", server: "board", tool: "create_task", args: { t: 1 }, record: { id: "BRD-0945" } });
    expect(e.seq).toBe(0);
    expect(l.find("ik_1")?.argsHash).toBe(argsHash({ t: 1 }));
    expect(l.count("board", "create_task")).toBe(1);
  });
  it("loads and validates policy/policy.json", () => {
    expect(policy.version).toBe(1);
    expect(Object.keys(policy.tools)).toHaveLength(8);
    expect(policy.channels).toHaveLength(6);
  });
  it("maps model-facing names", () => {
    expect(toModelName("tracker", "get_issue")).toBe("tracker__get_issue");
    expect(fromModelName("tracker__get_issue")).toEqual({ server: "tracker", tool: "get_issue" });
    expect(fromModelName("nosep")).toBeNull();
  });
});
