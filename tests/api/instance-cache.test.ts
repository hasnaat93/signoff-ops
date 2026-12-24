import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCatalog } from "../../src/api/catalog.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { catalogBuildCount, createRequestHost, getCatalogCached, getPolicy, getWorldCached, resetInstanceForTests } from "../../src/api/instance.ts";
import { handleProbe } from "../../src/api/probe.ts";
import { policy } from "../../src/host/policy-config.ts";
import { getWorld, worldBuildCount } from "../../src/world/generate.ts";
import { GOOD_ARGS } from "../servers/helpers.ts";

function probeReq(tool: string, args: Record<string, unknown>): Request {
  return new Request("http://localhost:3000/api/probe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool, args }),
  });
}
const catalogReq = (): Request => new Request("http://localhost:3000/api/catalog");

beforeEach(() => {
  resetRateLimiter();
  resetInstanceForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("per-instance singletons (AC-24)", () => {
  it("the world is the same frozen object on every call and the policy is the loaded one", () => {
    expect(getWorldCached()).toBe(getWorldCached());
    expect(getWorldCached()).toBe(getWorld());
    expect(Object.isFrozen(getWorldCached())).toBe(true);
    expect(getPolicy()).toBe(policy);
  });

  it("the catalog is built once however many callers ask, including callers at the same moment", async () => {
    const before = catalogBuildCount();
    const [a, b, c] = await Promise.all([getCatalogCached(), getCatalogCached(), getCatalogCached()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(await getCatalogCached()).toBe(a);
    expect(catalogBuildCount() - before).toBe(1);
  });

  it("repeated catalog and probe requests rebuild neither the world nor the catalog, and never run tools/list again", async () => {
    await handleCatalog(catalogReq()); // warm up
    const listTools = vi.spyOn(Client.prototype, "listTools");
    const builds = catalogBuildCount();
    const worlds = worldBuildCount();
    for (let i = 0; i < 4; i++) {
      expect((await handleCatalog(catalogReq())).status).toBe(200);
      const read = await handleProbe(probeReq("tracker.get_issue", { id: "FF-2214" }));
      expect(read.status).toBe(200);
      const write = await handleProbe(probeReq("board.create_task", { ...GOOD_ARGS["board.create_task"] }));
      expect(write.status).toBe(200);
    }
    expect(catalogBuildCount()).toBe(builds);
    expect(worldBuildCount()).toBe(worlds);
    expect(listTools).not.toHaveBeenCalled();
  });

  it("a request host is made with the cached catalog: discoveryCount stays 0 and the catalog is the same object", async () => {
    const cached = await getCatalogCached();
    const { host, context } = await createRequestHost();
    try {
      expect(host.discoveryCount).toBe(0);
      expect(await host.catalog()).toBe(cached);
      expect(host.discoveryCount).toBe(0);
      expect(context.world).toBe(getWorldCached());
      expect(context.ledger.entries()).toHaveLength(0);
    } finally {
      await host.close();
    }
  });

  it("a request host starts from the ledger it is given and does not share it with the next one", async () => {
    const first = await createRequestHost();
    const key = "ik_cachetest00000000000000";
    const res = await first.host.callTool({ server: "notify", tool: "send_message", args: { ...GOOD_ARGS["notify.send_message"] }, idempotencyKey: key, timeoutMs: 3000 });
    expect(res.ok).toBe(true);
    const effects = first.host.snapshot().effects;
    expect(effects).toHaveLength(1);
    await first.host.close();
    const second = await createRequestHost();
    const fresh = second.host.snapshot().effects;
    await second.host.close();
    expect(fresh).toHaveLength(0);
    const third = await createRequestHost({ effects });
    try {
      expect(third.host.snapshot().effects).toHaveLength(1);
    } finally {
      await third.host.close();
    }
  });

  it("the startup check fails when the policy channels and the world channels differ, and keeps failing", () => {
    policy.channels.push("team:not-in-the-world");
    try {
      resetInstanceForTests();
      expect(() => getWorldCached()).toThrow(/channels differ/);
      expect(() => getWorldCached()).toThrow(/channels differ/);
    } finally {
      policy.channels.pop();
      resetInstanceForTests();
    }
    expect(() => getWorldCached()).not.toThrow();
  });

  it("a 100 KB string argument is 400, never reaches a regular expression and builds nothing", async () => {
    await handleCatalog(catalogReq()); // warm up
    const regexTest = vi.spyOn(RegExp.prototype, "test");
    const regexExec = vi.spyOn(RegExp.prototype, "exec");
    const builds = catalogBuildCount();
    const worlds = worldBuildCount();
    const res = await handleProbe(probeReq("notify.send_message", { channel: "team:dispatch", body: "A".repeat(100 * 1024) }));
    expect(res.status).toBe(400);
    const big = (calls: unknown[][], contexts: unknown[]): boolean => calls.some((c, i) => typeof c[0] === "string" && c[0].length > 2000 && contexts[i] instanceof RegExp);
    expect(big(regexTest.mock.calls, regexTest.mock.contexts)).toBe(false);
    expect(big(regexExec.mock.calls, regexExec.mock.contexts)).toBe(false);
    expect(catalogBuildCount()).toBe(builds);
    expect(worldBuildCount()).toBe(worlds);
  });

  it("AC-24: the API answers with no API key and a throwing global fetch (no outbound network)", async () => {
    const savedKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    vi.stubGlobal("fetch", () => {
      throw new Error("network is not allowed");
    });
    try {
      expect((await handleCatalog(catalogReq())).status).toBe(200);
      expect((await handleProbe(probeReq("tracker.search_docs", { query: "runbook" }))).status).toBe(200);
      expect((await handleProbe(probeReq("board.create_task", { ...GOOD_ARGS["board.create_task"] }))).status).toBe(200);
    } finally {
      vi.unstubAllGlobals();
      if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
    }
  });
});
