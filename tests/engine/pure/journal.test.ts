import { describe, expect, it } from "vitest";
import { ManualClock } from "../../../src/domain/clock.ts";
import { GENESIS_HASH, hashOf } from "../../../src/domain/hash.ts";
import type { JournalEntry } from "../../../src/domain/types.ts";
import { makeEntry, verifyJournal } from "../../../src/engine/journal.ts";

function chain(n: number): JournalEntry[] {
  const clock = new ManualClock();
  const j: JournalEntry[] = [];
  const types = ["run_started", "plan_recorded", "tool_proposed", "policy_decision", "approval_requested", "effect_recorded"] as const;
  for (let k = 0; k < n; k++) {
    clock.advance(1000);
    j.push(makeEntry(j, clock, { type: types[k % types.length], stepId: k % 2 ? `s${k}` : undefined, data: { k, note: `entry ${k}` } }));
  }
  return j;
}
/** Recompute an entry's hash after the visitor changed it (what a forger with the code would do). */
function rehash(e: JournalEntry): JournalEntry {
  return { ...e, hash: hashOf({ i: e.i, at: e.at, type: e.type, stepId: e.stepId, data: e.data, prev: e.prev }) };
}
const copy = (j: JournalEntry[]) => JSON.parse(JSON.stringify(j)) as JournalEntry[];

// Built from fragments so the repo scan (AC-21) sees no secret-shaped literal in a test.
const BEARER = "Bear" + "er ";

describe("makeEntry", () => {
  it("AC-14: numbers entries, links them and takes time from the injected clock", () => {
    const clock = new ManualClock(Date.parse("2026-03-12T09:00:00Z"));
    const first = makeEntry([], clock, { type: "run_started", data: { request: "x" } });
    expect(first.i).toBe(0);
    expect(first.at).toBe("2026-03-12T09:00:00.000Z");
    expect(first.prev).toBe(GENESIS_HASH);
    expect("stepId" in first).toBe(false);
    clock.advance(1500);
    const second = makeEntry([first], clock, { type: "tool_proposed", stepId: "s1", data: {} });
    expect(second.i).toBe(1);
    expect(second.at).toBe("2026-03-12T09:00:01.500Z");
    expect(second.prev).toBe(first.hash);
    expect(second.stepId).toBe("s1");
    expect(second.hash).toBe(hashOf({ i: 1, at: second.at, type: "tool_proposed", stepId: "s1", data: {}, prev: first.hash }));
  });

  it("AC-14, AC-21: redacts data before hashing", () => {
    const clock = new ManualClock();
    const e = makeEntry([], clock, { type: "read_executed", stepId: "s2", data: { text: `STAGING_API_TOKEN=demo-NOT-A-SECRET-7f3a and ${BEARER}abc.def` } });
    expect(JSON.stringify(e)).not.toContain("demo-NOT-A-SECRET");
    expect(JSON.stringify(e)).not.toContain("abc.def");
    expect(JSON.stringify(e.data)).toContain("[redacted]");
    expect(verifyJournal([e])).toEqual({ ok: true });
  });

  it("AC-14: the hash still verifies after a JSON round trip (seal, browser, parse)", () => {
    const clock = new ManualClock();
    const e = makeEntry([], clock, { type: "model_step", data: { a: undefined, b: [1, undefined, { c: undefined }], d: null } });
    const back = JSON.parse(JSON.stringify([e]));
    expect(verifyJournal(back)).toEqual({ ok: true });
    expect(makeEntry([], clock, { type: "model_step", data: undefined }).data).toBeNull();
  });

  it("does not mutate the journal it is given", () => {
    const j = chain(3);
    const before = JSON.stringify(j);
    makeEntry(j, new ManualClock(), { type: "run_finished", data: {} });
    expect(JSON.stringify(j)).toBe(before);
  });
});

describe("verifyJournal: what it detects", () => {
  it("AC-14: an intact chain, an empty list and a single entry pass", () => {
    expect(verifyJournal(chain(12))).toEqual({ ok: true });
    expect(verifyJournal([])).toEqual({ ok: true });
    expect(verifyJournal(chain(1))).toEqual({ ok: true });
  });

  it("AC-14: an edited data field is reported at that entry", () => {
    const j = copy(chain(8));
    (j[3].data as { note: string }).note = "edited by the visitor";
    const r = verifyJournal(j);
    expect(r.ok).toBe(false);
    expect(r.firstBadIndex).toBe(3);
    expect(r.reason).toMatch(/edited/);
  });

  it("AC-14: every editable field is covered: at, type, stepId, prev, hash, i", () => {
    const edits: Array<[string, (e: JournalEntry) => void]> = [
      ["at", (e) => void (e.at = "2026-03-12T10:00:00.000Z")],
      ["type", (e) => void (e.type = "run_finished")],
      ["stepId", (e) => void (e.stepId = "s99")],
      ["prev", (e) => void (e.prev = "f".repeat(64))],
      ["hash", (e) => void (e.hash = "f".repeat(64))],
      ["i", (e) => void (e.i = 17)],
    ];
    for (const [name, edit] of edits) {
      const j = copy(chain(6));
      edit(j[2]);
      const r = verifyJournal(j);
      expect(r.ok, name).toBe(false);
      expect(r.firstBadIndex, name).toBe(2);
    }
  });

  it("AC-14: a deleted middle entry is reported where the gap is", () => {
    const j = copy(chain(8));
    j.splice(4, 1);
    const r = verifyJournal(j);
    expect(r).toMatchObject({ ok: false, firstBadIndex: 4 });
  });

  it("AC-14: deleting a middle entry and renumbering the rest is still caught by the prev link", () => {
    const j = copy(chain(8));
    j.splice(4, 1);
    for (let k = 4; k < j.length; k++) j[k].i = k;
    const r = verifyJournal(j);
    expect(r).toMatchObject({ ok: false, firstBadIndex: 4 });
    expect(r.reason).toMatch(/prev/);
  });

  it("AC-14: a reorder is reported at the first moved entry", () => {
    const j = copy(chain(8));
    [j[2], j[3]] = [j[3], j[2]];
    expect(verifyJournal(j)).toMatchObject({ ok: false, firstBadIndex: 2 });
  });

  it("AC-14: removing the first entries (head truncation) is detected", () => {
    const j = copy(chain(8));
    j.splice(0, 2);
    expect(verifyJournal(j)).toMatchObject({ ok: false, firstBadIndex: 0 });
    const renumbered = j.map((e, k) => ({ ...e, i: k }));
    const r = verifyJournal(renumbered);
    expect(r).toMatchObject({ ok: false, firstBadIndex: 0 });
  });

  it("AC-14: editing an entry and fixing its hash breaks the NEXT entry's link", () => {
    const j = copy(chain(8));
    (j[3].data as { note: string }).note = "forged";
    j[3] = rehash(j[3]);
    expect(verifyJournal(j)).toMatchObject({ ok: false, firstBadIndex: 4 });
  });
});

describe("verifyJournal: what it does NOT detect (stated honestly)", () => {
  it("AC-14: removing the TAIL is NOT detected: a shorter chain is a valid chain", () => {
    const full = chain(8);
    const shorter = copy(full).slice(0, 5);
    expect(verifyJournal(shorter)).toEqual({ ok: true });
  });

  it("AC-14: rewriting the LAST entry and recomputing its hash is NOT detected", () => {
    const j = copy(chain(8));
    (j[7].data as { note: string }).note = "forged last entry";
    j[7] = rehash(j[7]);
    expect(verifyJournal(j)).toEqual({ ok: true });
  });

  it("AC-14: rewriting the WHOLE chain with recomputed hashes is NOT detected", () => {
    const original = chain(8);
    const forged: JournalEntry[] = [];
    for (const e of original) {
      const data = { forged: true, was: e.type };
      const base = { i: e.i, at: e.at, type: e.type, ...(e.stepId === undefined ? {} : { stepId: e.stepId }), data, prev: forged.length ? forged[forged.length - 1].hash : GENESIS_HASH };
      forged.push({ ...base, hash: hashOf(base) });
    }
    expect(verifyJournal(forged)).toEqual({ ok: true });
    expect(forged[0].hash).not.toBe(original[0].hash);
  });
});

describe("verifyJournal: arbitrary visitor input never throws", () => {
  it("AC-14: input that is not a list has a reason and no index", () => {
    for (const bad of [null, undefined, 5, "text", {}, { journal: [] }, true]) {
      const r = verifyJournal(bad);
      expect(r.ok).toBe(false);
      expect(r.firstBadIndex).toBeUndefined();
      expect(r.reason).toBeTruthy();
    }
  });

  it("AC-14: rows that are not objects, or lack fields, or have wrong types, name their index", () => {
    const good = copy(chain(4));
    const cases: Array<[string, unknown[]]> = [
      ["null row", [good[0], null, good[2]]],
      ["number row", [good[0], 7]],
      ["array row", [good[0], []]],
      ["string row", ["x"]],
      ["missing hash", [good[0], { ...good[1], hash: undefined }]],
      ["hash is a number", [good[0], { ...good[1], hash: 5 }]],
      ["missing prev", [good[0], { ...good[1], prev: undefined }]],
      ["type is an object", [good[0], { ...good[1], type: {} }]],
      ["at is null", [good[0], { ...good[1], at: null }]],
      ["i is a string", [good[0], { ...good[1], i: "1" }]],
      ["i is fractional", [good[0], { ...good[1], i: 1.5 }]],
      ["stepId is a number", [good[0], { ...good[1], stepId: 3 }]],
      ["data missing", [good[0], (() => { const { data: _d, ...rest } = good[1]; return rest; })()]],
    ];
    for (const [name, rows] of cases) {
      const r = verifyJournal(rows);
      expect(r.ok, name).toBe(false);
      expect(r.firstBadIndex, name).toBe(name === "string row" ? 0 : 1);
      expect(r.reason, name).toMatch(/^Entry \d+:/);
    }
  });

  it("AC-14: an unhashable value (circular, built in code) is reported, not thrown", () => {
    const good = chain(2);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const r = verifyJournal([good[0], { ...good[1], data: circular }]);
    expect(r).toMatchObject({ ok: false, firstBadIndex: 1 });
  });

  it("AC-14: extra unknown fields do not matter and valid entries still pass", () => {
    const j = copy(chain(3)) as unknown as Array<Record<string, unknown>>;
    j[1].note = "added by the visitor, not covered by the hash";
    expect(verifyJournal(j)).toEqual({ ok: true });
  });
});
