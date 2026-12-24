/**
 * AC-24, hosted surface, through the real route module (app/api/run/route.ts), so the wiring is tested as well as the logic:
 * 415, 403, 413, 400 (depth), 429 with Retry-After, caps on strings before any regular expression, and the per-instance caches.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES, RATE_LIMIT_PER_MINUTE } from "../../src/domain/api.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { catalogBuildCount } from "../../src/api/instance.ts";
import { worldBuildCount } from "../../src/world/generate.ts";
import * as route from "../../app/api/run/route.ts";

const URL_RUN = "https://demo.example.test/api/run";
const REQUEST = "Triage the latest open P1 or P2 issue and notify the responsible team.";

function req(body: BodyInit | null, headers: Record<string, string> = {}): Request {
  return new Request(URL_RUN, { method: "POST", headers: { "content-type": "application/json", ...headers }, ...(body === null ? {} : { body }) });
}
const json = (v: unknown, headers: Record<string, string> = {}) => req(JSON.stringify(v), headers);

async function send(action: unknown, sealed?: string, headers: Record<string, string> = {}) {
  const res = await route.POST(json(sealed === undefined ? { action } : { action, sealed }, headers));
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, body: JSON.parse(text) as any };
}

beforeEach(() => {
  vi.stubEnv("SEAL_SECRET", "abuse-test-secret-0123456789-abcdefghijklmnop");
  resetRateLimiter();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRateLimiter();
});

describe("route module", () => {
  it("is a thin wrapper: POST only, nodejs runtime, dynamic, 15 s", () => {
    expect(Object.keys(route).filter((k) => ["GET", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(k))).toEqual([]);
    expect(typeof route.POST).toBe("function");
    expect(route.runtime).toBe("nodejs");
    expect(route.dynamic).toBe("force-dynamic");
    expect(route.maxDuration).toBe(15);
  });

  it("answers JSON with no-store, success and failure alike", async () => {
    const ok = await send({ action: "start", source: "template", request: REQUEST });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(ok.headers.get("content-type")).toMatch(/application\/json/);
    const bad = await send({ action: "advance" });
    expect(bad.status).toBe(400);
    expect(bad.headers.get("cache-control")).toBe("no-store");
  });
});

describe("AC-24: abuse caps on POST /api/run", () => {
  it("a body that is not JSON is 415", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const res = await route.POST(req("{}", { "content-type": type }));
      expect(res.status, type).toBe(415);
      expect((await res.json()).error.code).toBe("unsupported_media_type");
    }
  });

  it("another site's Origin is 403, the same origin passes", async () => {
    const bad = await route.POST(json({ action: { action: "advance" } }, { origin: "https://evil.example.org" }));
    expect(bad.status).toBe(403);
    expect((await bad.json()).error.code).toBe("forbidden_origin");
    const ok = await route.POST(json({ action: { action: "start", source: "template", request: REQUEST } }, { origin: "https://demo.example.test" }));
    expect(ok.status).toBe(200);
  });

  it("a body over 256 KB is 413, declared by Content-Length or only by the stream, and is not read to the end", async () => {
    const big = JSON.stringify({ action: { action: "advance" }, sealed: "A".repeat(MAX_BODY_BYTES + 100) });
    const declared = await route.POST(req(big, { "content-length": String(big.length) }));
    expect(declared.status).toBe(413);
    expect((await declared.json()).error.code).toBe("too_large");

    resetRateLimiter();
    let pulled = 0;
    const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 200) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const streamed = await route.POST(new Request(URL_RUN, { method: "POST", headers: { "content-type": "application/json" }, body: stream, duplex: "half" } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(10); // stopped at the cap: 5 chunks of 64 KB, not the 12 MB on offer
  });

  it("JSON nested deeper than 8 levels is 400, before the action is looked at", async () => {
    const deep = `{"action":{"action":"advance"},"x":${"[".repeat(9)}${"]".repeat(9)}}`;
    const res = await route.POST(req(deep));
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/nested/);
    resetRateLimiter();
    const evil = `{"action":${"{\"a\":".repeat(20_000)}1${"}".repeat(20_000)}}`;
    const res2 = await route.POST(req(evil));
    expect(res2.status).toBe(400);
  });

  it("invalid JSON is 400", async () => {
    const res = await route.POST(req("{not json"));
    expect(res.status).toBe(400);
  });

  it("the 31st request in a minute from one address is 429 with Retry-After; another address is unaffected", async () => {
    const same = { "x-forwarded-for": "203.0.113.7" };
    let firstLimited = -1;
    for (let i = 1; i <= RATE_LIMIT_PER_MINUTE + 3; i++) {
      const res = await route.POST(json({ action: { action: "advance" } }, same));
      if (res.status === 429) {
        firstLimited = i;
        const body = await res.json();
        expect(body.error.code).toBe("rate_limited");
        expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        expect(body.error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        break;
      }
      expect(res.status).toBe(400); // refused for the missing sealed state, but counted
    }
    expect(firstLimited).toBeGreaterThan(RATE_LIMIT_PER_MINUTE - 1);
    expect(firstLimited).toBeLessThanOrEqual(RATE_LIMIT_PER_MINUTE + 2);
    const other = await route.POST(json({ action: { action: "advance" } }, { "x-forwarded-for": "198.51.100.9" }));
    expect(other.status).toBe(400);
  });

  it("a rate-limited or refused request never reaches the seal or the engine", async () => {
    const same = { "x-forwarded-for": "203.0.113.8" };
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) await route.POST(json({ action: { action: "advance" } }, same));
    const before = catalogBuildCount();
    const res = await route.POST(json({ action: { action: "start", source: "template", request: REQUEST } }, same));
    expect(res.status).toBe(429);
    expect(catalogBuildCount()).toBe(before);
  });
});

describe("AC-24: a long string never reaches a regular expression", () => {
  /** Records the longest string any regular expression was asked to run on. */
  function watchRegex() {
    let longest = 0;
    const exec = RegExp.prototype.exec;
    vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, s: string) {
      const n = String(s).length;
      if (n > longest) longest = n;
      return exec.call(this, s);
    });
    return () => longest;
  }

  it("100 KB in an edited argument, a key, a reason or the request is refused (400) with no regex run on it", async () => {
    const start = await send({ action: "start", source: "template", request: REQUEST });
    const adv = await send({ action: "advance" }, start.body.sealed);
    const stepId = adv.body.view.gate.stepId as string;
    const sealed = adv.body.sealed as string;
    const huge = "a ".repeat(50_000);
    const longest = watchRegex();
    const attempts: [string, unknown][] = [
      ["edit value", { action: "decide", stepId, decision: "edit", args: { title: "t", description: huge } }],
      ["edit key", { action: "decide", stepId, decision: "edit", args: { [huge]: 1 } }],
      ["nested value", { action: "decide", stepId, decision: "edit", args: { acceptance_criteria: [huge] } }],
      ["reason", { action: "decide", stepId, decision: "reject", reason: huge }],
      ["request", { action: "start", source: "template", request: huge }],
      ["set_flaky tool", { action: "set_flaky", tool: huge, failFirst: 1 }],
    ];
    for (const [name, action] of attempts) {
      resetRateLimiter();
      const r = await send(action, action && (action as { action: string }).action === "start" ? undefined : sealed);
      expect(r.status, name).toBe(400);
      expect(r.text.length, name).toBeLessThan(2000);
    }
    expect(longest()).toBeLessThan(10_000);
  });

  it("a string at the cap (2000 characters) is judged by the policy like any other, not refused as too long", async () => {
    const start = await send({ action: "start", source: "template", request: REQUEST });
    const adv = await send({ action: "advance" }, start.body.sealed);
    const stepId = adv.body.view.gate.stepId as string;
    const r = await send({ action: "decide", stepId, decision: "edit", args: { title: "t", description: "word ".repeat(400) } }, adv.body.sealed);
    expect(r.status).toBe(400);
    expect(r.body.error.code).not.toBe("bad_request"); // an engine refusal (the arguments are not valid), not the string cap
  });
});

describe("AC-24: caches and offline", () => {
  it("a repeat request does not rebuild the world or the discovered catalog", async () => {
    const start = await send({ action: "start", source: "template", request: REQUEST });
    const adv = await send({ action: "advance" }, start.body.sealed);
    const world = worldBuildCount();
    const catalog = catalogBuildCount();
    let sealed = adv.body.sealed as string;
    for (let i = 0; i < 3; i++) {
      const r = await send({ action: "arm_crash", point: "before_send" }, sealed);
      expect(r.status).toBe(200);
      sealed = r.body.sealed;
    }
    const again = await send({ action: "start", source: "stub", request: "Triage FF-2231 and tell the owning team." });
    expect(again.status).toBe(200);
    expect(worldBuildCount()).toBe(world);
    expect(catalogBuildCount()).toBe(catalog);
  });
});
