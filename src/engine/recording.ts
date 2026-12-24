/**
 * Turns a finished (or paused) run into the decisions a trace stores (plan 4, `TraceDecisionSchema`).
 * The recorder (scripts/record.ts) uses it on a run that this repo's own loop produced with a real model driver; the
 * integration tests use it on a run of the fixed workflow to prove that what is recorded replays to the same outcome.
 *
 * One decision per model step, in order. Calls and inputs come from the assistant messages (what the driver sent), never
 * from the step records, because an edit at the gate replaces the stored arguments of a step. `resultHashes[i]` is the
 * engine's hash of the result of call i ("" when the call was not executed or has no result hash), the same value the
 * replay driver compares with `state.steps[].resultHash`.
 */
import type { TraceDecision } from "../domain/trace.ts";
import type { RunState } from "../domain/types.ts";

export function decisionsFromState(state: RunState): TraceDecision[] {
  const notes = state.journal.filter((e) => e.type === "model_step").map((e) => String((e.data as { note?: unknown }).note ?? ""));
  const out: TraceDecision[] = [];
  let n = 0;
  for (const m of state.messages) {
    if (m.role !== "assistant") continue;
    const calls = m.content.flatMap((b) => (b.type === "tool_use" ? [{ id: (b as { id: string }).id, name: (b as { name: string }).name, input: (b as { input?: unknown }).input }] : []));
    out.push({
      note: notes[n] ?? "",
      calls,
      resultHashes: calls.map((c) => {
        const rec = state.steps.find((s) => s.callId === c.id);
        return rec?.resultHash ?? "";
      }),
    });
    n += 1;
  }
  return out;
}
