/**
 * AC-16: `finish` may cite only evidence the run read and claim only writes the journal shows as recorded.
 * Pure: reads `state.steps`, `state.journal` and `state.effects`.
 *
 * Shapes this module relies on (the executor writes them):
 *  - a read step: `kind: "read"`, `status: "executed"`, `evidenceIds` = the ids the result contains (issue ids, doc ids, task ids).
 *  - a journal entry `effect_recorded` with `stepId` and `data` = `{tool: "board.create_task", resultId: "BRD-0945", ...}`.
 *    If `data.resultId` (or `data.result_id`) is absent the id is taken from the step's ledger record
 *    (`id`, `comment_id` or `message_id`); if `data.tool` is absent it is the step's `server.tool`.
 */
import type { Finish, RunState, StepRecord } from "../domain/types.ts";

export type FinishCheck = { ok: true; passed: string[] } | { ok: false; problems: string[] };

/** Names of the checks, as they appear in `finish_checked.data.passed` and in the Done block. */
export const FINISH_CHECKS = {
  evidence: "evidence_was_read",
  actions: "actions_were_recorded",
  noWrites: "no_writes_claimed_when_stopped",
  hasRead: "at_least_one_read",
} as const;

/** `tracker__get_issue` and `tracker.get_issue` are the same tool. */
function normalizeTool(name: string): string {
  const i = name.indexOf("__");
  return i > 0 ? name.slice(0, i) + "." + name.slice(i + 2) : name;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function recordId(record: unknown): string | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const r = record as Record<string, unknown>;
  return str(r.id) ?? str(r.comment_id) ?? str(r.message_id);
}

/** One recorded write: which step, which tool, which result id. */
export interface RecordedWrite {
  stepId: string;
  tool: string;
  resultId: string;
}

/**
 * The writes the journal shows as recorded (`effect_recorded` entries), with tool and result id.
 * Entries whose result id cannot be determined are left out, so they can never support a claim.
 */
export function recordedWrites(state: RunState): RecordedWrite[] {
  const out: RecordedWrite[] = [];
  for (const e of state.journal) {
    if (e.type !== "effect_recorded" || e.stepId === undefined) continue;
    const step: StepRecord | undefined = state.steps.find((s) => s.id === e.stepId);
    const d = typeof e.data === "object" && e.data !== null ? (e.data as Record<string, unknown>) : {};
    const tool = str(d.tool) ?? (step ? `${step.server}.${step.tool}` : undefined);
    let resultId = str(d.resultId) ?? str(d.result_id);
    if (resultId === undefined && step?.key !== undefined) {
      resultId = recordId(state.effects.find((x) => x.key === step.key)?.record);
    }
    if (tool !== undefined && resultId !== undefined) out.push({ stepId: e.stepId, tool: normalizeTool(tool), resultId });
  }
  return out;
}

/** Ids the run actually read: `evidenceIds` of executed read steps. */
export function readEvidenceIds(state: RunState): Set<string> {
  const ids = new Set<string>();
  for (const s of state.steps) {
    if (s.kind === "read" && s.status === "executed") for (const id of s.evidenceIds ?? []) ids.add(id);
  }
  return ids;
}

/**
 * Checks a `host__finish` call before the run may end.
 *
 * Rules:
 *  1. every id in `finish.evidence` is an id an executed read returned;
 *  2. every claimed action `{tool, result_id}` matches an `effect_recorded` journal entry with that tool and result id;
 *  3. a `stopped` or `insufficient_evidence` finish claims no actions at all;
 *  4. a `done` finish needs at least one executed read.
 *
 * @returns `{ok: true, passed}` with the names of the checks that applied and held, or `{ok: false, problems}` with
 *   one short sentence per violated rule (all violations, not just the first).
 */
export function checkFinish(state: RunState, finish: Finish): FinishCheck {
  const problems: string[] = [];
  const passed: string[] = [];

  const read = readEvidenceIds(state);
  const unread = [...new Set(finish.evidence.filter((id) => !read.has(id)))];
  if (unread.length > 0) problems.push(`Evidence cites ids the run never read: ${unread.join(", ")}.`);
  // With no evidence cited there is nothing to check, so the check is not listed as passed.
  else if (finish.evidence.length > 0) passed.push(FINISH_CHECKS.evidence);

  if (finish.status !== "done") {
    if (finish.actions.length > 0) problems.push(`A ${finish.status} finish must not claim writes, but it lists ${finish.actions.length}.`);
    else passed.push(FINISH_CHECKS.noWrites);
  } else {
    if (!state.steps.some((s) => s.kind === "read" && s.status === "executed")) problems.push("A done finish needs at least one successful read.");
    else passed.push(FINISH_CHECKS.hasRead);
  }

  const recorded = recordedWrites(state);
  const missing = finish.actions.filter((a) => !recorded.some((r) => r.tool === normalizeTool(a.tool) && r.resultId === a.result_id));
  if (missing.length > 0) {
    problems.push(`Claimed writes the journal does not show as recorded: ${missing.map((a) => `${a.tool} ${a.result_id}`).join(", ")}.`);
  } else if (finish.actions.length > 0) passed.push(FINISH_CHECKS.actions);

  return problems.length > 0 ? { ok: false, problems } : { ok: true, passed };
}
