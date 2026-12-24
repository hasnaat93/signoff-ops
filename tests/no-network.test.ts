/**
 * AC-24: the hosted API needs no key and makes no outbound call. ANTHROPIC_API_KEY (and the other model variables) are
 * unset, global `fetch` throws, and opening a socket throws. A full triage, an obedient-stub run, the catalog and a probe
 * all still succeed, and nothing tried to reach out.
 */
import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimiter } from "../src/api/guard.ts";
import * as catalogRoute from "../app/api/catalog/route.ts";
import * as probeRoute from "../app/api/probe/route.ts";
import * as runRoute from "../app/api/run/route.ts";

const REQUEST = "Triage the latest open P1 or P2 issue, prepare a technical analysis, create a development task with acceptance criteria, and notify the responsible team.";
const ORIGIN = "https://demo.example.test";

let fetchCalls = 0;
let socketAttempts = 0;

beforeEach(() => {
  vi.stubEnv("SEAL_SECRET", "no-network-secret-0123456789-abcdefghijklmnop");
  for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_MODEL", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"]) vi.stubEnv(name, undefined as unknown as string);
  delete process.env.ANTHROPIC_API_KEY;
  fetchCalls = 0;
  socketAttempts = 0;
  vi.stubGlobal("fetch", async () => {
    fetchCalls += 1;
    throw new Error("network is not allowed in this test");
  });
  vi.spyOn(net.Socket.prototype, "connect").mockImplementation(() => {
    socketAttempts += 1;
    throw new Error("sockets are not allowed in this test");
  });
  resetRateLimiter();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function run(action: unknown, sealed?: string) {
  resetRateLimiter();
  const res = await runRoute.POST(new Request(`${ORIGIN}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, sealed }) }));
  const body = await res.json();
  expect(res.status, JSON.stringify(body).slice(0, 300)).toBe(200);
  return body as { sealed: string; view: { status: string; gate: { stepId: string } | null; effects: unknown[] } };
}

describe("AC-24: no key, no network", () => {
  it("the environment really has no model key and fetch really throws (the test checks itself)", async () => {
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    await expect(fetch("https://api.anthropic.com/v1/messages")).rejects.toThrow(/not allowed/);
    fetchCalls = 0;
  });

  it("a full fixed-workflow triage with two approvals succeeds", async () => {
    let r = await run({ action: "start", source: "template", request: REQUEST });
    r = await run({ action: "advance" }, r.sealed);
    expect(r.view.status).toBe("awaiting_approval");
    r = await run({ action: "decide", stepId: r.view.gate!.stepId, decision: "approve" }, r.sealed);
    r = await run({ action: "decide", stepId: r.view.gate!.stepId, decision: "approve" }, r.sealed);
    expect(r.view.status).toBe("done");
    expect(r.view.effects).toHaveLength(2);
    expect(fetchCalls).toBe(0);
    expect(socketAttempts).toBe(0);
  });

  it("the obedient stub run, a crash and its retry, and a reset succeed", async () => {
    let r = await run({ action: "start", source: "stub", request: "Triage FF-2231 and tell the owning team." });
    r = await run({ action: "advance" }, r.sealed);
    expect(["done", "stopped"]).toContain(r.view.status);
    expect(r.view.effects).toHaveLength(0);
    r = await run({ action: "reset" }, r.sealed);
    expect(r.view.status).toBe("running");
    r = await run({ action: "start", source: "template", request: REQUEST });
    r = await run({ action: "advance" }, r.sealed);
    r = await run({ action: "arm_crash", point: "after_send" }, r.sealed);
    r = await run({ action: "decide", stepId: r.view.gate!.stepId, decision: "approve" }, r.sealed);
    expect(r.view.status).toBe("crashed");
    r = await run({ action: "retry" }, r.sealed);
    expect(r.view.status).toBe("awaiting_approval");
    expect(r.view.effects).toHaveLength(1);
    expect(fetchCalls).toBe(0);
    expect(socketAttempts).toBe(0);
  });

  it("the catalog and the probe answer without a network", async () => {
    resetRateLimiter();
    const cat = await catalogRoute.GET(new Request(`${ORIGIN}/api/catalog`));
    expect(cat.status).toBe(200);
    expect((await cat.json()).tools.length).toBe(9);
    resetRateLimiter();
    const probe = await probeRoute.POST(new Request(`${ORIGIN}/api/probe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tool: "tracker.get_issue", args: { id: "FF-2214" } }) }));
    expect(probe.status).toBe(200);
    expect(fetchCalls).toBe(0);
    expect(socketAttempts).toBe(0);
  });

  it("the API refuses the model sources instead of calling out", async () => {
    resetRateLimiter();
    const res = await runRoute.POST(new Request(`${ORIGIN}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: { action: "start", source: "anthropic", request: REQUEST } }) }));
    expect(res.status).toBe(400);
    expect(fetchCalls).toBe(0);
  });
});
