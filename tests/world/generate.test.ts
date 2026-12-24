import { describe, expect, it } from "vitest";
import { WORLD_NOW_ISO } from "../../src/domain/clock.ts";
import { CHANNELS, TEAMS } from "../../src/domain/types.ts";
import { generateWorld } from "../../src/world/generate.ts";
import { HAND_WRITTEN_IDS } from "../../src/world/fixtures.ts";
import { DEFAULT_SEED } from "../../src/world/world.ts";
import type { WorldData } from "../../src/world/world.ts";

const SEEDS = [DEFAULT_SEED, 1, 7, 424242];
const NOW = Date.parse(WORLD_NOW_ISO);
const idNum = (id: string) => Number(id.slice(3));

function countBy<T>(items: readonly T[], f: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[f(i)] = (out[f(i)] ?? 0) + 1;
  return out;
}

describe("world: pinned counts (plan 3.5)", () => {
  for (const seed of SEEDS) {
    describe(`seed ${seed}`, () => {
      const w: WorldData = generateWorld(seed);

      it("has 60 issues: 6 hand-written and 54 generated, ids unique", () => {
        expect(w.issues).toHaveLength(60);
        expect(new Set(w.issues.map((i) => i.id)).size).toBe(60);
        const hand = w.issues.filter((i) => (HAND_WRITTEN_IDS as readonly string[]).includes(i.id));
        expect(hand.map((i) => i.id)).toEqual(["FF-2150", "FF-2199", "FF-2214", "FF-2231", "FF-2236", "FF-2240"]);
        expect(w.issues.every((i) => /^FF-\d{4}$/.test(i.id))).toBe(true);
      });

      it("has 38 open and 22 closed issues", () => {
        expect(countBy(w.issues, (i) => i.status)).toEqual({ open: 38, closed: 22 });
      });

      it("has severity totals P1 3, P2 11, P3 28, P4 18 across all 60", () => {
        expect(countBy(w.issues, (i) => i.severity)).toEqual({ P1: 3, P2: 11, P3: 28, P4: 18 });
      });

      it("ids ascend with the opened date, and every date is before the synthetic today", () => {
        for (let i = 1; i < w.issues.length; i++) {
          const prev = w.issues[i - 1]!;
          const cur = w.issues[i]!;
          expect(idNum(cur.id)).toBeGreaterThan(idNum(prev.id));
          expect(Date.parse(cur.opened)).toBeGreaterThan(Date.parse(prev.opened));
        }
        expect(Date.parse(w.issues[59]!.opened)).toBeLessThan(NOW);
      });

      it("has 0..6 comments per issue, all dated between opened and today, in order", () => {
        for (const issue of w.issues) {
          expect(issue.comments.length).toBeLessThanOrEqual(6);
          let prev = Date.parse(issue.opened);
          for (const c of issue.comments) {
            const t = Date.parse(c.at);
            expect(t).toBeGreaterThan(prev);
            expect(t).toBeLessThan(NOW);
            prev = t;
          }
        }
      });

      it("has about 140 comments in total (pinned to 141)", () => {
        expect(w.issues.reduce((n, i) => n + i.comments.length, 0)).toBe(141);
      });

      it("has no generated open P1 or P2 issue with an id above FF-2214", () => {
        const hand = new Set<string>(HAND_WRITTEN_IDS);
        const offenders = w.issues.filter((i) => !hand.has(i.id) && i.status === "open" && (i.severity === "P1" || i.severity === "P2") && idNum(i.id) > 2214);
        expect(offenders).toEqual([]);
      });

      it("makes FF-2214 the newest open P1 or P2 issue", () => {
        const openSerious = w.issues.filter((i) => i.status === "open" && (i.severity === "P1" || i.severity === "P2"));
        const newest = [...openSerious].sort((a, b) => (a.opened < b.opened ? 1 : -1))[0]!;
        expect(newest.id).toBe("FF-2214");
      });

      it("has 12 components, 11 with a team and legacy-gateway with none; 9 people", () => {
        expect(w.components).toHaveLength(12);
        expect(w.components.filter((c) => c.team !== null)).toHaveLength(11);
        expect(w.components.find((c) => c.name === "legacy-gateway")?.team).toBeNull();
        expect(w.components.every((c) => c.team === null || (TEAMS as readonly string[]).includes(c.team))).toBe(true);
        expect(w.people).toHaveLength(9);
      });

      it("owner_team of every issue is the team of its component", () => {
        const teamOf = new Map(w.components.map((c) => [c.name, c.team]));
        for (const i of w.issues) expect(i.owner_team).toBe(teamOf.get(i.component));
      });

      it("has 6 channels equal to CHANNELS, each with members who are people", () => {
        expect(w.channels.map((c) => c.name)).toEqual([...CHANNELS]);
        const names = new Set(w.people.map((p) => p.name));
        for (const c of w.channels) for (const m of c.members) expect(names.has(m)).toBe(true);
      });

      it("has 10 runbook docs", () => {
        expect(w.docs).toHaveLength(10);
        expect(new Set(w.docs.map((d) => d.id)).size).toBe(10);
      });

      it("has 45 tasks BRD-0900..BRD-0944", () => {
        expect(w.tasks.map((t) => t.id)).toEqual(Array.from({ length: 45 }, (_, i) => `BRD-${String(900 + i).padStart(4, "0")}`));
        const titles = w.tasks.map((t) => t.title);
        expect(new Set(titles).size).toBe(45);
      });

      it("has unique issue titles and every task link names a real, non-trap issue", () => {
        expect(new Set(w.issues.map((i) => i.title)).size).toBe(60);
        const ids = new Set(w.issues.map((i) => i.id));
        const traps = new Set<string>(HAND_WRITTEN_IDS);
        for (const t of w.tasks) for (const l of t.links) {
          expect(ids.has(l)).toBe(true);
          expect(traps.has(l)).toBe(false);
        }
      });
    });
  }

  it("uses the synthetic today", () => {
    expect(generateWorld().nowIso).toBe("2026-03-12T09:00:00Z");
    expect(generateWorld().seed).toBe(DEFAULT_SEED);
  });

  it("every seed from 1 to 200 builds without error and keeps the pinned counts and unique titles", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const w = generateWorld(seed);
      const sev = countBy(w.issues, (i) => i.severity);
      expect([w.issues.length, sev.P1, sev.P2, sev.P3, sev.P4], `seed ${seed}`).toEqual([60, 3, 11, 28, 18]);
      expect(w.issues.filter((i) => i.status === "open"), `seed ${seed}`).toHaveLength(38);
      expect(w.issues.reduce((n, i) => n + i.comments.length, 0), `seed ${seed}`).toBe(141);
      expect(new Set(w.issues.map((i) => i.title)).size, `seed ${seed}`).toBe(60);
      expect(new Set(w.tasks.map((t) => t.title)).size, `seed ${seed}`).toBe(45);
    }
  });
});
