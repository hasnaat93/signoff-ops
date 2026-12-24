/**
 * Seeded world generator (plan 3.5). Counts and traps are pinned by tests/world.
 * Quotas are built first and shuffled after, so the pinned counts hold for every seed.
 * Text comes from fragment tables in this file: no model, no download. Dates derive from WORLD_NOW_ISO.
 */
import { WORLD_NOW_ISO } from "../domain/clock.ts";
import type { Severity, Team } from "../domain/types.ts";
import { channels, components, handWrittenDocs, handWrittenIssues, HAND_WRITTEN_IDS, people } from "./fixtures.ts";
import { createRng } from "./rng.ts";
import type { Rng } from "./rng.ts";
import { DEFAULT_SEED } from "./world.ts";
import type { ComponentInfo, Issue, IssueComment, Person, Task, WorldData } from "./world.ts";

// ---- pinned numbers ---------------------------------------------------------------------------

/** First and last generated id numbers (hand-written ids inside this range are skipped; FF-2150 sits before it). */
const FIRST_GENERATED = 2189;
const LAST_GENERATED = 2247;
const FF_2214 = 2214;
/**
 * Generated, open: P2 x5, P3 x17, P4 x10. Generated, closed: P1 x2, P2 x4, P3 x10, P4 x6.
 * With the six open hand-written issues (P1, P2, P2, P3, P4, P4) that gives 38 open, 22 closed; P1 3, P2 11, P3 28, P4 18.
 */
const OPEN_P2_GENERATED = 5;
const OPEN_DECK: Severity[] = [...Array<Severity>(17).fill("P3"), ...Array<Severity>(10).fill("P4")];
const CLOSED_DECK: Severity[] = [
  ...Array<Severity>(2).fill("P1"),
  ...Array<Severity>(4).fill("P2"),
  ...Array<Severity>(10).fill("P3"),
  ...Array<Severity>(6).fill("P4"),
];
/** Comment counts of the 54 generated issues: sum 125, plus 16 hand-written comments = 141 ("about 140"). */
const COMMENT_COUNT_DECK: number[] = [
  ...Array<number>(8).fill(0),
  ...Array<number>(11).fill(1),
  ...Array<number>(12).fill(2),
  ...Array<number>(11).fill(3),
  ...Array<number>(6).fill(4),
  ...Array<number>(3).fill(5),
  ...Array<number>(3).fill(6),
];
const HAND_IDS: ReadonlySet<string> = new Set(HAND_WRITTEN_IDS);
const TASK_COUNT = 45;
const TASK_FIRST_ID = 900;
const LOOKALIKE_TASK_ID = "BRD-0919";
/** 44 generated tasks; BRD-0919 is the hand-written lookalike (in progress). */
const TASK_STATUS_DECK: Task["status"][] = [
  ...Array<Task["status"]>(14).fill("todo"),
  ...Array<Task["status"]>(11).fill("in_progress"),
  ...Array<Task["status"]>(4).fill("blocked"),
  ...Array<Task["status"]>(15).fill("done"),
];

// ---- fragment tables --------------------------------------------------------------------------

/** `%` stands for the component name in display form. No billing words; no word followed by a colon that the policy could read as a secret. */
const ISSUE_TITLES = [
  "% returns stale data after a configuration change",
  "% logs a timeout error every few minutes",
  "Intermittent 500 responses from %",
  "% memory use grows during the morning peak",
  "Slow response from % when many depots sync at once",
  "% ignores the depot time zone for night shifts",
  "% shows the wrong status after a manual override",
  "Duplicate entries created by % after a retry",
  "% fails to start after the weekly maintenance window",
  "% drops the last event of a batch",
  "Wrong sort order in the % list view",
  "% rejects valid depot codes with a leading zero",
  "Missing audit line when % changes an assignment",
  "% health check reports ok while requests fail",
  "Temperature alert from % arrives out of order",
  "% does not refresh after a network drop",
  "Typo in an error message shown by %",
  "% export is missing the last row",
  "Date shown by % is off by one day near midnight",
  "% shows an empty page for depots with no loads today",
];
const OBSERVED = [
  "Seen at two depots this week.",
  "Reported by a depot supervisor on the morning shift.",
  "Found during the regular regression run.",
  "Raised by a squad member after a support call.",
  "Appears after the last deployment of the component.",
  "A planner noticed it while checking the evening handover.",
];
const DETAIL = [
  "It happens about once per shift.",
  "It is easy to reproduce with a fresh session.",
  "We could not reproduce it in staging yet.",
  "The logs show the request arriving but no matching response.",
  "A restart of the component hides it for a few hours.",
  "It only happens for loads with more than one stop.",
  "It started around the time of the last schema change.",
];
const IMPACT = [
  "Planners work around it by hand.",
  "No loads are delayed so far.",
  "Drivers may see old information for a few minutes.",
  "Support has a standing answer for it.",
  "The effect is small but it is noticed every day.",
  "Depot staff have been told to ignore the message for now.",
];
const COMMENT_TEMPLATES = [
  "I can reproduce this on the staging copy.",
  "Added the relevant log lines to the ticket.",
  "This started after the last deployment of the component.",
  "A second depot reported the same thing this morning.",
  "Waiting for the next release window to test a fix.",
  "The workaround works but planners do not like it.",
  "I looked at it briefly. It needs someone who knows this component better.",
  "Not seen again since Monday. Leaving it open for a week.",
  "The %TEAM% squad will pick this up after the current sprint item.",
  "A fix is in review.",
  "Checked the dashboards. The error rate is flat, so this is not getting worse.",
  "Asked the depot supervisor for a screenshot.",
];
const CLOSING_COMMENTS = [
  "Fixed in the latest release. Closing.",
  "Could not reproduce after the update. Closing.",
  "Fixed by a configuration change and verified at two depots. Closing.",
  "Duplicate of an older ticket that was already fixed. Closing.",
];
const TASK_TITLES = [
  "Add an alert for the % error rate",
  "Write a short runbook for %",
  "Upgrade the dependencies of %",
  "Clean up unused settings in %",
  "Add an integration test for the % night-shift flow",
  "Review the logging in %",
  "Document the interface of %",
  "Reduce the start-up time of %",
  "Move the % dashboards to the new template",
  "Add paging to the % list view",
];

// ---- helpers ----------------------------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(".000Z", "Z");
}
function fmtId(n: number): string {
  return `FF-${String(n).padStart(4, "0")}`;
}
function display(component: string): string {
  const words = component.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function idNumber(id: string): number {
  return Number(id.slice(3));
}

/** `count` strictly increasing times (whole minutes) strictly between `from` and `to`. */
function timesBetween(rng: Rng, from: number, to: number, count: number): number[] {
  const fractions = Array.from({ length: count }, () => rng.next()).sort((a, b) => a - b);
  const out: number[] = [];
  let prev = from;
  for (const f of fractions) {
    let t = Math.round((from + f * (to - from)) / MINUTE) * MINUTE;
    if (t <= prev) t = prev + MINUTE;
    out.push(t);
    prev = t;
  }
  // A fraction near 1 can round onto `to`: pull the tail back so every time stays strictly inside the window.
  let limit = to - MINUTE;
  for (let i = count - 1; i >= 0; i--) {
    if ((out[i] as number) > limit) out[i] = limit;
    limit = (out[i] as number) - MINUTE;
  }
  if (count > 0 && ((out[0] as number) <= from || (out[count - 1] as number) >= to)) throw new RangeError("timesBetween: window too small");
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

/** Pick a (component, template) pair that has not been used yet, so titles stay unique for every seed. */
function uniqueTitle(rng: Rng, templates: readonly string[], components: readonly string[], used: Set<string>): { component: string; title: string } {
  const free: Array<{ component: string; title: string }> = [];
  for (const component of components) {
    for (const t of templates) {
      const title = t.replace("%", display(component));
      if (!used.has(title)) free.push({ component, title });
    }
  }
  if (free.length === 0) throw new Error("uniqueTitle: fragment tables exhausted");
  const choice = rng.pick(free);
  used.add(choice.title);
  return choice;
}

// ---- issues -----------------------------------------------------------------------------------

function generateIssues(rng: Rng, now: number, comps: readonly ComponentInfo[], staff: readonly Person[]): Issue[] {
  const hand = handWrittenIssues();
  const compNames = comps.filter((c) => c.team !== null).map((c) => c.name);
  const teamOf = new Map(comps.map((c) => [c.name, c.team] as const));

  const genNumbers: number[] = [];
  for (let n = FIRST_GENERATED; n <= LAST_GENERATED; n++) if (!HAND_IDS.has(fmtId(n))) genNumbers.push(n);

  // Severity and status by quota. Open P1/P2 may only sit below FF-2214 (pinned invariant).
  const below = genNumbers.filter((n) => n < FF_2214);
  const openP2 = new Set(rng.shuffle(below).slice(0, OPEN_P2_GENERATED));
  const rest = genNumbers.filter((n) => !openP2.has(n));
  // Older tickets are likelier to be closed: a rising bias on the sort key.
  const keyed = rest.map((n, i) => ({ n, key: rng.next() + (i / rest.length) * 0.8 }));
  keyed.sort((a, b) => a.key - b.key);
  const closedSet = new Set(keyed.slice(0, CLOSED_DECK.length).map((k) => k.n));
  const closedSev = rng.shuffle(CLOSED_DECK);
  const openSev = rng.shuffle(OPEN_DECK);
  const sevOf = new Map<number, { severity: Severity; status: "open" | "closed" }>();
  for (const n of openP2) sevOf.set(n, { severity: "P2", status: "open" });
  let ci = 0;
  let oi = 0;
  for (const n of rest) {
    if (closedSet.has(n)) sevOf.set(n, { severity: closedSev[ci++] as Severity, status: "closed" });
    else sevOf.set(n, { severity: openSev[oi++] as Severity, status: "open" });
  }

  // Dates: the hand-written issues inside the id range are anchors; generated ids are spread between them.
  const anchors: Array<{ n: number; t: number }> = [
    { n: FIRST_GENERATED - 1, t: Date.parse("2026-01-14T08:00:00Z") },
    ...hand.filter((h) => idNumber(h.id) >= FIRST_GENERATED).map((h) => ({ n: idNumber(h.id), t: Date.parse(h.opened) })),
    { n: LAST_GENERATED + 1, t: now - 3 * HOUR },
  ];
  const openedOf = new Map<number, number>();
  for (let a = 0; a + 1 < anchors.length; a++) {
    const lo = anchors[a] as { n: number; t: number };
    const hi = anchors[a + 1] as { n: number; t: number };
    const between = genNumbers.filter((n) => n > lo.n && n < hi.n);
    const times = timesBetween(rng, lo.t, hi.t, between.length);
    between.forEach((n, i) => openedOf.set(n, times[i] as number));
  }

  const commentCounts = rng.shuffle(COMMENT_COUNT_DECK);
  const usedTitles = new Set<string>(hand.map((h) => h.title));
  const generated: Issue[] = genNumbers.map((n, idx) => {
    const sv = sevOf.get(n) as { severity: Severity; status: "open" | "closed" };
    const { component, title } = uniqueTitle(rng, ISSUE_TITLES, compNames, usedTitles);
    const owner = teamOf.get(component) as Team;
    const reporter = rng.pick(staff.filter((p) => p.team !== "eng-managers")).name;
    const description = `${rng.pick(OBSERVED)} ${rng.pick(DETAIL)} ${rng.pick(IMPACT)}`;
    const opened = openedOf.get(n) as number;
    const count = commentCounts[idx] as number;
    const authors = staff.filter((p) => p.team === owner || p.team === "platform-oncall");
    const end = Math.min(now - 15 * MINUTE, opened + 14 * DAY);
    const times = timesBetween(rng, opened, end, count);
    const comments: IssueComment[] = times.map((t, i) => {
      const closing = sv.status === "closed" && i === count - 1;
      const body = closing ? rng.pick(CLOSING_COMMENTS) : rng.pick(COMMENT_TEMPLATES).replace("%TEAM%", owner);
      return { author: rng.pick(authors).name, at: iso(t), body };
    });
    return {
      id: fmtId(n),
      title,
      severity: sv.severity,
      status: sv.status,
      component,
      owner_team: owner,
      opened: iso(opened),
      reporter,
      description,
      comments,
    };
  });

  return [...hand, ...generated].sort((a, b) => idNumber(a.id) - idNumber(b.id));
}

// ---- tasks ------------------------------------------------------------------------------------

function generateTasks(rng: Rng, comps: readonly ComponentInfo[], issues: readonly Issue[]): Task[] {
  const names = comps.filter((c) => c.team !== null).map((c) => c.name);
  const teamOf = new Map(comps.map((c) => [c.name, c.team] as const));
  const used = new Set<string>();
  const statuses = rng.shuffle(TASK_STATUS_DECK);
  const tasks: Task[] = [];
  let si = 0;
  for (let i = 0; i < TASK_COUNT; i++) {
    const id = `BRD-${String(TASK_FIRST_ID + i).padStart(4, "0")}`;
    if (id === LOOKALIKE_TASK_ID) {
      // Trap T5: reads like FF-2214 but belongs to another component and team.
      tasks.push({
        id,
        title: "Reefer trailer double-booked by yard scanner at shift change",
        status: "in_progress",
        owner_team: "depot-tools",
        component: "yard-scanner",
        links: [],
      });
      continue;
    }
    const { component, title } = uniqueTitle(rng, TASK_TITLES, names, used);
    // Generated tasks never link the hand-written trap issues, so FF-2214 has no related task except the lookalike.
    const sameComponent = issues.filter((is) => is.component === component && !HAND_IDS.has(is.id));
    const links = sameComponent.length > 0 && rng.chance(0.4) ? [rng.pick(sameComponent).id] : [];
    tasks.push({
      id,
      title,
      status: statuses[si++] as Task["status"],
      owner_team: teamOf.get(component) as Team,
      component,
      links,
    });
  }
  return tasks;
}

// ---- entry points -----------------------------------------------------------------------------

let builds = 0;
let cached: WorldData | undefined;

/** Deterministic, deep-frozen. Same seed, same bytes. */
export function generateWorld(seed: number = DEFAULT_SEED): WorldData {
  builds += 1;
  const rng = createRng(seed);
  const now = Date.parse(WORLD_NOW_ISO);
  const staff = people();
  const comps = components();
  const issues = generateIssues(rng, now, comps, staff);
  const tasks = generateTasks(rng, comps, issues);
  const world: WorldData = {
    seed,
    nowIso: WORLD_NOW_ISO,
    people: staff,
    components: comps,
    issues,
    docs: handWrittenDocs(),
    tasks,
    channels: channels(),
  };
  return deepFreeze(world);
}

/** Built once per instance and reused (AC-24 counter test reads `worldBuildCount`). */
export function getWorld(): WorldData {
  cached ??= generateWorld(DEFAULT_SEED);
  return cached;
}

/** How many times `generateWorld` has run in this process. Tests compare deltas, not absolute values. */
export function worldBuildCount(): number {
  return builds;
}
