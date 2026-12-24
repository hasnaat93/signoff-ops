/**
 * AC-15 through the route handler: whatever is sent in place of a sealed run, the answer is a 400 with a plain message
 * (never a 500, never a stack, never the blob back), and the secret rule is the documented one.
 */
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_BODY_BYTES } from "../../src/domain/api.ts";
import type { RunAction } from "../../src/domain/api.ts";
import { resetSealSecretCache, openSeal, sealState } from "../../src/domain/seal.ts";
import type { RunState } from "../../src/domain/types.ts";
import { resetRateLimiter } from "../../src/api/guard.ts";
import { createRunHandler } from "../../src/api/run.ts";

const SECRET = "seal-api-secret-0123456789-abcdefghijklmnopqr";
const OTHER_SECRET = "another-secret-0123456789-abcdefghijklmnopqrs";
const REQUEST = "Triage the latest open P1 or P2 issue and notify the responsible team.";

function post(action: RunAction, sealed?: string): Request {
  return new Request("https://demo.example.test/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sealed === undefined ? { action } : { action, sealed }) });
}

function client(env: Record<string, string | undefined> = { SEAL_SECRET: SECRET }, sealDataDir?: string) {
  const handler = createRunHandler({ env: () => env, traces: [], ...(sealDataDir === undefined ? {} : { sealDataDir }) });
  async function call(action: RunAction, sealed?: string) {
    resetRateLimiter();
    const res = await handler(post(action, sealed));
    const text = await res.text();
    return { status: res.status, text, body: JSON.parse(text) as any };
  }
  async function ok(action: RunAction, sealed?: string) {
    const r = await call(action, sealed);
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    return { sealed: r.body.sealed as string, view: r.body.view as { status: string; seq: number; gate: { stepId: string } | null; runId: string } };
  }
  return { call, ok };
}

const advance: RunAction = { action: "advance" };

async function gated(c: ReturnType<typeof client>) {
  const s = await c.ok({ action: "start", source: "template", request: REQUEST });
  return c.ok(advance, s.sealed);
}

function opened(blob: string, secret = SECRET): RunState {
  const o = openSeal(blob, secret);
  if (!o.ok) throw new Error(o.reason);
  return o.state;
}

beforeEach(() => resetRateLimiter());

describe("AC-15: a bad blob is a 400, never a 500", () => {
  it("a modified payload, a modified signature, a truncated blob and a foreign blob are bad_seal, and the message says to start a new run", async () => {
    const c = client();
    const good = (await gated(c)).sealed;
    const [payload, sig] = good.split(".") as [string, string];
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    const foreign = sealState(opened(good), OTHER_SECRET);
    const cases: Record<string, string> = {
      "payload changed": `${flip(payload, 20)}.${sig}`,
      "signature changed": `${payload}.${flip(sig, 3)}`,
      "cut off": good.slice(0, Math.floor(good.length / 2)),
      "cut off in the signature": good.slice(0, -5),
      "signed by another secret": foreign,
      "no dot": payload,
      "two dots": `${payload}.${sig}.${sig}`,
      "not base64url": "not a blob!.@@@",
      "empty parts": ".",
      "only a dot and a signature": `.${sig}`,
    };
    for (const [name, blob] of Object.entries(cases)) {
      const r = await c.call(advance, blob);
      expect(r.status, name).toBe(400);
      expect(r.body.error.code, name).toBe("bad_seal");
      expect(r.body.error.message, name).toMatch(/Start a new run/);
      // the blob is never echoed back
      expect(r.text, name).not.toContain(payload.slice(0, 40));
    }
  });

  it("an empty string and a non-string are 400 bad_request or bad_seal, never 500", async () => {
    const c = client();
    expect((await c.call(advance, "")).status).toBe(400);
    resetRateLimiter();
    const res = await createRunHandler({ env: () => ({ SEAL_SECRET: SECRET }), traces: [] })(
      new Request("https://demo.example.test/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: advance, sealed: 12345 }) }),
    );
    expect(res.status).toBe(400);
  });

  it("a blob that is a few hundred KB of junk is 400 (or 413 once it passes the body cap), never 500", async () => {
    const c = client();
    const junk = `${"A".repeat(200_000)}.${"B".repeat(43)}`;
    const r = await c.call(advance, junk);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_seal");
    expect(r.text.length).toBeLessThan(1000);
    const over = await c.call(advance, "A".repeat(MAX_BODY_BYTES + 10));
    expect(over.status).toBe(413);
    expect(over.body.error.code).toBe("too_large");
  });

  it("an older state version is old_version with the 'Start a new run' message", async () => {
    const c = client();
    const good = (await gated(c)).sealed;
    const old = sealState({ ...opened(good), v: 0 } as unknown as RunState, SECRET);
    const r = await c.call(advance, old);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("old_version");
    expect(r.body.error.message).toMatch(/Start a new run/);
  });

  it("a correctly signed state with the wrong shape is a 400, not a crash", async () => {
    const c = client();
    const good = opened((await gated(c)).sealed);
    const wrong: unknown[] = [
      { ...good, status: "bogus" },
      { ...good, steps: "none" },
      { ...good, journal: [{ nope: true }] },
      { ...good, source: "mainframe" },
      { v: good.v },
      [],
      "text",
      null,
    ];
    for (const state of wrong) {
      const r = await c.call(advance, sealState(state as RunState, SECRET));
      expect(r.status, JSON.stringify(state).slice(0, 60)).toBe(400);
      expect(r.body.error.code).toBe("bad_seal");
    }
  });

  it("a state from a local-only driver is refused with a clear message even when the seal is valid", async () => {
    const c = client();
    const good = opened((await gated(c)).sealed);
    const r = await c.call(advance, sealState({ ...good, source: "claude-code" }, SECRET));
    expect(r.status).toBe(400);
    expect(r.body.error.message).toMatch(/local scripts/);
  });

  it("a request body that is not a run request is 400 bad_request and says where, without echoing values", async () => {
    const handler = createRunHandler({ env: () => ({ SEAL_SECRET: SECRET }), traces: [] });
    for (const body of [{}, { action: 1 }, { action: { action: "explode" } }, { action: { action: "decide", stepId: "s1", decision: "maybe" } }, { action: advance, sealed: ["x"] }]) {
      resetRateLimiter();
      const res = await handler(new Request("https://demo.example.test/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      expect(res.status, JSON.stringify(body)).toBe(400);
      const out = await res.json();
      expect(out.error.code).toBe("bad_request");
      expect(JSON.stringify(out)).not.toContain("explode");
      expect(JSON.stringify(out)).not.toContain("maybe");
    }
  });
});

describe("AC-15: the secret rule", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "signoff-seal-"));
    resetSealSecretCache();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    resetSealSecretCache();
  });

  it("on Vercel without SEAL_SECRET every action is 503 not_configured, and nothing is generated", async () => {
    const c = client({ VERCEL: "1" }, dir);
    for (const action of [{ action: "start", source: "template", request: REQUEST }, advance, { action: "reset" }] as RunAction[]) {
      const r = await c.call(action, "x.y");
      expect(r.status).toBe(503);
      expect(r.body.error.code).toBe("not_configured");
      expect(r.body.error.message).toMatch(/SEAL_SECRET/);
    }
    expect(() => readFileSync(join(dir, ".data", "seal-secret"))).toThrow();
  });

  it("on Vercel with SEAL_SECRET it works", async () => {
    const c = client({ VERCEL: "1", SEAL_SECRET: SECRET }, dir);
    const s = await c.ok({ action: "start", source: "template", request: REQUEST });
    expect(opened(s.sealed).runId).toBe(s.view.runId);
  });

  it("locally with no secret, one is created under .data and the next process opens the first one's blobs", async () => {
    const first = client({}, dir);
    const s = await gated(first);
    const file = join(dir, ".data", "seal-secret");
    expect(readFileSync(file, "utf8").trim().length).toBeGreaterThanOrEqual(32);
    resetSealSecretCache(); // a new process
    const second = client({}, dir);
    const next = await second.ok(advance, s.sealed);
    expect(next.view.seq).toBe(s.view.seq + 1);
    // and a blob made under a different secret is refused
    const r = await client({ SEAL_SECRET: OTHER_SECRET }, dir).call(advance, s.sealed);
    expect(r.status).toBe(400);
  });
});

describe("AC-15: what the seal does not do (stated in the About tab), pinned so it cannot change silently", () => {
  it("two tabs fork the lineage: the same blob continued two ways gives two valid, different runs", async () => {
    const c = client();
    const atGate = await gated(c);
    const approved = await c.ok({ action: "decide", stepId: atGate.view.gate!.stepId, decision: "approve" }, atGate.sealed);
    const rejected = await c.ok({ action: "decide", stepId: atGate.view.gate!.stepId, decision: "reject", reason: "other tab" }, atGate.sealed);
    expect(approved.view.seq).toBe(atGate.view.seq + 1);
    expect(rejected.view.seq).toBe(atGate.view.seq + 1);
    expect(opened(approved.sealed).effects).toHaveLength(1);
    expect(opened(rejected.sealed).effects).toHaveLength(0);
    expect(rejected.view.status).toBe("stopped");
    expect(approved.view.status).toBe("awaiting_approval");
  });

  it("an older blob can be sent again (not fresh), and the result is the same lineage point, not a second effect", async () => {
    const c = client();
    const atGate = await gated(c);
    const stepId = atGate.view.gate!.stepId;
    const once = await c.ok({ action: "decide", stepId, decision: "approve" }, atGate.sealed);
    const again = await c.ok({ action: "decide", stepId, decision: "approve" }, atGate.sealed);
    expect(opened(once.sealed).effects).toEqual(opened(again.sealed).effects);
    expect(opened(again.sealed).effects).toHaveLength(1);
  });

  it("the integrity of one lineage holds: a state whose effects were edited by the visitor cannot be sealed by the visitor", async () => {
    const c = client();
    const good = opened((await gated(c)).sealed);
    const edited = { ...good, effects: [] };
    const forged = `${Buffer.from(JSON.stringify(edited)).toString("base64url")}.${"A".repeat(43)}`;
    const r = await c.call(advance, forged);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("bad_seal");
  });
});
