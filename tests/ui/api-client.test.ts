import { describe, expect, it } from "vitest";
import { isRunResponse, mapHttpError, postRun, postVerify } from "../../components/api-client.ts";
import type { FetchLike } from "../../components/api-client.ts";
import { errorCopy } from "../../components/error-copy.ts";
import { awaitingGate } from "./fixtures.ts";

interface Call {
  url: string;
  init: RequestInit;
  body: any;
}

/** A fetch that answers from a list, in order, and records what it was asked. A function entry may throw or wait. */
function mockFetch(answers: Array<Response | Error | ((init: RequestInit) => Promise<Response>)>): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  let n = 0;
  const f: FetchLike = async (url, init = {}) => {
    calls.push({ url, init, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const a = answers[Math.min(n++, answers.length - 1)];
    if (a instanceof Error) throw a;
    if (typeof a === "function") return a(init);
    return a;
  };
  return { fetch: f, calls };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const apiError = (status: number, code: string, message = "m", extra: Record<string, unknown> = {}) => json(status, { error: { code, message, ...extra } });
const OK = { sealed: "sealed-blob-1", view: awaitingGate };

describe("postRun", () => {
  it("posts the action and the sealed blob as JSON and returns the response", async () => {
    const { fetch, calls } = mockFetch([json(200, OK)]);
    const res = await postRun({ action: "advance" }, "blob-0", fetch);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.response.sealed).toBe("sealed-blob-1");
      expect(res.response.view.runId).toBe(awaitingGate.runId);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/run");
    expect(calls[0].init.method).toBe("POST");
    expect((calls[0].init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(calls[0].body).toEqual({ action: { action: "advance" }, sealed: "blob-0" });
  });

  it("leaves `sealed` out of a start request", async () => {
    const { fetch, calls } = mockFetch([json(200, OK)]);
    await postRun({ action: "start", source: "template", request: "latest P2" }, undefined, fetch);
    expect(Object.keys(calls[0].body)).toEqual(["action"]);
  });

  it("AC-23: a rejected seal shows the stale-state sentence and offers a new run", async () => {
    for (const code of ["bad_seal", "old_version"]) {
      const { fetch } = mockFetch([apiError(400, code, "state could not be verified")]);
      const res = await postRun({ action: "advance" }, "x", fetch);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(code);
        expect(errorCopy(res.error).body).toBe("This saved run was modified or came from another deployment. Start a new run.");
        expect(errorCopy(res.error).action).toBe("new-run");
      }
    }
  });

  it("maps too large (413) and not configured (503)", async () => {
    const big = await postRun({ action: "advance" }, "x", mockFetch([apiError(413, "too_large", "body too large")]).fetch);
    expect(big.ok === false && big.error.code).toBe("too_large");
    const nc = await postRun({ action: "advance" }, "x", mockFetch([apiError(503, "not_configured", "no secret")]).fetch);
    expect(nc.ok === false && nc.error.code).toBe("not_configured");
    expect(nc.ok === false && errorCopy(nc.error).action).toBe("none");
  });

  it("rate limited: takes retry-after from the body, then from the header", async () => {
    const fromBody = await postRun({ action: "advance" }, "x", mockFetch([apiError(429, "rate_limited", "slow down", { retryAfterSeconds: 17 })]).fetch);
    expect(fromBody.ok === false && fromBody.error).toEqual({ code: "rate_limited", message: "slow down", retryAfterSeconds: 17 });

    const fromHeader = await postRun(
      { action: "advance" },
      "x",
      mockFetch([new Response(JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }), { status: 429, headers: { "retry-after": "42" } })]).fetch,
    );
    expect(fromHeader.ok === false && fromHeader.error.retryAfterSeconds).toBe(42);
    expect(fromHeader.ok === false && errorCopy(fromHeader.error).body).toBe("Too many requests. Try again in 42 seconds.");
    expect(fromHeader.ok === false && errorCopy(fromHeader.error).action).toBe("retry");

    // a platform 429 with no JSON body still reads as rate limited
    const bare = await postRun({ action: "advance" }, "x", mockFetch([new Response("slow", { status: 429, headers: { "retry-after": "3" } })]).fetch);
    expect(bare.ok === false && bare.error).toEqual({ code: "rate_limited", retryAfterSeconds: 3 });
  });

  it("ignores a garbage retry-after value", () => {
    expect(mapHttpError(429, undefined, "soon").retryAfterSeconds).toBeUndefined();
    expect(mapHttpError(429, undefined, "-5").retryAfterSeconds).toBeUndefined();
    expect(mapHttpError(429, undefined, "2.2").retryAfterSeconds).toBe(3);
  });

  it("an engine refusal (400 with another code) is shown as a refused request with the server's words", async () => {
    const res = await postRun({ action: "retry" }, "x", mockFetch([apiError(400, "not_crashed", "The run has not crashed.")]).fetch);
    expect(res.ok === false && res.error).toEqual({ code: "bad_request", message: "The run has not crashed." });
  });

  it("a network failure is `offline` and carries no state change", async () => {
    const { fetch, calls } = mockFetch([new TypeError("Failed to fetch")]);
    const res = await postRun({ action: "advance" }, "x", fetch);
    expect(res).toEqual({ ok: false, error: { code: "offline" } });
    expect(calls).toHaveLength(1);
    expect(errorCopy({ code: "offline" }).body).toBe("No connection. Your run is kept in this browser. Try again.");
  });

  it("a request that never answers ends as a plain error after the timeout", async () => {
    const hang = (init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const res = await postRun({ action: "advance" }, "x", mockFetch([hang]).fetch, 20);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.code).toBe("internal");
      expect(res.error.message).toMatch(/too long/);
    }
  });

  it("a proxy error page (HTML, 502) is an internal error, not a crash", async () => {
    const res = await postRun({ action: "advance" }, "x", mockFetch([new Response("<html>Bad gateway</html>", { status: 502 })]).fetch);
    expect(res.ok === false && res.error.code).toBe("internal");
    expect(res.ok === false && res.status).toBe(502);
  });

  it("a 200 whose body is not a run response is an internal error", async () => {
    for (const body of [{}, { sealed: "", view: awaitingGate }, { sealed: "x", view: { runId: "r" } }, "text"]) {
      const res = await postRun({ action: "advance" }, "x", mockFetch([json(200, body)]).fetch);
      expect(res.ok === false && res.error.code).toBe("internal");
    }
    expect(isRunResponse(OK)).toBe(true);
  });

  it("a 200 with an empty body is an internal error", async () => {
    const res = await postRun({ action: "advance" }, "x", mockFetch([new Response("", { status: 200 })]).fetch);
    expect(res.ok === false && res.error.code).toBe("internal");
  });
});

describe("postVerify", () => {
  it("posts the journal array and returns the first bad index", async () => {
    const { fetch, calls } = mockFetch([json(200, { ok: false, firstBadIndex: 3, reason: "entry 3 does not link to entry 2" })]);
    const res = await postVerify([{ i: 0 }, { i: 1 }], fetch);
    expect(calls[0].url).toBe("/api/verify");
    expect(calls[0].body).toEqual({ journal: [{ i: 0 }, { i: 1 }] });
    expect(res).toEqual({ ok: true, result: { ok: false, firstBadIndex: 3, reason: "entry 3 does not link to entry 2" } });
  });

  it("an intact chain has no index", async () => {
    const res = await postVerify([], mockFetch([json(200, { ok: true })]).fetch);
    expect(res).toEqual({ ok: true, result: { ok: true } });
  });

  it("maps errors the same way as run (offline, rate limit, bad request)", async () => {
    expect((await postVerify([], mockFetch([new TypeError("x")]).fetch)).ok).toBe(false);
    const rl = await postVerify([], mockFetch([apiError(429, "rate_limited", "x", { retryAfterSeconds: 5 })]).fetch);
    expect(rl.ok === false && rl.error.retryAfterSeconds).toBe(5);
    const bad = await postVerify([], mockFetch([apiError(400, "bad_request", "too many entries")]).fetch);
    expect(bad.ok === false && bad.error).toEqual({ code: "bad_request", message: "too many entries" });
    const junk = await postVerify([], mockFetch([json(200, { fine: true })]).fetch);
    expect(junk.ok === false && junk.error.code).toBe("internal");
  });
});
