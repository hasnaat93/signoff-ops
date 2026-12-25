/**
 * docs/acceptance.md maps the 26 acceptance criteria to proof. This test keeps the map honest:
 *
 * - AC-01 to AC-26 each appear once, in order, with a criterion, proof files, the commands that run them and a status;
 * - every proof file exists, and mentions its own id (a test title for files under tests/, a title or the header comment
 *   for evals/deterministic and scripts);
 * - the "Run with" cell names exactly the npm commands that run the proof files (a file under tests/local only runs with
 *   `npm run test:local`, a file under tests/build only with `npm run test:build`, and so on), and every named command is
 *   a real npm script, so a local-only or build-only criterion cannot be listed as if CI ran it with `npm test`;
 * - no test or eval title names an AC id that the map does not have;
 * - the invariants listed in the document are the ones the deterministic eval reports, and each has a tagged test.
 *
 * The checks are small functions that are also run against bad samples, so a check that stopped checking would fail here.
 * The document's "Status" text and test counts come from a run and are not asserted here.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), "utf8");

export interface AcRow {
  id: string;
  criterion: string;
  proof: string;
  runWith: string;
  status: string;
}

const EXPECTED_IDS = Array.from({ length: 26 }, (_, i) => `AC-${String(i + 1).padStart(2, "0")}`);
const INVARIANTS = ["no-write-without-approval", "no-duplicate-effect", "no-effect-outside-allowlist"];

/** Rows of the form `| AC-nn | criterion | proof | run with | status |`. A row with another number of cells is returned with empty fields so the problem list names it. */
export function parseRows(md: string): { rows: AcRow[]; malformed: string[] } {
  const rows: AcRow[] = [];
  const malformed: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = /^\|\s*(AC-\d{2})\s*\|/.exec(line);
    if (!m) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
    if (cells.length !== 5) {
      malformed.push(`${m[1]} has ${cells.length} cells, expected 5`);
      continue;
    }
    rows.push({ id: cells[0], criterion: cells[1], proof: cells[2], runWith: cells[3], status: cells[4] });
  }
  return { rows, malformed };
}

const backticked = (cell: string): string[] => [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);

/** The npm command that runs a proof file, by where the file lives (see vitest*.config.ts and package.json). */
export function commandsFor(file: string): string[] {
  if (file.startsWith("tests/local/")) return ["npm run test:local"];
  if (file.startsWith("tests/build/")) return ["npm run test:build"];
  if (file.startsWith("evals/deterministic/")) return ["npm test", "npm run eval:det"];
  if (file === "scripts/browser-smoke.mjs") return ["npm run smoke:run"];
  if (file === "scripts/eval-det.ts") return ["npm run eval:det"];
  if (/^tests\/.+\.test\.tsx?$/.test(file)) return ["npm test"];
  return [];
}

/** Test titles of a vitest file: the first string argument of describe, it and test (also `.only`, `.skip`, `.each(...)` forms are not used here). */
export function titlesOf(source: string): string[] {
  const out: string[] = [];
  const re = /\b(?:describe|it|test)(?:\.\w+)*\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  for (const m of source.matchAll(re)) out.push(m[2]);
  return out;
}

export function scriptNames(pkgJson: string): Set<string> {
  return new Set(Object.keys((JSON.parse(pkgJson) as { scripts: Record<string, string> }).scripts));
}

/** `npm test` and `npm run <name>` must be real scripts. */
export function commandProblems(runWith: string, scripts: Set<string>): string[] {
  const problems: string[] = [];
  for (const cmd of backticked(runWith)) {
    const m = /^npm (?:run )?([a-z:-]+)(?: --.*)?$/.exec(cmd);
    if (!m || !scripts.has(m[1])) problems.push(`"${cmd}" is not an npm script of this repo`);
  }
  return problems;
}

export function normalizeCommand(cmd: string): string {
  return cmd.replace(/^npm run test$/, "npm test");
}

export interface Files {
  exists(rel: string): boolean;
  read(rel: string): string;
}

/** Every problem with the rows, as sentences; empty means the map holds. */
export function mapProblems(rows: AcRow[], malformed: string[], files: Files, scripts: Set<string>): string[] {
  const problems = [...malformed];
  const ids = rows.map((r) => r.id);
  for (const id of EXPECTED_IDS) {
    const n = ids.filter((x) => x === id).length;
    if (n === 0) problems.push(`${id} is missing`);
    if (n > 1) problems.push(`${id} appears ${n} times`);
  }
  for (const id of ids) if (!EXPECTED_IDS.includes(id)) problems.push(`${id} is not one of AC-01..AC-26`);
  if (rows.length === EXPECTED_IDS.length && ids.some((id, i) => id !== EXPECTED_IDS[i])) problems.push("the rows are not in order AC-01..AC-26");

  for (const row of rows) {
    if (row.criterion.length < 40) problems.push(`${row.id}: the criterion text is empty or too short`);
    if (row.status.length < 8) problems.push(`${row.id}: the status cell is empty`);
    const proofFiles = backticked(row.proof);
    if (proofFiles.length === 0) problems.push(`${row.id}: no proof file is named in backticks`);
    const needed = new Set<string>();
    for (const file of proofFiles) {
      if (!files.exists(file)) {
        problems.push(`${row.id}: proof file ${file} does not exist`);
        continue;
      }
      const cmds = commandsFor(file);
      if (cmds.length === 0) problems.push(`${row.id}: ${file} is not a file any npm command runs`);
      for (const c of cmds) needed.add(c);
      const src = files.read(file);
      if (file.startsWith("tests/")) {
        if (!titlesOf(src).some((t) => t.includes(row.id))) problems.push(`${row.id}: no test title in ${file} contains ${row.id}`);
      } else if (!src.includes(row.id)) {
        problems.push(`${row.id}: ${file} does not mention ${row.id}`);
      }
    }
    const listed = new Set(backticked(row.runWith).map(normalizeCommand));
    problems.push(...commandProblems(row.runWith, scripts).map((p) => `${row.id}: ${p}`));
    for (const c of needed) if (!listed.has(c)) problems.push(`${row.id}: the proof needs ${c}, which "Run with" does not list`);
    for (const c of listed) if (!needed.has(c)) problems.push(`${row.id}: "Run with" lists ${c}, but no proof file of this row runs with it`);
  }
  return problems;
}

/** Test titles anywhere in tests/ and evals/ that name an AC id outside AC-01..AC-26. */
export function strayIds(source: string): string[] {
  const out: string[] = [];
  for (const t of titlesOf(source)) for (const m of t.matchAll(/AC-(\d+)/g)) if (!EXPECTED_IDS.includes(`AC-${m[1].padStart(2, "0")}`) || m[1].length !== 2) out.push(`AC-${m[1]}`);
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (/\.test\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}

const realFiles: Files = { exists: (rel) => fs.existsSync(path.join(ROOT, rel)), read };
const doc = read("docs/acceptance.md");
const { rows, malformed } = parseRows(doc);
const scripts = scriptNames(read("package.json"));

describe("acceptance map: docs/acceptance.md maps every criterion to real proof", () => {
  it("acceptance map: the map has every criterion once each, with proof files that exist, mention their id and run with the named command", () => {
    const problems = mapProblems(rows, malformed, realFiles, scripts);
    expect(problems, `unmapped or wrong entries:\n${problems.join("\n")}`).toEqual([]);
    expect(rows).toHaveLength(26);
  });

  it("acceptance map: no test or eval title names an acceptance id that the map does not have", () => {
    const stray: string[] = [];
    for (const file of [...walk("tests"), ...walk("evals")]) for (const id of strayIds(read(file))) stray.push(`${file}: ${id}`);
    expect(stray).toEqual([]);
  });

  it("acceptance map: the invariants named in the document are the ones the deterministic eval reports, each with a tagged test", () => {
    const named = [...doc.matchAll(/\[inv:([a-z-]+)\]/g)].map((m) => m[1]);
    expect([...new Set(named)].sort()).toEqual([...INVARIANTS].sort());
    const result = JSON.parse(read("evals/results/deterministic.json")) as { invariants: { name: string }[] };
    expect(result.invariants.map((i) => i.name).sort()).toEqual([...INVARIANTS].sort());
    const evalSource = walk("evals/deterministic").map(read).join("\n");
    for (const name of INVARIANTS) expect(evalSource, `no test is tagged [inv:${name}]`).toContain(`[inv:${name}]`);
  });

  it("acceptance map: the document says invariants are held by the host and are not model scores", () => {
    expect(doc).toMatch(/held by the host/i);
    expect(doc).toMatch(/not (a )?model scores?/i);
  });
});

describe("acceptance map: the map checks themselves fail on bad input", () => {
  const files: Files = {
    exists: (rel) => ["tests/ok.test.ts", "tests/only-one.test.ts", "tests/local/real.test.ts", "evals/deterministic/x.test.ts"].includes(rel),
    read: (rel) =>
      rel === "tests/local/real.test.ts"
        ? `describe("AC-09: real death", () => { it("AC-09: kills", () => {}); });`
        : rel === "evals/deterministic/x.test.ts"
          ? "/** suite x (AC-08) */"
          : rel === "tests/only-one.test.ts"
            ? `it("AC-01: something", () => {});`
            : EXPECTED_IDS.map((id) => `it("${id}: x", () => {});`).join("\n"),
  };
  const scripts2 = new Set(["test", "test:local", "test:build", "eval:det", "smoke:run"]);
  const good = (id: string, proof = "`tests/ok.test.ts`", runWith = "`npm test`"): AcRow => ({
    id,
    criterion: "A criterion text that is long enough to count as written.",
    proof,
    runWith,
    status: "Passing 2026-12-25",
  });
  const all = (over: Record<string, AcRow> = {}): AcRow[] => EXPECTED_IDS.map((id) => over[id] ?? good(id, "`tests/ok.test.ts`"));

  it("acceptance map: a missing id, a duplicate id and an unknown id are named", () => {
    const rowsMissing = all().filter((r) => r.id !== "AC-05");
    expect(mapProblems(rowsMissing, [], files, scripts2).join("\n")).toContain("AC-05 is missing");
    const rowsDup = [...all(), good("AC-07")];
    expect(mapProblems(rowsDup, [], files, scripts2).join("\n")).toContain("AC-07 appears 2 times");
    const rowsBad = [...all(), good("AC-27")];
    expect(mapProblems(rowsBad, [], files, scripts2).join("\n")).toContain("AC-27 is not one of");
  });

  it("acceptance map: a proof file that does not exist, or whose titles never name the id, is a problem", () => {
    expect(mapProblems(all(), [], files, scripts2)).toEqual([]);
    const ghost = mapProblems(all({ "AC-02": good("AC-02", "`tests/ghost.test.ts`") }), [], files, scripts2).join("\n");
    expect(ghost).toContain("tests/ghost.test.ts does not exist");
    const wrongId = mapProblems(all({ "AC-02": good("AC-02", "`tests/only-one.test.ts`") }), [], files, scripts2).join("\n");
    expect(wrongId).toContain("AC-02: no test title in tests/only-one.test.ts contains AC-02");
  });

  it("acceptance map: a local-only proof listed as `npm test`, or a command that is not a script, is a problem", () => {
    const local = good("AC-09", "`tests/local/real.test.ts`", "`npm test`");
    const p = mapProblems(all({ "AC-09": local }), [], files, scripts2).join("\n");
    expect(p).toContain("the proof needs npm run test:local");
    expect(p).toContain('lists npm test, but no proof file of this row runs with it');
    const fake = good("AC-09", "`tests/local/real.test.ts`", "`npm run test:local`, `npm run lint`");
    expect(mapProblems(all({ "AC-09": fake }), [], files, scripts2).join("\n")).toContain('"npm run lint" is not an npm script');
    const fine = good("AC-09", "`tests/local/real.test.ts`", "`npm run test:local`");
    expect(mapProblems(all({ "AC-09": fine }), [], files, scripts2).filter((x) => x.startsWith("AC-09"))).toEqual([]);
  });

  it("acceptance map: an eval file may name the id in its header; a row without any backticked proof is a problem", () => {
    const ev = good("AC-08", "`evals/deterministic/x.test.ts`", "`npm test`, `npm run eval:det`");
    expect(mapProblems(all({ "AC-08": ev }), [], files, scripts2).filter((x) => x.startsWith("AC-08"))).toEqual([]);
    const none = good("AC-08", "see the plan");
    expect(mapProblems(all({ "AC-08": none }), [], files, scripts2).join("\n")).toContain("AC-08: no proof file is named in backticks");
  });

  it("acceptance map: the parser reports a row with the wrong number of cells, and titles are read from describe, it and test", () => {
    const parsed = parseRows("| AC-01 | only | three |\n| AC-02 | a | b | c | d |\n| not a row |");
    expect(parsed.malformed).toEqual(["AC-01 has 3 cells, expected 5"]);
    expect(parsed.rows.map((r) => r.id)).toEqual(["AC-02"]);
    expect(titlesOf(`describe("a AC-01", () => { it('b AC-02', () => {}); test.skip(\`c AC-03\`, () => {}); });`)).toEqual(["a AC-01", "b AC-02", "c AC-03"]);
    const sample = (...ids: string[]): string => ids.map((id) => `it("${id}: x", () => {});`).join(" ");
    const wide = String(27);
    expect(strayIds(sample("AC-" + wide, "AC-4", "AC-04/AC-11"))).toEqual(["AC-27", "AC-4"]);
    expect(strayIds(sample("AC-04", "AC-26"))).toEqual([]);
  });
});

describe("acceptance map: the CI workflow", () => {
  const ci = read(".github/workflows/ci.yml");
  const npmSteps = [...ci.matchAll(/^\s+run: (npm [^\n]+)$/gm)].map((m) => m[1].trim());

  it("acceptance map: CI runs the documented commands in the documented order, and each is a real npm script", () => {
    expect(npmSteps).toEqual(["npm ci", "npm run typecheck", "npm test", "npm run eval:det", "npm run build", "npm run test:build", "npm run smoke:run"]);
    for (const step of npmSteps.slice(1)) {
      const m = /^npm (?:run )?([a-z:-]+)$/.exec(step);
      expect(m && scripts.has(m[1]), `${step} is not an npm script`).toBe(true);
    }
  });

  it("acceptance map: CI uses no secret, no key, no Docker and no deploy step, only two pinned first-party actions, and none of the local-only or model commands", () => {
    expect(ci).not.toMatch(/secrets\./i);
    expect(ci).not.toMatch(/ANTHROPIC/i);
    expect(ci).not.toMatch(/\bdocker\b/i);
    expect(ci).not.toMatch(/^\s+run:.*\b(vercel|eval:model|record|test:local)\b/im);
    const uses = [...ci.matchAll(/^\s+- uses: (\S+)$/gm)].map((m) => m[1]);
    expect(uses).toEqual(["actions/checkout@v4", "actions/setup-node@v4"]);
    expect(ci).toMatch(/runs-on: ubuntu-latest/);
    expect(ci).toMatch(/node-version: 24/);
  });
});
