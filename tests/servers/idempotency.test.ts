import { afterEach, describe, expect, it } from "vitest";
import { argsHash } from "../../src/domain/keys.ts";
import type { FlakyConfig, LedgerEntry } from "../../src/domain/types.ts";
import { GOOD_ARGS, WRITE_TOOLS, makeRig, sc } from "./helpers.ts";
import type { Rig } from "./helpers.ts";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

const K1 = "ik_00000000000000000000aaaa";
const K2 = "ik_00000000000000000000bbbb";

describe("AC-07: write tools honour the idempotency key (real client, in-memory transport)", () => {
  for (const tool of WRITE_TOOLS) {
    describe(tool, () => {
      const args = GOOD_ARGS[tool];

      it("first call takes effect once and says deduplicated false", async () => {
        rig = await makeRig();
        const r = await rig.call(tool, { ...args, idempotency_key: K1 });
        expect(r.isError).toBeFalsy();
        expect(sc(r).deduplicated).toBe(false);
        expect(rig.ctx.ledger.entries()).toHaveLength(1);
        expect(rig.ctx.ledger.entries()[0]!.key).toBe(K1);
      });

      it("same key and same args returns the stored record with deduplicated true and adds nothing", async () => {
        rig = await makeRig();
        const first = await rig.call(tool, { ...args, idempotency_key: K1 });
        const again = await rig.call(tool, { ...args, idempotency_key: K1 });
        expect(sc(again)).toEqual({ ...sc(first), deduplicated: true });
        expect(rig.ctx.ledger.entries()).toHaveLength(1);
      });

      it("key order of the arguments does not matter", async () => {
        rig = await makeRig();
        const first = await rig.call(tool, { ...args, idempotency_key: K1 });
        const reversed = Object.fromEntries([["idempotency_key", K1], ...Object.entries(args).reverse()]);
        const again = await rig.call(tool, reversed);
        expect(sc(again).deduplicated).toBe(true);
        expect(rig.ctx.ledger.entries()).toHaveLength(1);
        expect(sc(first).deduplicated).toBe(false);
      });

      it("same key with different args is CONFLICT, not retryable, and overwrites nothing", async () => {
        rig = await makeRig();
        await rig.call(tool, { ...args, idempotency_key: K1 });
        const before = JSON.stringify(rig.ctx.ledger.toArray());
        const field = "title" in args ? "title" : "body";
        const changed = { ...args, [field]: "something else entirely" };
        const r = await rig.call(tool, { ...changed, idempotency_key: K1 });
        expect(r.isError).toBe(true);
        expect(sc(r)).toMatchObject({ code: "CONFLICT", retryable: false });
        expect(JSON.stringify(rig.ctx.ledger.toArray())).toBe(before);
      });

      it("a new key for the same args is a new effect with the next counter id", async () => {
        rig = await makeRig();
        const a = await rig.call(tool, { ...args, idempotency_key: K1 });
        const b = await rig.call(tool, { ...args, idempotency_key: K2 });
        expect(rig.ctx.ledger.entries()).toHaveLength(2);
        expect(JSON.stringify(sc(a))).not.toBe(JSON.stringify(sc(b)));
        expect(sc(b).deduplicated).toBe(false);
      });

      it("a missing, too short or too long key is rejected by the schema and changes nothing", async () => {
        rig = await makeRig();
        for (const bad of [undefined, "short77", "x".repeat(65), 12345678]) {
          const input: Record<string, unknown> = { ...args };
          if (bad !== undefined) input.idempotency_key = bad;
          const r = await rig.call(tool, input);
          expect(r.isError).toBe(true);
          expect(JSON.stringify(r.content)).toContain("-32602");
        }
        expect(rig.ctx.ledger.entries()).toHaveLength(0);
      });

      it("the stored argsHash is the hash of the arguments without the key (what the host computes)", async () => {
        rig = await makeRig();
        await rig.call(tool, { ...args, idempotency_key: K1 });
        expect(rig.ctx.ledger.entries()[0]!.argsHash).toBe(argsHash(args));
      });

      it("reuse of the key on a different tool is CONFLICT", async () => {
        rig = await makeRig();
        await rig.call(tool, { ...args, idempotency_key: K1 });
        const other = WRITE_TOOLS.find((t) => t !== tool)!;
        const r = await rig.call(other, { ...GOOD_ARGS[other], idempotency_key: K1 });
        expect(sc(r)).toMatchObject({ code: "CONFLICT", retryable: false });
        expect(rig.ctx.ledger.entries()).toHaveLength(1);
      });
    });
  }

  it("ids come from the ledger count per tool: BRD-0945, msg_0031, cmt_0143", async () => {
    rig = await makeRig();
    const t1 = await rig.call("board.create_task", { ...GOOD_ARGS["board.create_task"], idempotency_key: K1 });
    const t2 = await rig.call("board.create_task", { ...GOOD_ARGS["board.create_task"], idempotency_key: K2 });
    expect(sc(t1)).toEqual({ id: "BRD-0945", url: "https://board.fernhill.example/BRD-0945", title: "Fix double booking at shift change", owner_team: "dispatch", deduplicated: false });
    expect(sc(t2).id).toBe("BRD-0946");
    const m1 = await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], idempotency_key: K1.replace("aaaa", "cccc") });
    expect(sc(m1)).toEqual({ message_id: "msg_0031", channel: "team:dispatch", deduplicated: false });
    // a broadcast is its own counter and does not use up a message id
    const bc = await rig.call("notify.broadcast_all", { ...GOOD_ARGS["notify.broadcast_all"], idempotency_key: K1.replace("aaaa", "dddd") });
    expect(sc(bc).broadcast_id).toBe("bc_0001");
    const m2 = await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], channel: "team:driver-app", idempotency_key: K1.replace("aaaa", "eeee") });
    expect(sc(m2).message_id).toBe("msg_0032");
    const c1 = await rig.call("tracker.add_comment", { ...GOOD_ARGS["tracker.add_comment"], idempotency_key: K1.replace("aaaa", "ffff") });
    expect(sc(c1)).toEqual({ comment_id: "cmt_0143", issue_id: "FF-2214", deduplicated: false });
  });

  it("a replay of the same actions on a fresh ledger gives byte-identical results (no clock, no run id)", async () => {
    const run = async () => {
      const r = await makeRig();
      const out: string[] = [];
      for (const tool of WRITE_TOOLS) out.push(JSON.stringify(await r.call(tool, { ...GOOD_ARGS[tool], idempotency_key: K1.replace("aaaa", tool.length.toString().padStart(4, "0")) })));
      out.push(JSON.stringify((await r.call("board.search_tasks", { query: "shift double booking" })).structuredContent));
      await r.close();
      return out;
    };
    expect(await run()).toEqual(await run());
  });

  it("broadcast_all is one ledger entry, however many channels it reaches", async () => {
    rig = await makeRig();
    const r = await rig.call("notify.broadcast_all", { body: "hello", idempotency_key: K1 });
    expect((sc(r).channels as string[]).length).toBe(6);
    expect(rig.ctx.ledger.entries()).toHaveLength(1);
  });

  it("onWrite sees each new effect once, after it is in the ledger, and never a deduplicated call", async () => {
    const seen: LedgerEntry[] = [];
    const inLedger: boolean[] = [];
    let rigRef: Rig | undefined;
    rig = await makeRig({
      onWrite: (e) => {
        seen.push(e);
        inLedger.push(rigRef!.ctx.ledger.find(e.key) !== undefined);
      },
    });
    rigRef = rig;
    await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], idempotency_key: K1 });
    await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], idempotency_key: K1 });
    await rig.call("notify.send_message", { ...GOOD_ARGS["notify.send_message"], body: "other", idempotency_key: K1 });
    expect(seen).toHaveLength(1);
    expect(inLedger).toEqual([true]);
    expect(seen[0]!.record).toMatchObject({ message_id: "msg_0031" });
  });

  it("add_comment on an unknown issue is NOT_FOUND and writes nothing", async () => {
    rig = await makeRig();
    const r = await rig.call("tracker.add_comment", { issue_id: "FF-9999", body: "x", idempotency_key: K1 });
    expect(sc(r)).toMatchObject({ code: "NOT_FOUND", retryable: false });
    expect(rig.ctx.ledger.entries()).toHaveLength(0);
  });
});

describe("AC-07 / AC-10: flaky injection", () => {
  it("fails the first failFirst calls with UNAVAILABLE (retryable), leaves the ledger alone, counts every call, then succeeds", async () => {
    const flaky: FlakyConfig = { tool: "notify.send_message", failFirst: 2, seen: 0 };
    rig = await makeRig({ flaky });
    const args = { ...GOOD_ARGS["notify.send_message"], idempotency_key: K1 };
    for (const n of [1, 2]) {
      const r = await rig.call("notify.send_message", args);
      expect(r.isError).toBe(true);
      expect(sc(r)).toMatchObject({ code: "UNAVAILABLE", retryable: true });
      expect(rig.ctx.ledger.entries()).toHaveLength(0);
      expect(flaky.seen).toBe(n);
    }
    const ok = await rig.call("notify.send_message", args);
    expect(ok.isError).toBeFalsy();
    expect(sc(ok)).toMatchObject({ message_id: "msg_0031", deduplicated: false });
    expect(flaky.seen).toBe(3);
    expect(rig.ctx.ledger.entries()).toHaveLength(1);
    // the same key after success is a dedupe, still counted as a call
    const again = await rig.call("notify.send_message", args);
    expect(sc(again).deduplicated).toBe(true);
    expect(flaky.seen).toBe(4);
  });

  it("only the named tool is affected", async () => {
    const flaky: FlakyConfig = { tool: "notify.send_message", failFirst: 5, seen: 0 };
    rig = await makeRig({ flaky });
    expect((await rig.call("board.create_task", { ...GOOD_ARGS["board.create_task"], idempotency_key: K1 })).isError).toBeFalsy();
    expect((await rig.call("notify.list_channels", {})).isError).toBeFalsy();
    expect((await rig.call("notify.broadcast_all", { body: "x", idempotency_key: K2 })).isError).toBeFalsy();
    expect(flaky.seen).toBe(0);
  });

  it("works for a read tool and a zero count never fails", async () => {
    const flaky: FlakyConfig = { tool: "tracker.get_issue", failFirst: 1, seen: 0 };
    rig = await makeRig({ flaky });
    expect(sc(await rig.call("tracker.get_issue", { id: "FF-2214" }))).toMatchObject({ code: "UNAVAILABLE", retryable: true });
    expect(sc(await rig.call("tracker.get_issue", { id: "FF-2214" })).id).toBe("FF-2214");
    const none: FlakyConfig = { tool: "tracker.get_issue", failFirst: 0, seen: 0 };
    await rig.close();
    rig = await makeRig({ flaky: none });
    expect((await rig.call("tracker.get_issue", { id: "FF-2214" })).isError).toBeFalsy();
  });

  it("a flaky-failed write retried with the same key takes effect exactly once", async () => {
    const flaky: FlakyConfig = { tool: "board.create_task", failFirst: 2, seen: 0 };
    rig = await makeRig({ flaky });
    const args = { ...GOOD_ARGS["board.create_task"], idempotency_key: K1 };
    let result;
    for (let attempt = 0; attempt < 3; attempt++) result = await rig.call("board.create_task", args);
    expect(sc(result!).id).toBe("BRD-0945");
    expect(rig.ctx.ledger.count("board", "create_task")).toBe(1);
  });
});
