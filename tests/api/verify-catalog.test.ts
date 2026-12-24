import { beforeEach, describe, expect, it } from "vitest";
import { catalogBuildCount, getCachedCatalog, handleCatalog, resetCatalogCache } from "../../src/api/catalog.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { handleVerify } from "../../src/api/verify.ts";
import { ManualClock } from "../../src/domain/clock.ts";
import type { JournalEntry } from "../../src/domain/types.ts";
import { makeEntry } from "../../src/engine/journal.ts";
import { worldBuildCount } from "../../src/world/generate.ts";

const URL_VERIFY = "http://localhost:3000/api/verify";

function post(body: unknown): Request {
  return new Request(URL_VERIFY, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
}

function chain(n: number): JournalEntry[] {
  const clock = new ManualClock();
  const list: JournalEntry[] = [];
  for (let i = 0; i < n; i++) {
    clock.advance(1000);
    list.push(makeEntry(list, clock, { type: "tool_proposed", stepId: `s${i}`, data: { i } }));
  }
  return list;
}

beforeEach(() => {
  resetRateLimiter();
});

describe("POST /api/verify", () => {
  it("AC-14: an intact chain is ok, as an object or as the bare array the Desk downloads", async () => {
    const list = chain(4);
    for (const body of [{ journal: list }, list]) {
      const res = await handleVerify(post(body));
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: true });
    }
  });

  it("AC-14: an edited entry is named by index", async () => {
    const list = chain(5);
    const edited = structuredClone(list);
    (edited[2]!.data as { i: number }).i = 99;
    const res = await handleVerify(post({ journal: edited }));
    expect(await res.json()).toMatchObject({ ok: false, firstBadIndex: 2 });
  });

  it("answers 400 for a body that is not a journal and 415 without a JSON content type", async () => {
    expect((await handleVerify(post({ nope: 1 }))).status).toBe(400);
    expect((await handleVerify(post("not json"))).status).toBe(400);
    const plain = new Request(URL_VERIFY, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
    expect((await handleVerify(plain)).status).toBe(415);
  });

  it("AC-24: a body over 256 KB is 413, whether declared or streamed", async () => {
    const big = JSON.stringify({ journal: [{ pad: "x".repeat(300 * 1024) }] });
    expect((await handleVerify(post(big))).status).toBe(413);
  });

  it("AC-24: a cross-origin POST is 403", async () => {
    const req = new Request(URL_VERIFY, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example.org" }, body: "{}" });
    expect((await handleVerify(req)).status).toBe(403);
  });

  it("answers 429 with Retry-After after the per-minute budget", async () => {
    let last: Response | undefined;
    for (let i = 0; i < 31; i++) last = await handleVerify(post({ journal: [] }));
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("GET /api/catalog", () => {
  it("AC-01, AC-24: discovers nine tools once per instance; a repeat does not rediscover or rebuild the world", async () => {
    resetCatalogCache();
    const before = catalogBuildCount();
    const first = await handleCatalog(new Request("http://localhost:3000/api/catalog"));
    expect(first.status).toBe(200);
    const body = (await first.json()) as { tools: { id: string; policyClass: string; mismatch: boolean }[]; servers: { title: string }[] };
    expect(body.tools).toHaveLength(9);
    expect(body.servers.every((s) => s.title.endsWith("(simulated)"))).toBe(true);
    expect(body.tools.find((t) => t.id === "notify.broadcast_all")?.policyClass).toBe("denied");
    expect(body.tools.find((t) => t.id === "tracker.add_comment")?.mismatch).toBe(true);
    const worlds = worldBuildCount();
    await handleCatalog(new Request("http://localhost:3000/api/catalog"));
    await getCachedCatalog();
    expect(catalogBuildCount() - before).toBe(1);
    expect(worldBuildCount()).toBe(worlds);
  });
});
