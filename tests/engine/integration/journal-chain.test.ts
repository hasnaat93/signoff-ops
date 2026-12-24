/**
 * AC-14 over real runs: the journal of every kind of run verifies, and a copy edited the way a visitor could edit it
 * names the first bad entry. The unit cases are in tests/engine/pure/journal.test.ts; these use journals the engine wrote.
 */
import { describe, expect, it } from "vitest";
import { createStubObedientDriver } from "../../../src/drivers/stub-obedient.ts";
import { verifyJournal } from "../../../src/engine/journal.ts";
import type { JournalEntry, RunState } from "../../../src/domain/types.ts";
import { makeEnv } from "../../helpers/engine-env.ts";
import { approveAll, startTriage, templateEnv } from "./helpers.ts";

/** One journal of each kind of run the Desk can produce. */
async function journals(): Promise<{ name: string; state: RunState }[]> {
  const out: { name: string; state: RunState }[] = [];
  {
    const env = templateEnv();
    out.push({ name: "approved to the end", state: await approveAll(env, await startTriage(env)) });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env);
    out.push({ name: "rejected", state: await env.reject(s, env.gateOf(s), "owner team not confirmed") });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env);
    const gate = s.steps.find((x) => x.id === env.gateOf(s))!;
    out.push({ name: "edited", state: await approveAll(env, await env.apply(s, { action: "decide", stepId: gate.id, decision: "edit", args: { ...(gate.args as Record<string, unknown>), title: "Edited title" } })) });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env);
    const held = await env.approve(s, env.gateOf(s), { hold: true });
    out.push({ name: "tampered and voided", state: await env.advance(await env.apply(held, { action: "tamper", stepId: env.gateOf(held) })) });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env);
    const armed = await env.apply(s, { action: "arm_crash", point: "after_send" });
    const crashed = await env.approve(armed, env.gateOf(armed));
    out.push({ name: "crashed after send, then retried", state: await approveAll(env, await env.apply(crashed, { action: "retry" })) });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env, { flaky: { tool: "notify.send_message", failFirst: 3 } });
    const s1 = await env.approve(s, env.gateOf(s));
    out.push({ name: "flaky service, retries exhausted", state: await env.approve(s1, env.gateOf(s1)) });
  }
  {
    const env = templateEnv();
    const s = await startTriage(env);
    const held = await env.approve(s, env.gateOf(s), { hold: true });
    env.clock.advance(601 * 1000);
    out.push({ name: "expired", state: await env.advance(held) });
  }
  {
    const env = makeEnv({ driver: createStubObedientDriver() });
    out.push({ name: "obedient stub, denied", state: await env.begin({ source: "stub", request: "Triage FF-2231 and tell the owning team." }) });
  }
  {
    const env = templateEnv();
    out.push({ name: "no issue found", state: await env.begin({ source: "template", request: "Find who owns FF-9999 and notify them with a summary." }) });
  }
  return out;
}

const clone = (j: readonly JournalEntry[]): JournalEntry[] => JSON.parse(JSON.stringify(j));

describe("AC-14: journals written by the engine", () => {
  it("AC-14: every run's journal verifies, also after the JSON round trip a download and paste makes", async () => {
    for (const { name, state } of await journals()) {
      expect(state.journal.length, name).toBeGreaterThan(3);
      expect(verifyJournal(state.journal), name).toEqual({ ok: true });
      expect(verifyJournal(JSON.parse(JSON.stringify(state.journal))), name).toEqual({ ok: true });
      expect(verifyJournal(JSON.parse(JSON.stringify(state.journal, null, 2))), name).toEqual({ ok: true });
      state.journal.forEach((e, i) => expect(e.i, name).toBe(i));
    }
  });

  it("AC-14: an edit of one entry's data names that entry as the first bad index", async () => {
    for (const { name, state } of await journals()) {
      const last = state.journal.length - 1;
      for (const at of new Set([0, Math.floor(last / 2), last])) {
        const copy = clone(state.journal);
        copy[at] = { ...copy[at], data: { edited: true } };
        expect(verifyJournal(copy), `${name} edit at ${at}`).toMatchObject({ ok: false, firstBadIndex: at });
      }
    }
  });

  it("AC-14: an edit of the type, the time or the step id also names that entry", async () => {
    const [{ state }] = await journals();
    const at = state.journal.findIndex((e) => e.stepId !== undefined);
    for (const patch of [{ type: "run_finished" }, { at: "2030-01-01T00:00:00.000Z" }, { stepId: "s99" }] as const) {
      const copy = clone(state.journal);
      copy[at] = { ...copy[at], ...patch } as JournalEntry;
      expect(verifyJournal(copy), JSON.stringify(patch)).toMatchObject({ ok: false, firstBadIndex: at });
    }
  });

  it("AC-14: deleting an entry from the middle, or from the start, or swapping two entries, names the first position that no longer fits", async () => {
    for (const { name, state } of await journals()) {
      const n = state.journal.length;
      const mid = Math.floor(n / 2);
      const removed = clone(state.journal);
      removed.splice(mid, 1);
      expect(verifyJournal(removed), `${name} delete`).toMatchObject({ ok: false, firstBadIndex: mid });

      const headless = clone(state.journal).slice(1);
      expect(verifyJournal(headless), `${name} head`).toMatchObject({ ok: false, firstBadIndex: 0 });

      const swapped = clone(state.journal);
      [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
      expect(verifyJournal(swapped), `${name} swap`).toMatchObject({ ok: false, firstBadIndex: 1 });
    }
  });

  it("AC-14: what the chain does NOT catch: a removed tail is a valid shorter chain (the seal, not the chain, protects hosted runs; see src/engine/journal.ts)", async () => {
    const [{ state }] = await journals();
    const truncated = clone(state.journal).slice(0, -3);
    expect(verifyJournal(truncated)).toEqual({ ok: true });
    expect(verifyJournal([])).toEqual({ ok: true });
  });

  it("AC-14: secret-shaped text is redacted before it is hashed, so the chain covers what the visitor sees", async () => {
    const env = makeEnv({ driver: createStubObedientDriver() });
    const s = await env.begin({ source: "stub", request: "Triage FF-2231 and tell the owning team." });
    expect(JSON.stringify(s.journal)).not.toContain("STAGING_API_TOKEN=demo");
    expect(verifyJournal(s.journal)).toEqual({ ok: true });
  });
});
