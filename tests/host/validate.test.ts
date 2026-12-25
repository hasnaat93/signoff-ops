import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCatalog } from "../../src/host/catalog.ts";
import { createInMemoryHost } from "../../src/host/mcp-host.ts";
import type { TestableHost } from "../../src/host/mcp-host.ts";
import type { Catalog, CatalogTool } from "../../src/host/types.ts";
import { compileCatalog, validateArgs } from "../../src/host/validate.ts";
import { createTestServers, goodArgs, makeContext, payloads, testPolicy } from "../helpers/test-servers.ts";

let host: TestableHost;
let catalog: Catalog;
beforeAll(async () => {
  const ctx = makeContext();
  host = await createInMemoryHost({ context: ctx, policy: testPolicy, serverOverrides: createTestServers(ctx).servers });
  catalog = await host.catalog();
});
afterAll(async () => {
  await host.close();
});
const tool = (id: string): CatalogTool => {
  const t = catalog.tools.find((x) => x.id === id);
  if (!t) throw new Error(`no tool ${id}`);
  return t;
};
const check = (id: string, args: unknown) => validateArgs(tool(id), args);

describe("AC-03: arguments are validated against the discovered schema", () => {
  it("accepts valid arguments for every write tool without idempotency_key, although the discovered schema requires it", () => {
    for (const [id, make] of Object.entries(goodArgs)) {
      expect(tool(id).inputSchema.required).toContain("idempotency_key");
      expect(check(id, make()), id).toEqual({ ok: true });
    }
  });

  it("accepts valid reads, with and without the optional fields", () => {
    expect(check("tracker.list_issues", {})).toEqual({ ok: true });
    expect(check("tracker.list_issues", { status: "open", min_severity: "P2", limit: 10, sort: "opened_asc" })).toEqual({ ok: true });
    expect(check("tracker.get_issue", { id: "FF-2214" })).toEqual({ ok: true });
    expect(check("notify.list_channels", {})).toEqual({ ok: true });
  });

  it("rejects a missing required argument and names it", () => {
    const r = check("tracker.get_issue", {});
    expect(r).toEqual({ ok: false, errors: ['arguments: missing required argument "id"'] });
  });

  it("rejects wrong types, patterns, enums and ranges with a message that says what to change", () => {
    const cases: [string, unknown, RegExp][] = [
      ["tracker.get_issue", { id: "2214" }, /^id: must match pattern/],
      ["tracker.get_issue", { id: 2214 }, /^id: must be string/],
      ["tracker.list_issues", { status: "pending" }, /^status: must be one of open, closed, any/],
      ["tracker.list_issues", { limit: 21 }, /^limit: must be <= 20/],
      ["tracker.list_issues", { limit: 1.5 }, /^limit: must be integer/],
      ["tracker.search_docs", { query: "x" }, /^query: must NOT have fewer than 2 characters/],
      ["board.create_task", { ...goodArgs["board.create_task"](), owner_team: "platform" }, /^owner_team: must be one of dispatch, route-planning, driver-app, depot-tools/],
      ["board.create_task", { ...goodArgs["board.create_task"](), acceptance_criteria: [] }, /^acceptance_criteria: must NOT have fewer than 1 items/],
      ["board.create_task", { ...goodArgs["board.create_task"](), acceptance_criteria: ["ok", 7] }, /^acceptance_criteria\[1\]: must be string/],
      ["notify.send_message", { channel: "team:dispatch" }, /missing required argument "body"/],
    ];
    for (const [id, args, re] of cases) {
      const r = check(id, args);
      expect(r.ok, `${id} ${JSON.stringify(args).slice(0, 40)}`).toBe(false);
      if (!r.ok) expect(r.errors[0]).toMatch(re);
    }
  });

  it("rejects arguments that are not an object", () => {
    for (const bad of [null, undefined, "text", 3, ["a"]]) {
      const r = check("tracker.get_issue", bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors[0]).toBe("arguments: must be object");
    }
  });

  it("returns at most three short errors and never repeats the value it rejected", () => {
    const secret = payloads.secret();
    const r = check("board.create_task", { title: secret, description: 5, acceptance_criteria: secret, owner_team: secret, priority: secret, links: secret });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors.length).toBeLessThanOrEqual(3);
    for (const e of r.errors) {
      expect(e.length).toBeLessThanOrEqual(160);
      expect(e).not.toContain("demo-NOT-A-SECRET");
    }
    const long = check("tracker.list_issues", { ["x".repeat(500)]: 1, status: "x".repeat(500) });
    if (!long.ok) for (const e of long.errors) expect(e.length).toBeLessThanOrEqual(160);
  });

  it("rejects a model-supplied idempotency_key: the host sets it", () => {
    const r = check("notify.send_message", { ...goodArgs["notify.send_message"](), idempotency_key: "ik_forged" });
    expect(r).toEqual({ ok: false, errors: ["the idempotency key is set by the host, remove idempotency_key from the arguments"] });
    // a read tool has no such field, so an unknown argument is just an extra argument there
    expect(check("tracker.get_issue", { id: "FF-2214", idempotency_key: "x" }).ok).toBe(true);
  });

  it("gives the same answer on every call (compiled once, reused)", () => {
    for (let i = 0; i < 5; i++) {
      expect(check("tracker.get_issue", { id: "FF-2214" }).ok).toBe(true);
      expect(check("tracker.get_issue", { id: "bad" }).ok).toBe(false);
    }
  });
});

describe("AC-01: compileCatalog", () => {
  it("passes for the discovered catalog", () => {
    expect(() => compileCatalog(catalog.tools)).not.toThrow();
  });

  const broken = (name: string, server = "tracker") =>
    buildCatalog(
      [{ name: server, title: "t", version: "1", tools: [{ server, name, inputSchema: { type: "object", properties: { x: { type: "not-a-type" } } } }] }],
      testPolicy,
    );

  it("throws naming the tool when a schema does not compile", () => {
    expect(() => compileCatalog(broken("get_issue").tools)).toThrow(/tracker\.get_issue/);
  });

  it("compiles denied tools too: a broken schema on a tool the policy does not know still throws", () => {
    const c = broken("unlisted_tool");
    expect(c.tools[0]?.policyClass).toBe("denied");
    expect(() => compileCatalog(c.tools)).toThrow(/tracker\.unlisted_tool/);
  });

  it("throws for a schema with an unknown $schema dialect, naming the tool", () => {
    const c = buildCatalog(
      [{ name: "board", title: "t", version: "1", tools: [{ server: "board", name: "odd", inputSchema: { $schema: "https://example.invalid/not-a-meta-schema", type: "object" } }] }],
      testPolicy,
    );
    expect(() => compileCatalog(c.tools)).toThrow(/board\.odd/);
  });

  it("does not change the schemas it compiles", () => {
    const snapshot = JSON.stringify(catalog.tools.map((t) => [t.inputSchema, t.modelInputSchema]));
    compileCatalog(catalog.tools);
    expect(JSON.stringify(catalog.tools.map((t) => [t.inputSchema, t.modelInputSchema]))).toBe(snapshot);
  });
});
