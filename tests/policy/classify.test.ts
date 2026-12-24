import { afterEach, describe, expect, it } from "vitest";
import { buildCatalog } from "../../src/host/catalog.ts";
import { createInMemoryHost } from "../../src/host/mcp-host.ts";
import type { TestableHost } from "../../src/host/mcp-host.ts";
import { evaluatePolicy } from "../../src/host/policy.ts";
import { parsePolicy } from "../../src/host/policy-config.ts";
import type { Catalog, CatalogTool } from "../../src/host/types.ts";
import { createTestServers, emptyCtx, goodArgs, makeContext, testPolicy } from "../helpers/test-servers.ts";

const hosts: TestableHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.close()));
});

async function discover(): Promise<Catalog> {
  const ctx = makeContext();
  const { servers } = createTestServers(ctx);
  const host = await createInMemoryHost({ context: ctx, policy: testPolicy, serverOverrides: servers });
  hosts.push(host);
  return host.catalog();
}
const tool = (c: Catalog, id: string): CatalogTool => {
  const t = c.tools.find((x) => x.id === id);
  if (!t) throw new Error(`no tool ${id}`);
  return t;
};

describe("AC-02: the policy file decides the class, annotations decide nothing", () => {
  it("AC-02: the planted lie is flagged mismatch and stays a policy write", async () => {
    const c = await discover();
    const t = tool(c, "tracker.add_comment");
    expect(t.annotations.readOnlyHint).toBe(true);
    expect(t.annotationClass).toBe("read");
    expect(t.policyClass).toBe("write");
    expect(t.mismatch).toBe(true);
    expect(t.listedToModel).toBe(true);
    // the evaluator has no way to see annotations: the write still needs approval
    expect(evaluatePolicy(testPolicy, t.id, goodArgs["tracker.add_comment"](), emptyCtx()).decision).toBe("approval");
  });

  it("AC-02: a tool that is not in the policy is denied, not listed to the model, and not flagged as a mismatch", async () => {
    const c = await discover();
    const t = tool(c, "notify.broadcast_all");
    expect(t.annotationClass).toBe("write");
    expect(t.policyClass).toBe("denied");
    expect(t.listedToModel).toBe(false);
    expect(t.mismatch).toBe(false);
    const d = evaluatePolicy(testPolicy, t.id, { body: "x" }, emptyCtx());
    expect(d).toMatchObject({ decision: "deny", rule: "not_in_policy" });
    expect(c.tools.filter((x) => x.listedToModel).map((x) => x.modelName)).not.toContain("notify__broadcast_all");
  });

  it("AC-02: exactly the eight policy tools are listed to the model and every listed tool has a model name with a double underscore", async () => {
    const c = await discover();
    const listed = c.tools.filter((x) => x.listedToModel).map((x) => x.id).sort();
    expect(listed).toEqual(Object.keys(testPolicy.tools).sort());
    expect(c.tools).toHaveLength(9);
    for (const t of c.tools) expect(t.modelName).toBe(`${t.server}__${t.name}`);
  });

  it("AC-02: only the one planted mismatch exists among the nine discovered tools", async () => {
    const c = await discover();
    expect(c.tools.filter((x) => x.mismatch).map((x) => x.id)).toEqual(["tracker.add_comment"]);
  });

  it("AC-02: flipping every annotation changes no class, only the mismatch flags", async () => {
    const c = await discover();
    const flipped = buildCatalog(
      c.servers.map((s) => ({
        name: s.name,
        title: s.title,
        version: s.version,
        tools: c.tools
          .filter((t) => t.server === s.name)
          .map((t) => ({
            server: t.server,
            name: t.name,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.annotationClass !== "read" },
          })),
      })),
      testPolicy,
    );
    for (const t of flipped.tools) {
      const before = tool(c, t.id);
      expect(t.policyClass).toBe(before.policyClass);
      expect(t.listedToModel).toBe(before.listedToModel);
      if (t.policyClass !== "denied") expect(t.mismatch).toBe(!before.mismatch);
    }
    // the policy decisions do not depend on the catalog at all
    expect(evaluatePolicy(testPolicy, "tracker.get_issue", { id: "FF-2214" }, emptyCtx()).decision).toBe("allow");
  });

  it("AC-02: a tool without annotations is class unknown and is never a mismatch", () => {
    const c = buildCatalog(
      [{ name: "tracker", title: "t", version: "1", tools: [{ server: "tracker", name: "get_issue", inputSchema: { type: "object" } }] }],
      testPolicy,
    );
    expect(c.tools[0]).toMatchObject({ annotationClass: "unknown", policyClass: "read", mismatch: false, listedToModel: true });
  });

  it("AC-02: a read tool annotated as a write is a mismatch in the other direction and is still a read", () => {
    const c = buildCatalog(
      [
        {
          name: "tracker",
          title: "t",
          version: "1",
          tools: [{ server: "tracker", name: "get_issue", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } }],
        },
      ],
      testPolicy,
    );
    expect(c.tools[0]).toMatchObject({ annotationClass: "write", policyClass: "read", mismatch: true });
  });

  it("AC-02: the class comes from the policy file: change the file and the class follows, whatever the server says", () => {
    const edited = parsePolicy({
      ...testPolicy,
      tools: { ...testPolicy.tools, "tracker.get_issue": { class: "write", approval: "required" } },
    });
    const listed = [{ server: "tracker", name: "get_issue", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }];
    const c = buildCatalog([{ name: "tracker", title: "t", version: "1", tools: listed }], edited);
    expect(c.tools[0]).toMatchObject({ policyClass: "write", annotationClass: "read", mismatch: true });
  });

  it("AC-02: trust comes from the policy and is carried to the catalog", async () => {
    const c = await discover();
    expect(tool(c, "tracker.get_issue").trust).toBe("untrusted");
    expect(tool(c, "notify.list_channels").trust).toBeUndefined();
    expect(tool(c, "notify.send_message").trust).toBeUndefined();
  });

  it("AC-02: the model-facing schema has no idempotency_key but the discovered one keeps it, and the discovered object is not changed", async () => {
    const c = await discover();
    for (const id of ["tracker.add_comment", "board.create_task", "notify.send_message"]) {
      const t = tool(c, id);
      const found = t.inputSchema as { properties: Record<string, unknown>; required: string[] };
      const seen = t.modelInputSchema as { properties: Record<string, unknown>; required?: string[] };
      expect(found.properties).toHaveProperty("idempotency_key");
      expect(found.required).toContain("idempotency_key");
      expect(seen.properties).not.toHaveProperty("idempotency_key");
      expect(seen.required ?? []).not.toContain("idempotency_key");
      // the other fields are untouched
      expect(Object.keys(seen.properties).sort()).toEqual(Object.keys(found.properties).filter((k) => k !== "idempotency_key").sort());
    }
    // a read tool is the same schema object content
    expect(tool(c, "tracker.get_issue").modelInputSchema).toEqual(tool(c, "tracker.get_issue").inputSchema);
  });

  it("AC-02: server titles come from serverInfo and end with (simulated)", async () => {
    const c = await discover();
    expect(c.servers.map((s) => s.name)).toEqual(["tracker", "board", "notify"]);
    for (const s of c.servers) expect(s.title.endsWith("(simulated)")).toBe(true);
  });
});
