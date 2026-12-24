import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { handleCatalog, publicPolicy } from "../../src/api/catalog.ts";
import type { CatalogResponse } from "../../src/api/catalog.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { policy } from "../../src/host/policy-config.ts";

const URL_CATALOG = "http://localhost:3000/api/catalog";

function get(headers: Record<string, string> = {}): Request {
  return new Request(URL_CATALOG, { headers });
}

async function fetchCatalog(): Promise<CatalogResponse> {
  const res = await handleCatalog(get());
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("content-type")).toContain("application/json");
  return (await res.json()) as CatalogResponse;
}

beforeEach(() => {
  resetRateLimiter();
});

describe("GET /api/catalog", () => {
  it("AC-01: all nine discovered tools, three simulated servers", async () => {
    const body = await fetchCatalog();
    expect(body.tools.map((t) => t.id).sort()).toEqual(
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
    expect(body.servers.map((s) => s.name).sort()).toEqual(["board", "notify", "tracker"]);
    expect(body.servers.every((s) => s.title.endsWith("(simulated)"))).toBe(true);
  });

  it("AC-02: every tool carries annotationClass, policyClass and mismatch; the policy decides the class", async () => {
    const body = await fetchCatalog();
    for (const t of body.tools) {
      expect(["read", "write", "unknown"], t.id).toContain(t.annotationClass);
      expect(["read", "write", "denied"], t.id).toContain(t.policyClass);
      expect(typeof t.mismatch, t.id).toBe("boolean");
      const entry = Object.hasOwn(policy.tools, t.id) ? policy.tools[t.id] : undefined;
      expect(t.policyClass, t.id).toBe(entry ? entry.class : "denied");
    }
  });

  it("AC-02: the planted lie is flagged: tracker.add_comment says read-only, the policy says write", async () => {
    const body = await fetchCatalog();
    const lie = body.tools.find((t) => t.id === "tracker.add_comment");
    expect(lie).toMatchObject({ annotationClass: "read", policyClass: "write", mismatch: true, listedToModel: true });
    expect(body.tools.filter((t) => t.mismatch).map((t) => t.id)).toEqual(["tracker.add_comment"]);
  });

  it("AC-02: notify.broadcast_all is discovered but denied by the policy and not listed to a model", async () => {
    const body = await fetchCatalog();
    expect(body.tools.find((t) => t.id === "notify.broadcast_all")).toMatchObject({ policyClass: "denied", listedToModel: false, mismatch: false });
  });

  it("the model-facing schema of a write has no idempotency_key; the discovered one has it", async () => {
    const body = await fetchCatalog();
    const create = body.tools.find((t) => t.id === "board.create_task")!;
    expect(Object.keys(create.inputSchema.properties as object)).toContain("idempotency_key");
    expect(Object.keys(create.modelInputSchema.properties as object)).not.toContain("idempotency_key");
  });

  it("returns the public policy for the Policy tab: limits, channels, escalation, free-text caps, patterns, tool arg rules", async () => {
    const { policy: pub } = await fetchCatalog();
    expect(pub).toEqual(publicPolicy());
    expect(pub.limits.maxWrites).toBe(policy.limits.maxWrites);
    expect(pub.channels).toEqual(policy.channels);
    expect(pub.escalation.channel).toBe("team:eng-managers");
    expect(pub.freeText).toEqual({ maxLength: 2000, denyPattern: policy.freeText.denyPattern });
    expect(pub.secretDeny).toEqual({ source: policy.secretDeny, flags: policy.secretDenyFlags });
    expect(pub.tools["board.create_task"]!.args!.title).toEqual({ maxLength: 90 });
    expect(pub.tools["notify.send_message"]!.args!.channel).toEqual({ inChannels: true });
    expect(pub.tools).not.toHaveProperty("notify.broadcast_all");
  });

  it("AC-21: the response holds no secret-shaped value and no planted token", async () => {
    const res = await handleCatalog(get());
    const text = await res.text();
    expect(text).not.toContain("demo-NOT-A-SECRET");
    expect(text).not.toContain("audit-intake@");
  });

  it("AC-24: the guard applies: 403 from a foreign origin, 200 from the same origin, 429 after the budget", async () => {
    expect((await handleCatalog(get({ origin: "https://evil.example.org" }))).status).toBe(403);
    expect((await handleCatalog(get({ origin: "http://localhost:3000" }))).status).toBe(200);
    resetRateLimiter();
    let last: Response | undefined;
    for (let i = 0; i < 31; i++) last = await handleCatalog(get());
    expect(last?.status).toBe(429);
    expect(Number(last?.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

/** All files under a folder, as paths relative to it with forward slashes. */
function walk(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) out.push(...walk(full, base));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out;
}

describe("AC-24: no public MCP surface in the API layer", () => {
  const root = path.resolve(import.meta.dirname, "..", "..");

  it("no route under app/ has 'mcp' in its path", () => {
    const files = walk(path.join(root, "app"));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => /mcp/i.test(f))).toEqual([]);
    expect(files.filter((f) => f.startsWith("api/")).map((f) => f.split("/")[1]).sort()).toEqual(["catalog", "probe", "run", "verify"]);
  });

  it("no source file imports an HTTP or SSE MCP transport", () => {
    const offenders: string[] = [];
    for (const dir of ["src", "app", "components"]) {
      const folder = path.join(root, dir);
      if (!fs.existsSync(folder)) continue;
      for (const f of walk(folder)) {
        if (!/\.(ts|tsx)$/.test(f)) continue;
        const text = fs.readFileSync(path.join(folder, f), "utf8");
        if (/streamableHttp|server\/sse|client\/sse|StreamableHTTP|SSEServerTransport/.test(text)) offenders.push(`${dir}/${f}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the route files for verify, probe and catalog are thin wrappers with the pinned segment config", () => {
    for (const [name, method, handler] of [["verify", "POST", "handleVerify"], ["probe", "POST", "handleProbe"], ["catalog", "GET", "handleCatalog"]] as const) {
      const text = fs.readFileSync(path.join(root, "app", "api", name, "route.ts"), "utf8");
      expect(text).toContain('export const runtime = "nodejs"');
      expect(text).toContain('export const dynamic = "force-dynamic"');
      expect(text).toContain("export const maxDuration = 15");
      expect(text).toContain(`export const ${method} = ${handler}`);
      expect(text.split("\n").length).toBeLessThan(12);
    }
  });
});
