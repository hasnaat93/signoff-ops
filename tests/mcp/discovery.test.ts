import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createInMemoryHost } from "../../src/host/mcp-host.ts";
import type { TestableHost } from "../../src/host/mcp-host.ts";
import { compileCatalog, validateArgs } from "../../src/host/validate.ts";
import type { Catalog } from "../../src/host/types.ts";
import { createTestServers, makeContext, testPolicy } from "../helpers/test-servers.ts";

const hosts: TestableHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
});

async function open(overrides = createTestServers(makeContext()), knownCatalog?: Catalog) {
  const host = await createInMemoryHost({
    context: makeContext(),
    policy: testPolicy,
    serverOverrides: overrides.servers,
    ...(knownCatalog ? { knownCatalog } : {}),
  });
  hosts.push(host);
  return { host, ts: overrides };
}

describe("AC-01: discovery with tools/list", () => {
  it("AC-01: the host finds the nine tools of the three servers by asking them", async () => {
    const { host, ts } = await open();
    const c = await host.catalog();
    expect(c.tools.map((t) => t.id).sort()).toEqual(
      [
        "board.create_task",
        "board.search_tasks",
        "notify.broadcast_all",
        "notify.list_channels",
        "notify.send_message",
        "tracker.add_comment",
        "tracker.get_issue",
        "tracker.list_issues",
        "tracker.search_docs",
      ].sort(),
    );
    expect(ts.listCalls()).toBe(3);
  });

  it("AC-01: no tool name is hard-coded in the host source", () => {
    const names = ["list_issues", "get_issue", "search_docs", "add_comment", "search_tasks", "create_task", "list_channels", "send_message", "broadcast_all"];
    for (const file of ["catalog.ts", "mcp-host.ts", "validate.ts", "policy.ts"]) {
      const text = fs.readFileSync(path.join(import.meta.dirname, "..", "..", "src", "host", file), "utf8");
      for (const n of names) expect(new RegExp(`\\b${n}\\b`).test(text), `${file} mentions ${n}`).toBe(false);
    }
  });

  it("AC-01: a tool added to a test server appears in a fresh host, and is denied because the policy does not know it", async () => {
    const ts = createTestServers(makeContext());
    const first = await open(ts);
    const before = await first.host.catalog();
    expect(before.tools.some((t) => t.id === "tracker.new_report")).toBe(false);

    ts.servers.tracker.registerTool("new_report", { description: "New.", inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } }, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));

    // the first host is memoised: it keeps its catalog
    expect(await first.host.catalog()).toBe(before);
    expect(before.tools.some((t) => t.id === "tracker.new_report")).toBe(false);

    // a fresh host (over fresh servers with the same tool added) sees it
    const ts2 = createTestServers(makeContext());
    ts2.servers.tracker.registerTool("new_report", { description: "New.", inputSchema: { id: z.string() }, annotations: { readOnlyHint: true } }, async () => ({
      content: [{ type: "text", text: "{}" }],
    }));
    const second = await open(ts2);
    const after = await second.host.catalog();
    const added = after.tools.find((t) => t.id === "tracker.new_report");
    expect(added).toMatchObject({ policyClass: "denied", listedToModel: false, annotationClass: "read", mismatch: false });
    expect(after.tools).toHaveLength(10);
  });

  it("AC-01: discovery is memoised per host instance, also for callers at the same time", async () => {
    const { host, ts } = await open();
    const [a, b, c] = await Promise.all([host.catalog(), host.catalog(), host.catalog()]);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(await host.catalog()).toBe(a);
    expect(host.discoveryCount).toBe(1);
    expect(ts.listCalls()).toBe(3);
  });

  it("AC-01: a new host asks again", async () => {
    const ts = createTestServers(makeContext());
    const one = await open(ts);
    await one.host.catalog();
    const ts2 = createTestServers(makeContext());
    const two = await open(ts2);
    await two.host.catalog();
    expect(two.host.discoveryCount).toBe(1);
    expect(ts2.listCalls()).toBe(3);
  });

  it("AC-01: a known catalog is returned as is and tools/list is never called", async () => {
    const first = await open();
    const known = await first.host.catalog();
    const second = await open(createTestServers(makeContext()), known);
    expect(await second.host.catalog()).toBe(known);
    expect(second.host.discoveryCount).toBe(0);
    expect(second.ts.listCalls()).toBe(0);
    // calls still go to the connected servers
    const r = await second.host.callTool({ server: "tracker", tool: "get_issue", args: { id: "FF-2214" }, timeoutMs: 1000 });
    expect(r.ok).toBe(true);
  });

  it("AC-01: a failed discovery is not remembered", async () => {
    const ts = createTestServers(makeContext());
    ts.servers.board.server.setRequestHandler(ListToolsRequestSchema, async () => {
      throw new Error("down");
    });
    const { host } = await open(ts);
    await expect(host.catalog()).rejects.toThrow();
    expect(host.discoveryCount).toBe(1);
    await expect(host.catalog()).rejects.toThrow();
    expect(host.discoveryCount).toBe(2);
  });

  it("AC-01: paged tools/list answers are followed to the last page", async () => {
    const ts = createTestServers(makeContext());
    const schema = { type: "object" as const, properties: {} };
    ts.servers.board.server.setRequestHandler(ListToolsRequestSchema, async (req) =>
      req.params?.cursor === "p2"
        ? { tools: [{ name: "second_page", inputSchema: schema }] }
        : { tools: [{ name: "first_page", inputSchema: schema }], nextCursor: "p2" },
    );
    const { host } = await open(ts);
    const c = await host.catalog();
    expect(c.tools.filter((t) => t.server === "board").map((t) => t.name)).toEqual(["first_page", "second_page"]);
  });

  it("AC-01: serverOverrides with an unknown server name is refused", async () => {
    const ts = createTestServers(makeContext());
    await expect(
      createInMemoryHost({ context: makeContext(), policy: testPolicy, serverOverrides: { ...ts.servers, extra: new McpServer({ name: "x", version: "1" }) } }),
    ).rejects.toThrow(/unknown server name/);
  });
});

describe("AC-01: every discovered schema compiles under Ajv", () => {
  it("AC-01: the nine schemas generated from zod 4 compile and accept a valid call", async () => {
    const { host } = await open();
    const c = await host.catalog();
    expect(() => compileCatalog(c.tools)).not.toThrow();
    const create = c.tools.find((t) => t.id === "board.create_task");
    expect(create).toBeDefined();
    if (!create) return;
    expect(validateArgs(create, { title: "t", description: "d", acceptance_criteria: ["a"], owner_team: "dispatch", priority: "P2", links: [] })).toEqual({ ok: true });
  });

  it("AC-01: schemas with unions, nullable, defaults, records, literals, formats and nested objects compile", async () => {
    const ts = createTestServers(makeContext());
    ts.servers.tracker.registerTool(
      "kitchen_sink",
      {
        description: "Many zod 4 constructs.",
        inputSchema: {
          a: z.union([z.string(), z.number()]),
          b: z.string().nullable(),
          c: z.number().default(3),
          d: z.record(z.string(), z.number()),
          e: z.literal("fixed"),
          f: z.email(),
          g: z.iso.datetime(),
          h: z.object({ inner: z.array(z.object({ k: z.string().min(1) })).max(3) }),
          i: z.enum(["x", "y"]).optional(),
          j: z.tuple([z.string(), z.number()]),
          k: z.string().regex(/^[a-z]+-\d+$/),
          l: z.boolean(),
          m: z.number().int().min(0).max(9),
          n: z.uuid(),
        },
      },
      async () => ({ content: [{ type: "text", text: "{}" }] }),
    );
    const { host } = await open(ts);
    const c = await host.catalog();
    const t = c.tools.find((x) => x.id === "tracker.kitchen_sink");
    expect(t?.policyClass).toBe("denied");
    expect(() => compileCatalog(c.tools)).not.toThrow();
  });

  it("AC-01: a schema that does not compile fails discovery and names the tool, even for a denied tool", async () => {
    const ts = createTestServers(makeContext());
    ts.servers.notify.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: "broken_tool", inputSchema: { type: "object", properties: { x: { type: "not-a-type" } } } }],
    }));
    const { host } = await open(ts);
    await expect(host.catalog()).rejects.toThrow(/notify\.broken_tool/);
  });
});
