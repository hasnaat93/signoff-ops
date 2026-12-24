import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { MAX_STATE_BYTES, SEAL_HEADER_VERSION } from "../../src/domain/api.ts";
import { openSeal, sealState } from "../../src/domain/seal.ts";
import { RunStateSchema, STATE_VERSION } from "../../src/domain/types.ts";
import type { RunState } from "../../src/domain/types.ts";

const SECRET = "test-secret-0123456789abcdef0123456789";

function sampleState(extra: Partial<RunState> = {}): RunState {
  return RunStateSchema.parse({
    v: STATE_VERSION,
    runId: "run-1",
    seq: 3,
    source: "template",
    variant: "standard",
    request: "Triage the open issues \u2014 caf\u00e9 \u{1F680}",
    startedAt: "2026-01-05T09:00:00.000Z",
    plan: [],
    messages: [],
    steps: [],
    approvals: [],
    journal: [],
    effects: [],
    cursor: 0,
    status: "running",
    limitsUsed: { modelSteps: 1, toolCalls: 2, reads: 2, writes: 0 },
    ...extra,
  });
}

/** Seals arbitrary bytes the way sealState does, so a test can sign a payload that is not a valid state. */
function signRaw(payload: Buffer, secret = SECRET): string {
  const sig = createHmac("sha256", secret).update(SEAL_HEADER_VERSION).update(payload).digest();
  return `${payload.toString("base64url")}.${sig.toString("base64url")}`;
}
function signJson(value: unknown, secret = SECRET): string {
  return signRaw(Buffer.from(JSON.stringify(value), "utf8"), secret);
}

describe("sealed state", () => {
  it("AC-15: seal has the documented shape and round-trips", () => {
    const state = sampleState();
    const blob = sealState(state, SECRET);
    const [payload, sig, ...rest] = blob.split(".");
    expect(rest).toEqual([]);
    expect(Buffer.from(payload!, "base64url").toString("utf8")).toBe(JSON.stringify(state));
    expect(sig).toBe(
      createHmac("sha256", SECRET).update(`signoff-ops/v1|${JSON.stringify(state)}`).digest("base64url"),
    );
    const opened = openSeal(blob, SECRET);
    expect(opened).toEqual({ ok: true, state });
  });

  it("AC-15: a flipped byte in the payload or the signature is bad_signature", () => {
    const blob = sealState(sampleState(), SECRET);
    const dot = blob.indexOf(".");
    const flip = (i: number) => {
      const c = blob[i]!;
      const swap = c === "A" ? "B" : "A";
      return blob.slice(0, i) + swap + blob.slice(i + 1);
    };
    expect(openSeal(flip(10), SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    expect(openSeal(flip(dot + 5), SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    // the same state with one field changed, re-encoded without re-signing
    const forged = Buffer.from(JSON.stringify(sampleState({ status: "done" })), "utf8").toString("base64url") + blob.slice(dot);
    expect(openSeal(forged, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("AC-15: truncated, doubled, empty and non-base64url blobs are refused without throwing", () => {
    const blob = sealState(sampleState(), SECRET);
    const dot = blob.indexOf(".");
    expect(openSeal(blob.slice(0, blob.length - 4), SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    expect(openSeal(blob.slice(0, dot), SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(blob.slice(0, dot + 1), SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    expect(openSeal(blob.slice(0, 20), SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(`${blob}.${blob}`, SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal("", SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(".", SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal("not a seal.at all!", SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(`${"A".repeat(5)}.${"A".repeat(43)}`, SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(undefined as unknown as string, SECRET)).toEqual({ ok: false, reason: "bad_format" });
    expect(openSeal(JSON.stringify(sampleState()), SECRET)).toEqual({ ok: false, reason: "bad_format" });
  });

  it("AC-15: a blob sealed with another secret is bad_signature, even with a valid state inside", () => {
    const foreign = sealState(sampleState(), "another-secret-0123456789abcdef012345");
    expect(openSeal(foreign, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
    expect(openSeal(foreign, "another-secret-0123456789abcdef012345").ok).toBe(true);
  });

  it("AC-15: oversize is refused as too_large, signed or not, before any parse", () => {
    const parse = vi.spyOn(JSON, "parse");
    try {
      const signedBig = signRaw(Buffer.alloc(MAX_STATE_BYTES + 1, 0x20));
      expect(openSeal(signedBig, SECRET)).toEqual({ ok: false, reason: "too_large" });
      const unsignedHuge = `${"A".repeat(MAX_STATE_BYTES * 2)}.${"A".repeat(43)}`;
      expect(openSeal(unsignedHuge, SECRET)).toEqual({ ok: false, reason: "too_large" });
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it("AC-15: a state of exactly the size cap is still accepted by the size rule", () => {
    // padded with spaces: valid JSON whitespace, so only the schema decides
    const body = Buffer.from(JSON.stringify(sampleState()), "utf8");
    const padded = Buffer.concat([body, Buffer.alloc(MAX_STATE_BYTES - body.length, 0x20)]);
    expect(padded.length).toBe(MAX_STATE_BYTES);
    expect(openSeal(signRaw(padded), SECRET).ok).toBe(true);
  });

  it("AC-15: an older version number is old_version, not a schema crash", () => {
    const old = { ...sampleState(), v: 0 };
    expect(openSeal(signJson(old), SECRET)).toEqual({ ok: false, reason: "old_version" });
    // an old document with a totally different shape is still reported as old, not bad_schema
    expect(openSeal(signJson({ v: -3, unrelated: true }), SECRET)).toEqual({ ok: false, reason: "old_version" });
  });

  it("AC-15: a newer or missing version, a wrong shape and non-objects are bad_schema", () => {
    expect(openSeal(signJson({ ...sampleState(), v: STATE_VERSION + 1 }), SECRET)).toEqual({ ok: false, reason: "bad_schema" });
    const { v: _v, ...noVersion } = sampleState();
    expect(openSeal(signJson(noVersion), SECRET)).toEqual({ ok: false, reason: "bad_schema" });
    expect(openSeal(signJson({ ...sampleState(), status: "exploded" }), SECRET)).toEqual({ ok: false, reason: "bad_schema" });
    expect(openSeal(signJson({ ...sampleState(), seq: "3" }), SECRET)).toEqual({ ok: false, reason: "bad_schema" });
    expect(openSeal(signJson({ ...sampleState(), journal: "none" }), SECRET)).toEqual({ ok: false, reason: "bad_schema" });
    for (const value of [null, 7, "text", [], [sampleState()]]) {
      expect(openSeal(signJson(value), SECRET), JSON.stringify(value)).toEqual({ ok: false, reason: "bad_schema" });
    }
  });

  it("AC-15: the signature is verified before JSON.parse: invalid JSON is bad_signature unsigned, bad_json only when correctly signed", () => {
    const garbage = Buffer.from("{ this is not json", "utf8");
    const unsigned = `${garbage.toString("base64url")}.${"A".repeat(43)}`;
    const wrongSecret = signRaw(garbage, "someone-elses-secret-0123456789abcdef");
    const signed = signRaw(garbage);

    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(openSeal(unsigned, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
      expect(openSeal(wrongSecret, SECRET)).toEqual({ ok: false, reason: "bad_signature" });
      expect(parse).not.toHaveBeenCalled();
      expect(openSeal(signed, SECRET)).toEqual({ ok: false, reason: "bad_json" });
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("AC-15: defaults from the schema are applied on open, and invalid UTF-8 and empty payloads do not throw", () => {
    const { editedUnderRecording: _e, finishCorrections: _f, usage: _u, ...bare } = sampleState();
    const opened = openSeal(signJson(bare), SECRET);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.state.editedUnderRecording).toBe(false);
      expect(opened.state.finishCorrections).toBe(0);
      expect(opened.state.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    }
    expect(openSeal(signRaw(Buffer.from([0xff, 0xfe, 0xfd])), SECRET)).toEqual({ ok: false, reason: "bad_json" });
    // an empty payload has nothing before the dot: refused as a malformed blob
    expect(openSeal(signRaw(Buffer.alloc(0)), SECRET)).toEqual({ ok: false, reason: "bad_format" });
  });
});
