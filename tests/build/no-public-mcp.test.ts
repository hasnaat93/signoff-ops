/**
 * AC-24 (manifest part): the build exposes no MCP route. Reads `.next` after `next build`, so it runs with
 * `npm run test:build`, not in `npm test`. The other half of AC-24 (a POST to /mcp and /api/mcp is 404 against
 * `next start`) is checked by the browser smoke script.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const NEXT = join(ROOT, ".next");

/** Route manifests whose every string (keys and values) is a route, a page or a file of a route. */
const ROUTE_MANIFESTS = [
  "app-path-routes-manifest.json",
  "routes-manifest.json",
  "prerender-manifest.json",
  "build-manifest.json",
  join("server", "app-paths-manifest.json"),
  join("server", "pages-manifest.json"),
  join("server", "middleware-manifest.json"),
  join("server", "functions-config-manifest.json"),
];

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out);
  else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsIn(v, out);
    }
  }
  return out;
}

function mcpHits(strings: readonly string[]): string[] {
  return strings.filter((s) => /mcp/i.test(s));
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

describe("the finder itself", () => {
  it("AC-24: flags an mcp route in any spelling and passes the real ones", () => {
    expect(mcpHits(["/api/run", "/api/catalog"])).toEqual([]);
    expect(mcpHits(["/api/mcp/route", "/MCP", "/x/Mcp-server", "/api/run"])).toEqual(["/api/mcp/route", "/MCP", "/x/Mcp-server"]);
    expect(mcpHits(stringsIn({ "/api/mcp/route": "/api/mcp", ok: ["/api/run"] }))).toEqual(["/api/mcp/route", "/api/mcp"]);
  });
});

describe("AC-24: no public MCP in the build", () => {
  it("there is a build to read (run `npm run build` first)", () => {
    expect(existsSync(join(NEXT, "BUILD_ID")), "no .next/BUILD_ID: run `npm run build` before `npm run test:build`").toBe(true);
  });

  it("the route manifest lists the API routes that exist, so the check reads a real build", () => {
    const manifest = JSON.parse(readFileSync(join(NEXT, "app-path-routes-manifest.json"), "utf8")) as Record<string, string>;
    const routes = Object.values(manifest);
    for (const r of ["/api/run", "/api/catalog", "/api/probe", "/api/verify", "/"]) expect(routes, r).toContain(r);
  });

  it("no manifest entry (route, page, file, header or rewrite) contains 'mcp'", () => {
    for (const file of ROUTE_MANIFESTS) {
      const path = join(NEXT, file);
      if (!existsSync(path)) continue;
      const hits = mcpHits(stringsIn(JSON.parse(readFileSync(path, "utf8"))));
      expect(hits, file).toEqual([]);
    }
    // at least the main route manifest was read
    expect(existsSync(join(NEXT, "app-path-routes-manifest.json"))).toBe(true);
  });

  it("no built route or page file path contains 'mcp'", () => {
    const files = [...walk(join(NEXT, "server", "app")), ...walk(join(NEXT, "server", "pages"))].map((f) => relative(NEXT, f).replaceAll("\\", "/"));
    expect(files.length).toBeGreaterThan(0);
    expect(mcpHits(files)).toEqual([]);
  });

  it("no route file in the source tree has 'mcp' in its path either (the build would pick it up)", () => {
    const files = walk(join(ROOT, "app")).map((f) => relative(ROOT, f).replaceAll("\\", "/"));
    expect(files.some((f) => f.endsWith("route.ts"))).toBe(true);
    expect(mcpHits(files)).toEqual([]);
  });
});
