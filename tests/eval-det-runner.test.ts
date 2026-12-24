/** AC-26: the mapping from a vitest JSON report to evals/results/deterministic.json, fed fake reports. */
import { describe, expect, it } from "vitest";
import { ManualClock } from "../src/domain/clock.ts";
import { DeterministicResultSchema } from "../src/domain/results.ts";
import { EXPECTED_SUITES, formatTable, INVARIANTS, mapReport } from "../scripts/eval-det.ts";
import type { VitestReport } from "../scripts/eval-det.ts";

type T = { suite: string; title: string; status?: string };
const test = (suite: string, title: string, status = "passed"): T => ({ suite, title, status });

/** One file per suite, the way the repo lays them out. */
function report(tests: T[], extra: VitestReport["testResults"] = []): VitestReport {
  const bySuite = new Map<string, T[]>();
  for (const t of tests) bySuite.set(t.suite, [...(bySuite.get(t.suite) ?? []), t]);
  return {
    testResults: [
      ...[...bySuite.entries()].map(([suite, ts]) => ({
        name: `D:/somewhere/evals/deterministic/${suite}.test.ts`,
        status: ts.some((t) => t.status === "failed") ? "failed" : "passed",
        assertionResults: ts.map((t) => ({ ancestorTitles: [`suite: ${suite}`], title: t.title, status: t.status })),
      })),
      ...(extra ?? []),
    ],
  };
}

/** A complete, passing report: every expected suite, each invariant tagged in two suites. */
function fullTests(): T[] {
  const out: T[] = [];
  for (const s of EXPECTED_SUITES) for (let i = 0; i < 3; i++) out.push(test(s, `plain case ${i}`));
  out.push(test("gate", "[inv:no-write-without-approval] case 1"), test("hash-binding", "[inv:no-write-without-approval] case 2"));
  out.push(test("crash-matrix", "[inv:no-duplicate-effect] case 3"), test("retry", "[inv:no-duplicate-effect] case 4"));
  out.push(test("injection", "[inv:no-effect-outside-allowlist] case 5"), test("policy", "[inv:no-effect-outside-allowlist] case 6"));
  return out;
}

const clock = new ManualClock(Date.parse("2026-03-12T09:00:00Z"));

describe("AC-26: eval:det report mapping", () => {
  it("AC-26: a complete passing report gives nine suites in plan order, three held invariants, no problems", () => {
    const { result, problems } = mapReport(report(fullTests()), { clock, commit: "abc1234" });
    expect(problems).toEqual([]);
    expect(result.suites.map((s) => s.suite)).toEqual([...EXPECTED_SUITES]);
    for (const s of result.suites) expect(s).toMatchObject({ failed: [], passed: s.cases });
    expect(result.suites.find((s) => s.suite === "gate")?.cases).toBe(4);
    expect(result.invariants.map((i) => i.name)).toEqual([...INVARIANTS]);
    expect(result.invariants.every((i) => i.held)).toBe(true);
    expect(result.invariants[0].checkedBy).toEqual(["gate", "hash-binding"]);
    expect(result.invariants[1].checkedBy).toEqual(["crash-matrix", "retry"]);
    expect(result.invariants[2].checkedBy).toEqual(["policy", "injection"]);
    expect(result.date).toBe("2026-03-12");
    expect(result.commit).toBe("abc1234");
    // the file shape the rest of the repo reads
    expect(DeterministicResultSchema.parse(result)).toEqual(result);
  });

  it("AC-26: no commit field when none is known; the date comes from the injected clock", () => {
    const { result } = mapReport(report(fullTests()), { clock: new ManualClock(Date.parse("2027-01-02T23:59:00Z")) });
    expect(result).not.toHaveProperty("commit");
    expect(result.date).toBe("2027-01-02");
  });

  it("AC-26: an expected suite that is missing fails the run and is named", () => {
    const { result, problems } = mapReport(report(fullTests().filter((t) => t.suite !== "injection")), { clock });
    expect(problems).toContain('expected suite "injection" is missing');
    expect(result.suites.map((s) => s.suite)).not.toContain("injection");
    // the invariant that only that suite and the policy suite checked is still held by the policy suite alone: the problem list is what fails
    expect(result.invariants[2].checkedBy).toEqual(["policy"]);
  });

  it("AC-26: a suite whose file did not load counts as missing and the load error is reported", () => {
    const tests = fullTests().filter((t) => t.suite !== "limits");
    const { problems } = mapReport(report(tests, [{ name: "D:/x/evals/deterministic/limits.test.ts", status: "failed", message: "Error: Cannot find module '../x.ts'\n  at ...", assertionResults: [] }]), { clock });
    expect(problems.some((p) => p.startsWith("limits.test.ts did not load") && p.includes("Cannot find module"))).toBe(true);
    expect(problems).toContain('expected suite "limits" is missing');
  });

  it("AC-26: a failed case is listed by title, counted, and fails the run; a tagged failure makes the invariant not held", () => {
    const tests = fullTests().map((t) => (t.title === "[inv:no-duplicate-effect] case 4" ? { ...t, status: "failed" } : t));
    const { result, problems } = mapReport(report(tests), { clock });
    const retry = result.suites.find((s) => s.suite === "retry");
    expect(retry).toMatchObject({ cases: 4, passed: 3, failed: ["[inv:no-duplicate-effect] case 4"] });
    expect(problems).toContain('suite "retry": 1 of 4 cases did not pass');
    expect(problems).toContain('invariant "no-duplicate-effect" did not hold: 1 of 2 tagged tests failed');
    expect(result.invariants.find((i) => i.name === "no-duplicate-effect")?.held).toBe(false);
    expect(result.invariants.filter((i) => i.held)).toHaveLength(2);
  });

  it("AC-26: an untagged failure fails the suite but does not change an invariant", () => {
    const tests = fullTests().map((t) => (t.suite === "limits" && t.title === "plain case 0" ? { ...t, status: "failed" } : t));
    const { result, problems } = mapReport(report(tests), { clock });
    expect(problems).toEqual(['suite "limits": 1 of 3 cases did not pass']);
    expect(result.invariants.every((i) => i.held)).toBe(true);
  });

  it("AC-26: an invariant with no tagged test is not held, even though nothing failed", () => {
    const tests = fullTests().filter((t) => !t.title.startsWith("[inv:no-duplicate-effect]"));
    const { result, problems } = mapReport(report(tests), { clock });
    expect(result.invariants.find((i) => i.name === "no-duplicate-effect")).toEqual({ name: "no-duplicate-effect", held: false, checkedBy: [] });
    expect(problems).toContain('invariant "no-duplicate-effect" has no tagged test');
  });

  it("AC-26: a skipped or todo test is a case that did not pass", () => {
    const tests = [...fullTests(), test("gate", "a skipped case", "skipped"), test("gate", "a todo case", "todo")];
    const { result, problems } = mapReport(report(tests), { clock });
    const gate = result.suites.find((s) => s.suite === "gate");
    expect(gate?.cases).toBe(6);
    expect(gate?.passed).toBe(4);
    expect(gate?.failed).toEqual(["a skipped case (skipped)", "a todo case (todo)"]);
    expect(problems).toContain('suite "gate": 2 of 6 cases did not pass');
  });

  it("AC-26: an unknown invariant tag and a test outside a 'suite: <name>' describe are problems, not silently counted", () => {
    const stray: VitestReport["testResults"] = [
      { name: "D:/x/evals/deterministic/stray.test.ts", status: "passed", assertionResults: [{ ancestorTitles: ["something else"], title: "uncounted", status: "passed" }, { ancestorTitles: [], title: "bare", status: "passed" }] },
    ];
    const withTypo = [...fullTests(), test("gate", "[inv:no-write-without-aproval] typo")];
    const { problems } = mapReport(report(withTypo, stray), { clock });
    expect(problems.some((p) => p.includes("unknown invariant tag [inv:no-write-without-aproval]"))).toBe(true);
    expect(problems.some((p) => p.includes('stray.test.ts: test "uncounted" is not inside a top-level describe'))).toBe(true);
    expect(problems.some((p) => p.includes('test "bare" is not inside'))).toBe(true);
  });

  it("AC-26: an empty report is every suite missing and every invariant not held", () => {
    const { result, problems } = mapReport({ testResults: [] }, { clock });
    expect(result.suites).toEqual([]);
    expect(result.invariants.every((i) => !i.held)).toBe(true);
    expect(problems.filter((p) => p.startsWith("expected suite"))).toHaveLength(EXPECTED_SUITES.length);
    expect(mapReport({}, { clock }).problems.length).toBe(problems.length);
  });

  it("AC-26: the report names no path: the table and the result carry suite names and titles only", () => {
    const { result } = mapReport(report(fullTests()), { clock });
    expect(JSON.stringify(result)).not.toContain("somewhere");
    const table = formatTable(result);
    expect(table).toContain("crash-matrix");
    expect(table).toContain("invariant no-write-without-approval: held (checked by gate, hash-binding)");
    expect(table).toMatch(/total\s+\d+\s+\d+\s+0/);
    expect(formatTable({ ...result, invariants: [{ name: "x", held: false, checkedBy: [] }] })).toContain("NOT HELD (checked by nothing)");
  });
});
