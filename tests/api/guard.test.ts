import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BODY_BYTES, MAX_JSON_DEPTH, MAX_PROBE_ARGS_BYTES, RATE_LIMIT_PER_MINUTE } from "../../src/domain/api.ts";
import {
  assertStringCaps,
  checkProbeArgsSize,
  checkRequest,
  createRateLimiter,
  jsonDepth,
  resetRateLimiter,
} from "../../src/api/guard.ts";

const URL_RUN = "https://demo.example.test/api/run";
const T0 = 1_700_000_000_000;

function post(body: string | null, headers: Record<string, string> = {}, url = URL_RUN): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body ?? undefined,
  });
}
function nested(depth: number): string {
  return `${"[".repeat(depth)}${"]".repeat(depth)}`;
}

beforeEach(() => resetRateLimiter());

describe("guard: content type and origin", () => {
  it("AC-24: a JSON POST from the same origin, or with no Origin header, passes and returns the parsed body", () => {
    const body = JSON.stringify({ action: { action: "advance" } });
    expect(checkRequest(post(body), body, { now: T0 })).toEqual({ ok: true, json: { action: { action: "advance" } } });
    expect(checkRequest(post(body, { origin: "https://demo.example.test" }), body, { now: T0 }).ok).toBe(true);
    expect(checkRequest(post(body, { "content-type": "application/json; charset=utf-8" }), body, { now: T0 }).ok).toBe(true);
    expect(checkRequest(post(body, { "content-type": "Application/JSON" }), body, { now: T0 }).ok).toBe(true);
  });

  it("AC-24: a POST that is not application/json is 415", () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", "text/json", ""]) {
      const r = checkRequest(post("{}", { "content-type": type }), "{}", { now: T0 });
      expect(r, type).toMatchObject({ ok: false, status: 415, code: "unsupported_media_type" });
    }
    const missing = new Request(URL_RUN, { method: "POST", body: "{}" }); // fetch adds text/plain for a string body
    expect(checkRequest(missing, "{}", { now: T0 })).toMatchObject({ ok: false, status: 415 });
    const none = new Request(URL_RUN, { method: "POST" });
    expect(checkRequest(none, "", { now: T0 })).toMatchObject({ ok: false, status: 415 });
  });

  it("AC-24: an Origin that is not the request host is 403, including null, other ports, other hosts and junk", () => {
    for (const origin of [
      "https://evil.example.org",
      "https://demo.example.test.evil.org",
      "https://demo.example.test:8443",
      "http://localhost:3000",
      "null",
      "not a url",
    ]) {
      const r = checkRequest(post("{}", { origin }), "{}", { now: T0 });
      expect(r, origin).toMatchObject({ ok: false, status: 403, code: "forbidden_origin" });
    }
  });

  it("AC-24: the origin check compares host and port with the request URL, so local use works", () => {
    const local = post("{}", { origin: "http://localhost:3000" }, "http://localhost:3000/api/run");
    expect(checkRequest(local, "{}", { now: T0 }).ok).toBe(true);
    const otherPort = post("{}", { origin: "http://localhost:3001" }, "http://localhost:3000/api/run");
    expect(checkRequest(otherPort, "{}", { now: T0 })).toMatchObject({ ok: false, status: 403 });
  });

  it("AC-24: when the platform passes an internal URL, the Host or X-Forwarded-Host header names the real host", () => {
    const internal = "http://127.0.0.1:3000/api/run";
    const viaForwarded = post("{}", { origin: "https://demo.example.test", "x-forwarded-host": "demo.example.test" }, internal);
    expect(checkRequest(viaForwarded, "{}", { now: T0 }).ok).toBe(true);
    const wrongHost = post("{}", { origin: "https://evil.example.org", "x-forwarded-host": "demo.example.test" }, internal);
    expect(checkRequest(wrongHost, "{}", { now: T0 })).toMatchObject({ ok: false, status: 403 });
  });

  it("a GET needs no content type and no body", () => {
    const get = new Request("https://demo.example.test/api/catalog");
    expect(checkRequest(get, null, { now: T0 })).toEqual({ ok: true });
    const crossGet = new Request("https://demo.example.test/api/catalog", { headers: { origin: "https://evil.example.org" } });
    expect(checkRequest(crossGet, null, { now: T0 })).toMatchObject({ ok: false, status: 403 });
  });
});

describe("guard: body size", () => {
  it("AC-24: a body over 256 KB is 413, by bytes (multi-byte characters count), and exactly 256 KB passes the size rule", () => {
    const pad = (bytes: number) => JSON.stringify({ a: "x".repeat(bytes - 8) });
    const atCap = pad(MAX_BODY_BYTES);
    expect(Buffer.byteLength(atCap)).toBe(MAX_BODY_BYTES);
    expect(checkRequest(post(atCap), atCap, { now: T0 }).ok).toBe(true);
    const over = pad(MAX_BODY_BYTES + 1);
    expect(checkRequest(post(over), over, { now: T0 })).toMatchObject({ ok: false, status: 413, code: "too_large" });
    // 100k two-byte characters: 100k characters but 200k bytes is fine; 140k of them is 280k bytes and is refused
    const ok2 = JSON.stringify({ a: "\u00e9".repeat(100_000) });
    expect(checkRequest(post(ok2), ok2, { now: T0 }).ok).toBe(true);
    const big2 = JSON.stringify({ a: "\u00e9".repeat(140_000) });
    expect(big2.length).toBeLessThan(MAX_BODY_BYTES);
    expect(checkRequest(post(big2), big2, { now: T0 })).toMatchObject({ ok: false, status: 413 });
  });

  it("AC-24: a declared content-length over the cap is refused before the body is read", () => {
    const req = post(null, { "content-length": String(MAX_BODY_BYTES + 1) });
    expect(checkRequest(req, null, { now: T0 })).toMatchObject({ ok: false, status: 413, code: "too_large" });
    const small = post(null, { "content-length": "20" });
    expect(checkRequest(small, null, { now: T0 }).ok).toBe(true);
  });
});

describe("guard: JSON depth and validity", () => {
  it("AC-24: nesting of 8 passes, 9 is 400, also for objects and when hidden after strings that contain brackets", () => {
    expect(checkRequest(post(nested(MAX_JSON_DEPTH)), nested(MAX_JSON_DEPTH), { now: T0 }).ok).toBe(true);
    const deeper = nested(MAX_JSON_DEPTH + 1);
    expect(checkRequest(post(deeper), deeper, { now: T0 })).toMatchObject({ ok: false, status: 400, code: "bad_request" });
    const objects = `${'{"a":'.repeat(MAX_JSON_DEPTH + 1)}1${"}".repeat(MAX_JSON_DEPTH + 1)}`;
    expect(checkRequest(post(objects), objects, { now: T0 })).toMatchObject({ ok: false, status: 400 });
    // brackets inside strings are not nesting, and an escaped quote does not end the string
    const inString = JSON.stringify({ a: "[[[[[[[[[[[[[[[[[[[[ \" [[[[[[[[[[ {{{{{{{{{{{{" });
    expect(checkRequest(post(inString), inString, { now: T0 }).ok).toBe(true);
  });

  it("AC-24: a very deep document is refused without overflowing the stack", () => {
    const hostile = nested(MAX_BODY_BYTES / 2);
    expect(hostile.length).toBe(MAX_BODY_BYTES);
    expect(checkRequest(post(hostile), hostile, { now: T0 })).toMatchObject({ ok: false, status: 400 });
  });

  it("AC-24: invalid JSON is 400", () => {
    for (const text of ["", "{", "nope", '{"a":1,}', "{'a':1}"]) {
      expect(checkRequest(post(text), text, { now: T0 }), text).toMatchObject({ ok: false, status: 400, code: "bad_request" });
    }
  });

  it("jsonDepth counts containers only and is iterative", () => {
    expect(jsonDepth(1)).toBe(0);
    expect(jsonDepth("text")).toBe(0);
    expect(jsonDepth(null)).toBe(0);
    expect(jsonDepth({})).toBe(1);
    expect(jsonDepth([])).toBe(1);
    expect(jsonDepth({ a: [1, { b: 2 }] })).toBe(3);
    expect(jsonDepth({ a: 1, b: { c: { d: [] } } })).toBe(4);
    let deep: unknown = 0;
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(jsonDepth(deep)).toBe(100_000);
    // text depth and value depth agree on the boundary
    expect(jsonDepth(JSON.parse(nested(MAX_JSON_DEPTH)))).toBe(MAX_JSON_DEPTH);
  });
});

describe("guard: rate limit", () => {
  it("AC-24: the 31st request from one IP inside a minute is 429 with Retry-After, other IPs are unaffected", () => {
    const req = (ip: string) => post("{}", { "x-forwarded-for": ip });
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) {
      expect(checkRequest(req("203.0.113.5"), "{}", { now: T0 }).ok, `request ${i + 1}`).toBe(true);
    }
    const limited = checkRequest(req("203.0.113.5"), "{}", { now: T0 });
    expect(limited).toMatchObject({ ok: false, status: 429, code: "rate_limited" });
    expect(limited.retryAfterSeconds).toBe(2); // 30 a minute is one token every 2 s
    expect(checkRequest(req("203.0.113.6"), "{}", { now: T0 }).ok).toBe(true);
  });

  it("AC-24: tokens come back with time: after 2 s one request passes, after a minute the bucket is full", () => {
    const req = () => post("{}", { "x-forwarded-for": "198.51.100.9" });
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) checkRequest(req(), "{}", { now: T0 });
    expect(checkRequest(req(), "{}", { now: T0 + 1000 })).toMatchObject({ ok: false, status: 429 });
    expect(checkRequest(req(), "{}", { now: T0 + 2000 }).ok).toBe(true);
    expect(checkRequest(req(), "{}", { now: T0 + 2000 })).toMatchObject({ ok: false, status: 429 });
    let passed = 0;
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE + 5; i++) if (checkRequest(req(), "{}", { now: T0 + 90_000 }).ok) passed++;
    expect(passed).toBe(RATE_LIMIT_PER_MINUTE);
  });

  it("AC-24: the IP is the first x-forwarded-for entry; no header shares one 'unknown' bucket", () => {
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) {
      checkRequest(post("{}", { "x-forwarded-for": "192.0.2.1, 10.0.0.1" }), "{}", { now: T0 });
    }
    // same first entry, different proxy chain: still limited
    expect(checkRequest(post("{}", { "x-forwarded-for": "192.0.2.1, 10.9.9.9" }), "{}", { now: T0 })).toMatchObject({ status: 429 });
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) checkRequest(post("{}"), "{}", { now: T0 });
    expect(checkRequest(post("{}"), "{}", { now: T0 })).toMatchObject({ status: 429 });
    expect(checkRequest(post("{}", { "x-forwarded-for": "   " }), "{}", { now: T0 })).toMatchObject({ status: 429 }); // blank counts as unknown
  });

  it("AC-24: resetRateLimiter empties the shared bucket", () => {
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE + 1; i++) checkRequest(post("{}"), "{}", { now: T0 });
    expect(checkRequest(post("{}"), "{}", { now: T0 }).ok).toBe(false);
    resetRateLimiter();
    expect(checkRequest(post("{}"), "{}", { now: T0 }).ok).toBe(true);
  });

  it("createRateLimiter: capacity, refill, retry hint and a bounded number of tracked keys", () => {
    let t = 0;
    const limiter = createRateLimiter({ perMinute: 6, now: () => t });
    for (let i = 0; i < 6; i++) expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a")).toEqual({ ok: false, retryAfterSeconds: 10 });
    t = 4000;
    expect(limiter.take("a")).toEqual({ ok: false, retryAfterSeconds: 6 });
    t = 10_000;
    expect(limiter.take("a").ok).toBe(true);
    expect(limiter.take("a").ok).toBe(false);
    // never more than capacity, however long the wait
    t = 10_000_000;
    let passed = 0;
    for (let i = 0; i < 20; i++) if (limiter.take("a").ok) passed++;
    expect(passed).toBe(6);
    // many keys do not grow the table without bound
    for (let i = 0; i < 20_000; i++) limiter.take(`ip-${i}`);
    expect(limiter.size()).toBeLessThanOrEqual(5000);
    limiter.reset();
    expect(limiter.size()).toBe(0);
  });

  it("an invalid request still spends a token, so junk cannot be sent for free", () => {
    for (let i = 0; i < RATE_LIMIT_PER_MINUTE; i++) checkRequest(post("nope"), "nope", { now: T0 });
    expect(checkRequest(post("{}"), "{}", { now: T0 })).toMatchObject({ ok: false, status: 429 });
  });
});

describe("guard: string caps and probe size", () => {
  const spies: ReturnType<typeof vi.spyOn>[] = [];
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
  });
  /**
   * Records every regular-expression operation: how many, and the longest string any of them was given.
   * (The Headers class of the runtime tests short header NAMES against a regex; that is expected and harmless.)
   */
  function watchRegex(): () => { calls: number; longestInput: number } {
    const seen = { calls: 0, longestInput: 0 };
    const proto = RegExp.prototype as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>;
    for (const key of ["exec", "test", Symbol.match, Symbol.matchAll, Symbol.replace, Symbol.search, Symbol.split]) {
      const original = proto[key]!;
      const spy = vi.spyOn(proto, key as string).mockImplementation(function (this: unknown, ...args: unknown[]) {
        seen.calls++;
        const input = args[0];
        if (typeof input === "string") seen.longestInput = Math.max(seen.longestInput, input.length);
        return original.apply(this, args);
      });
      spies.push(spy as unknown as ReturnType<typeof vi.spyOn>);
    }
    return () => ({ ...seen });
  }

  it("AC-24: assertStringCaps finds a long string anywhere, in values, arrays and keys, and reports where", () => {
    expect(assertStringCaps({ a: "x".repeat(10), b: ["y", { c: "z" }] }, 10)).toEqual({ ok: true });
    expect(assertStringCaps({ a: "x".repeat(11) }, 10)).toEqual({ ok: false, path: "$.a", length: 11 });
    expect(assertStringCaps({ a: ["ok", { b: "x".repeat(11) }] }, 10)).toEqual({ ok: false, path: "$.a[1].b", length: 11 });
    expect(assertStringCaps(["x".repeat(11)], 10)).toEqual({ ok: false, path: "$[0]", length: 11 });
    expect(assertStringCaps({ ["k".repeat(11)]: 1 }, 10)).toMatchObject({ ok: false, length: 11 });
    expect(assertStringCaps("x".repeat(11), 10)).toEqual({ ok: false, path: "$", length: 11 });
    expect(assertStringCaps(null, 10)).toEqual({ ok: true });
    expect(assertStringCaps(12345678901234, 10)).toEqual({ ok: true });
    let deep: unknown = "x".repeat(11);
    for (let i = 0; i < 50_000; i++) deep = [deep];
    expect(assertStringCaps(deep, 10)).toMatchObject({ ok: false, length: 11 });
  });

  it("AC-24: a 100 KB string is refused without any regular expression running on it", () => {
    const big = "A".repeat(100 * 1024);
    const body = JSON.stringify({ action: { action: "start", request: big } });
    const request = post(body, { "x-forwarded-for": "203.0.113.77" }); // built before watching: constructing a Request is not the guard
    const seen = watchRegex();

    const capped = assertStringCaps({ action: { request: big } }, 2000);
    const afterCaps = seen();
    const probe = checkProbeArgsSize({ text: big });
    const afterProbe = seen();
    const guarded = checkRequest(request, body, { now: T0 });
    const afterGuard = seen();
    for (const spy of spies.splice(0)) spy.mockRestore();

    expect(capped).toMatchObject({ ok: false, path: "$.action.request", length: 100 * 1024 });
    expect(afterCaps.calls).toBe(0);
    expect(probe).toMatchObject({ ok: false, status: 400 });
    expect(afterProbe.calls).toBe(0);
    expect(guarded.ok).toBe(true); // under the 256 KB body cap: the string caps are the handler's job
    expect(afterGuard.longestInput).toBeLessThan(100); // only short header names ever met a regex; the 100 KB string never did
  });

  it("the regex watcher really sees regex use and input length (so the zero above means something)", () => {
    const seen = watchRegex();
    "abc".replace(/b/, "x");
    /a/.test("a".repeat(500));
    "a,b".split(/,/);
    const result = seen();
    for (const spy of spies.splice(0)) spy.mockRestore();
    expect(result.calls).toBeGreaterThanOrEqual(3);
    expect(result.longestInput).toBeGreaterThanOrEqual(500);
  });

  it("AC-24: probe arguments over 4 KB are 400; 4 KB exactly passes", () => {
    const sizeOf = (args: unknown) => Buffer.byteLength(JSON.stringify(args));
    const filler = (n: number) => ({ q: "x".repeat(n - sizeOf({ q: "" })) });
    expect(sizeOf(filler(MAX_PROBE_ARGS_BYTES))).toBe(MAX_PROBE_ARGS_BYTES);
    expect(checkProbeArgsSize(filler(MAX_PROBE_ARGS_BYTES))).toEqual({ ok: true });
    expect(checkProbeArgsSize(filler(MAX_PROBE_ARGS_BYTES + 1))).toMatchObject({ ok: false, status: 400, code: "bad_request" });
    // bytes, not characters
    expect(checkProbeArgsSize({ q: "\u00e9".repeat(2100) })).toMatchObject({ ok: false, status: 400 });
    expect(checkProbeArgsSize({})).toEqual({ ok: true });
  });

  it("AC-24: probe arguments that cannot be serialised are 400, not an exception", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(checkProbeArgsSize(circular)).toMatchObject({ ok: false, status: 400 });
    expect(checkProbeArgsSize({ n: 1n })).toMatchObject({ ok: false, status: 400 });
    expect(checkProbeArgsSize(undefined)).toMatchObject({ ok: false, status: 400 });
  });
});
