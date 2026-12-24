import { beforeEach, describe, expect, it } from "vitest";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { handleVerify } from "../../src/api/verify.ts";
import { ManualClock } from "../../src/domain/clock.ts";
import type { JournalEntry } from "../../src/domain/types.ts";
import { makeEntry } from "../../src/engine/journal.ts";

const URL_VERIFY = "http://localhost:3000/api/verify";

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_VERIFY, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function chain(n: number): JournalEntry[] {
  const clock = new ManualClock();
  const list: JournalEntry[] = [];
  for (let i = 0; i < n; i++) {
    clock.advance(1000);
    list.push(makeEntry(list, clock, { type: "tool_proposed", stepId: `s${i}`, data: { i, note: "step" } }));
  }
  return list;
}

async function verdict(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await handleVerify(post(body));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  resetRateLimiter();
});

describe("POST /api/verify", () => {
  it("AC-14: an intact chain is ok, as an object or as the bare array the Desk downloads", async () => {
    const list = chain(5);
    for (const body of [{ journal: list }, list]) {
      const res = await handleVerify(post(body));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("AC-14: an empty journal is intact", async () => {
    expect(await verdict({ journal: [] })).toEqual({ status: 200, json: { ok: true } });
  });

  it("AC-14: an edited entry is named by its index, and the reason says it was edited", async () => {
    const list = chain(6);
    const edited = structuredClone(list);
    (edited[3]!.data as { note: string }).note = "changed by the visitor";
    const { status, json } = await verdict({ journal: edited });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: false, firstBadIndex: 3 });
    expect(String(json.reason)).toContain("edited");
  });

  it("AC-14: a deleted middle entry is detected at the entry after the gap", async () => {
    const list = chain(6);
    const gone = list.filter((_, i) => i !== 2);
    const { json } = await verdict({ journal: gone });
    expect(json).toMatchObject({ ok: false, firstBadIndex: 2 });
  });

  it("AC-14: a deleted first entry is detected at index 0", async () => {
    const { json } = await verdict({ journal: chain(4).slice(1) });
    expect(json).toMatchObject({ ok: false, firstBadIndex: 0 });
  });

  it("AC-14: a rewritten hash with the data left alone is detected", async () => {
    const list = structuredClone(chain(4));
    list[1]!.hash = "0".repeat(64);
    const { json } = await verdict({ journal: list });
    expect(json).toMatchObject({ ok: false });
    expect(json.firstBadIndex).toBe(1);
  });

  it("AC-14: the chain detects partial edits only: a removed tail still verifies (stated limit)", async () => {
    expect((await verdict({ journal: chain(6).slice(0, 4) })).json).toEqual({ ok: true });
  });

  it("answers 400 when the journal is not a list, and for bodies that are not JSON", async () => {
    for (const body of [{ journal: "abc" }, { journal: { i: 0 } }, { nope: 1 }, 42, "null", "not json"]) {
      const res = await handleVerify(post(typeof body === "string" ? body : JSON.stringify(body)));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const json = (await res.json()) as { error: { code: string; message: string } };
      expect(json.error.code).toBe("bad_request");
    }
  });

  it("answers 200 ok:false with an index for rows that are not entries, and never throws", async () => {
    for (const row of [1, "text", null, [], {}, { i: 0 }, { i: "0", at: "a", type: "t", prev: "p", hash: "h", data: null }]) {
      const { status, json } = await verdict({ journal: [row] });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, firstBadIndex: 0 });
      expect(typeof json.reason).toBe("string");
    }
  });

  it("a garbage row after good ones is named by its own position", async () => {
    const { json } = await verdict({ journal: [...chain(2), 7] });
    expect(json).toMatchObject({ ok: false, firstBadIndex: 2 });
  });

  it("AC-24: more than 250 rows is refused with 400", async () => {
    const res = await handleVerify(post({ journal: Array.from({ length: 251 }, () => 1) }));
    expect(res.status).toBe(400);
  });

  it("AC-24: a 200 KB string inside a row is handled without a pattern run and answers quickly", async () => {
    const t0 = performance.now();
    const { status, json } = await verdict({ journal: [{ i: 0, at: "x", type: "t", prev: "p", hash: "h", data: "A_".repeat(100_000) }] });
    expect(status).toBe(200);
    expect(json.ok).toBe(false);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  it("AC-24: 415 without a JSON content type, 413 over 256 KB, 403 from a foreign origin", async () => {
    const plain = new Request(URL_VERIFY, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect((await handleVerify(plain)).status).toBe(415);
    const big = JSON.stringify({ journal: [{ pad: "x".repeat(300 * 1024) }] });
    expect((await handleVerify(post(big))).status).toBe(413);
    expect((await handleVerify(post({ journal: [] }, { origin: "https://evil.example.org" }))).status).toBe(403);
    expect((await handleVerify(post({ journal: [] }, { origin: "http://localhost:3000" }))).status).toBe(200);
  });

  it("AC-24: needs no seal secret: with none configured on a hosted platform it still answers", async () => {
    const saved = { SEAL_SECRET: process.env.SEAL_SECRET, VERCEL: process.env.VERCEL };
    delete process.env.SEAL_SECRET;
    process.env.VERCEL = "1";
    try {
      expect((await handleVerify(post({ journal: chain(2) }))).status).toBe(200);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
