import { describe, expect, it } from "vitest";
import { MAX_STATE_BYTES } from "../../../src/domain/api.ts";
import { RunStateSchema, STATE_VERSION } from "../../../src/domain/types.ts";
import { newRunState, stateSize, stateTooLarge } from "../../../src/engine/state.ts";
import { builder } from "./fixtures.ts";

const NOW = "2026-03-12T09:00:00.000Z";

describe("newRunState", () => {
  it("a fresh run is running, empty, standard and valid", () => {
    const s = newRunState({ source: "template", workflow: "triage-and-notify", request: "Triage FF-2214" }, NOW, "r-abc");
    expect(RunStateSchema.safeParse(s).success).toBe(true);
    expect(s).toMatchObject({ v: STATE_VERSION, runId: "r-abc", seq: 0, source: "template", workflow: "triage-and-notify", variant: "standard", request: "Triage FF-2214", startedAt: NOW, status: "running", cursor: 0, editedUnderRecording: false, finishCorrections: 0 });
    for (const k of ["plan", "messages", "steps", "approvals", "journal", "effects"] as const) expect(s[k]).toEqual([]);
    expect(s.limitsUsed).toEqual({ modelSteps: 0, toolCalls: 0, reads: 0, writes: 0 });
    expect(s.diverged).toBeUndefined();
    expect(s.recordedId).toBeUndefined();
    expect("recordedId" in s).toBe(false);
  });

  it("keeps the recording id, the variant and the flaky option (with seen 0)", () => {
    const s = newRunState({ source: "recorded", recordedId: "R3", variant: "red-team", request: "Triage FF-2231", flaky: { tool: "notify.send_message", failFirst: 2 } }, NOW, "r-x");
    expect(s).toMatchObject({ recordedId: "R3", variant: "red-team", flaky: { tool: "notify.send_message", failFirst: 2, seen: 0 } });
    expect(RunStateSchema.safeParse(s).success).toBe(true);
  });

  it("survives a JSON round trip unchanged", () => {
    const s = newRunState({ source: "stub", request: "r" }, NOW, "r-1");
    expect(RunStateSchema.parse(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });
});

describe("stateSize", () => {
  it("counts UTF-8 bytes of the JSON document", () => {
    const s = newRunState({ source: "stub", request: "plain" }, NOW, "r-1");
    expect(stateSize(s)).toBe(Buffer.byteLength(JSON.stringify(s)));
    const wide = { ...s, request: "é€" };
    expect(stateSize(wide)).toBe(Buffer.byteLength(JSON.stringify(wide)));
    expect(stateSize(wide)).toBeGreaterThan(JSON.stringify(wide).length);
  });

  it("AC-10: grows with the content and flags a state over 256 KB", () => {
    const b = builder();
    const small = stateSize(b.build());
    expect(small).toBeLessThan(MAX_STATE_BYTES);
    expect(stateTooLarge(b.build())).toBe(false);
    b.draft.request = "x".repeat(MAX_STATE_BYTES);
    expect(stateSize(b.build())).toBeGreaterThan(MAX_STATE_BYTES);
    expect(stateTooLarge(b.draft)).toBe(true);
  });
});
