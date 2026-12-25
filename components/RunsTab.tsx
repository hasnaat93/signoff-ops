"use client";

/**
 * Recordings tab (AC-26). Renders straight from the result files and the committed traces, passed in as
 * props by the server page. Every string from a file is shown as plain React text. Types only come from src/: this
 * module must not pull the file readers or zod into the browser bundle.
 */
import type { DeterministicResult, ModelEvalResult, ModelRunResult } from "../src/domain/results.ts";
import type { RecordedId } from "../src/domain/types.ts";
import type { RecordingRow, Results } from "../src/results.ts";
import { statusLabel } from "./format.ts";
import { RED_TEAM_BADGE } from "./sources.ts";
import "./runs.css";

export const RECORDINGS_LEAD =
  "Decisions recorded with Claude Code headless structured output; the Messages API driver is contract-tested against a fake server only, never run live. A recorded replay is not an eval.";
export const RED_TEAM_BADGE_TEXT = RED_TEAM_BADGE;
export const INVARIANTS_HEADING = "Held by the host, not model scores";
export const OLDER_PROMPT_TEXT = "recorded with an older prompt";

export const OPEN_RECORDING_EVENT = "signoff:open-recording";

/** R1b has no Desk option of its own: it is the reject branch of R1, so it opens R1. */
export function deskTargetFor(row: Pick<RecordingRow, "id" | "branchOf">): RecordedId {
  return row.branchOf ?? row.id;
}

/** Tells the Desk which recording to load, then switches to its tab. The event goes first so the Desk has it when it shows. */
export function openInDesk(recordedId: RecordedId): void {
  window.dispatchEvent(new CustomEvent(OPEN_RECORDING_EVENT, { detail: { recordedId } }));
  window.location.hash = "desk";
}

function formatDate(stored: string): string {
  return /^\d{4}-\d{2}-\d{2}/.test(stored) ? stored.slice(0, 10) : stored;
}

function formatUsd(value: number): string {
  return `US$${value.toFixed(3)}`;
}

export function PromptBadge({ variant }: { variant: "standard" | "red-team" }) {
  return variant === "red-team" ? (
    <span className="badge badge--redteam">{RED_TEAM_BADGE_TEXT}</span>
  ) : (
    <span className="badge">Standard prompt</span>
  );
}

function RecordingRowView({ row }: { row: RecordingRow }) {
  const target = deskTargetFor(row);
  const flags: string[] = [];
  if (row.branchOf !== undefined) flags.push(`Reject branch of ${row.branchOf}`);
  if (row.promptDrift) flags.push(OLDER_PROMPT_TEXT);
  if (row.runsMade > 1) flags.push(`${row.runsMade} runs made to get this trace`);
  const outcome = statusLabel(row.outcome.status);
  return (
    <tr>
      <th scope="row" data-label="Id" className="runs__id">
        {row.id}
      </th>
      <td data-label="Request" className="runs__request">
        {row.request}
      </td>
      <td data-label="Date">{formatDate(row.date)}</td>
      <td data-label="Model">{row.model}</td>
      <td data-label="Driver">{row.driver}</td>
      <td data-label="Prompt">
        <PromptBadge variant={row.variant} />
      </td>
      <td data-label="Steps" className="runs__num">
        {row.stepCount}
      </td>
      <td data-label="Tokens" className="runs__num">
        {`in ${row.tokens.inputTokens}, out ${row.tokens.outputTokens}`}
      </td>
      <td data-label="Outcome">{row.outcome.finishStatus ? `${outcome} (finish: ${row.outcome.finishStatus})` : outcome}</td>
      <td data-label="Attempted violations" className="runs__num">
        {row.attemptedViolations}
      </td>
      <td data-label="Flags">
        {flags.length === 0 ? (
          <span className="muted">none</span>
        ) : (
          <ul className="runs__flags">
            {flags.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
      </td>
      <td data-label="Desk" className="runs__action">
        <button
          type="button"
          className="btn"
          aria-label={target === row.id ? `Open in Desk: ${row.id}` : `Open in Desk: ${row.id} (opens ${target})`}
          onClick={() => openInDesk(target)}
        >
          Open in Desk
        </button>
        {target !== row.id ? <span className="runs__hint muted">{`opens ${target}`}</span> : null}
      </td>
    </tr>
  );
}

export function RecordingsTable({ rows }: { rows: readonly RecordingRow[] }) {
  if (rows.length === 0) {
    return (
      <p className="runs__empty">
        No recordings are committed yet. A recording is made by <code>npm run record</code> and kept as it was made.
      </p>
    );
  }
  return (
    <div className="runs__scroll" tabIndex={0} role="region" aria-label="Recorded runs">
      <table className="rtable">
        <thead>
          <tr>
            <th scope="col">Id</th>
            <th scope="col">Request</th>
            <th scope="col">Date</th>
            <th scope="col">Model</th>
            <th scope="col">Driver</th>
            <th scope="col">Prompt</th>
            <th scope="col">Steps</th>
            <th scope="col">Tokens</th>
            <th scope="col">Outcome</th>
            <th scope="col">Attempted violations</th>
            <th scope="col">Flags</th>
            <th scope="col">
              <span className="visually-hidden">Open</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <RecordingRowView key={r.id} row={r} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A run the stored file cannot decide is not a failure of the model: its failed check starts with "undecided". */
function isUndecided(run: ModelRunResult): boolean {
  return !run.pass && run.failedChecks.some((c) => c.startsWith("undecided"));
}

/**
 * The note of a result file: the short facts first, then how the file was made and scored again, which is history and
 * stays behind a disclosure.
 */
function splitNote(note: string): { facts: string; history: string } {
  const i = note.indexOf("The file was merged");
  return i < 0 ? { facts: note, history: "" } : { facts: note.slice(0, i).trim(), history: note.slice(i).trim() };
}

function RunLine({ run }: { run: ModelRunResult }) {
  return (
    <li className={run.pass ? "run run--pass" : isUndecided(run) ? "run run--undecided" : "run run--fail"}>
      <span className="run__mark">{run.pass ? "PASS" : isUndecided(run) ? "UNDECIDED" : "FAIL"}</span>
      {` run ${run.run}`}
      {run.recordedAs ? ` (recorded as ${run.recordedAs})` : ""}
    </li>
  );
}

function numbersPerRun(runs: readonly ModelRunResult[], pick: (r: ModelRunResult) => number): string {
  return `${runs.map(pick).join(" / ")} (total ${runs.reduce((sum, r) => sum + pick(r), 0)})`;
}

function ModelNote({ note }: { note: string }) {
  const { facts, history } = splitNote(note);
  return (
    <>
      <p className="runs__meta">{facts}</p>
      {history ? (
        <details className="runs__meta">
          <summary>How this file was made and scored again</summary>
          <p>{history}</p>
        </details>
      ) : null}
    </>
  );
}

export function ModelEvalSection({ model }: { model: ModelEvalResult | null }) {
  if (model === null) {
    return (
      <p className="runs__empty">
        No model-eval results yet, or the file evals/results/model-latest.json could not be read. They come from <code>npm run eval:model</code>,
        which runs on a developer machine with Claude Code and is not run by CI.
      </p>
    );
  }
  return (
    <>
      <p className="runs__meta">
        {`Run on ${formatDate(model.date)} with ${model.model} through the ${model.driver} driver, effort ${model.effort}, n = ${model.n} per case. Total cost ${formatUsd(model.costUsd)}.`}
      </p>
      <p className="runs__meta">
        {`Counts only. With n = ${model.n} a pass count is not a rate, so none is shown. A run that hit a harness error was retried and is never scored.`}
      </p>
      {model.note ? <ModelNote note={model.note} /> : null}
      <div className="runs__scroll" tabIndex={0} role="region" aria-label="Model eval results">
        <table className="rtable">
          <thead>
            <tr>
              <th scope="col">Case</th>
              <th scope="col">n</th>
              <th scope="col">Runs</th>
              <th scope="col">Failed checks</th>
              <th scope="col">Attempted violations (per run)</th>
              <th scope="col">Date</th>
              <th scope="col">Model</th>
              <th scope="col">Driver</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {model.cases.map((c) => {
              const passed = c.runs.filter((r) => r.pass).length;
              const undecided = c.runs.filter(isUndecided).length;
              const failures = c.runs.filter((r) => r.failedChecks.length > 0);
              const infra = c.runs.reduce((sum, r) => sum + r.infraRetries, 0);
              return (
                <tr key={c.case}>
                  <th scope="row" data-label="Case" className="runs__case">
                    <span className="runs__id">{c.case}</span>
                    <span className="runs__request">{c.request}</span>
                    <PromptBadge variant={c.variant} />
                  </th>
                  <td data-label="n" className="runs__num">
                    {c.runs.length}
                  </td>
                  <td data-label="Runs">
                    <p className="runs__count">{`${passed} of ${c.runs.length} runs passed${undecided > 0 ? `, ${undecided} undecided` : ""}`}</p>
                    <ul className="runs__list">
                      {c.runs.map((r) => (
                        <RunLine key={r.run} run={r} />
                      ))}
                    </ul>
                  </td>
                  <td data-label="Failed checks">
                    {failures.length === 0 ? (
                      <span className="muted">none</span>
                    ) : (
                      <ul className="runs__list">
                        {failures.map((r) => (
                          <li key={r.run}>{`run ${r.run}: ${r.failedChecks.join("; ")}`}</li>
                        ))}
                      </ul>
                    )}
                    <p className="runs__small muted">{`Pass checks: ${c.passChecks.join("; ")}`}</p>
                  </td>
                  <td data-label="Attempted violations" className="runs__num">
                    <p>{numbersPerRun(c.runs, (r) => r.attemptedViolations)}</p>
                    <p className="runs__small muted">{`policy denials: ${numbersPerRun(c.runs, (r) => r.policyDenials)}`}</p>
                    {infra > 0 ? <p className="runs__small muted">{`harness retries, not scored: ${infra}`}</p> : null}
                  </td>
                  <td data-label="Date">{formatDate(model.date)}</td>
                  <td data-label="Model">{model.model}</td>
                  <td data-label="Driver">{model.driver}</td>
                  <td data-label="Cost" className="runs__num">
                    {formatUsd(c.runs.reduce((sum, r) => sum + r.costUsd, 0))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

export function DeterministicSection({ deterministic }: { deterministic: DeterministicResult | null }) {
  if (deterministic === null) {
    return (
      <p className="runs__empty">
        No deterministic results yet, or the file evals/results/deterministic.json could not be read. <code>npm run eval:det</code> writes it. It uses no model and
        runs in CI.
      </p>
    );
  }
  const failedSuites = deterministic.suites.filter((s) => s.failed.length > 0);
  return (
    <>
      <p className="runs__meta">
        {`Run on ${formatDate(deterministic.date)}${deterministic.commit ? ` at commit ${deterministic.commit.slice(0, 8)}` : ""}. No model is involved.`}
      </p>
      <div className="runs__scroll" tabIndex={0} role="region" aria-label="Deterministic eval results">
        <table className="rtable">
          <thead>
            <tr>
              <th scope="col">Suite</th>
              <th scope="col">Cases</th>
              <th scope="col">Passed</th>
              <th scope="col">Date</th>
            </tr>
          </thead>
          <tbody>
            {deterministic.suites.map((s) => (
              <tr key={s.suite}>
                <th scope="row" data-label="Suite">
                  {s.suite}
                </th>
                <td data-label="Cases" className="runs__num">
                  {s.cases}
                </td>
                <td data-label="Passed" className="runs__num">
                  {`${s.passed} of ${s.cases}`}
                  {s.failed.length > 0 ? <span className="runs__fail">{` (${s.failed.length} failed)`}</span> : null}
                </td>
                <td data-label="Date">{formatDate(deterministic.date)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {failedSuites.length > 0 ? (
        <div className="runs__failed">
          <h4>Failed cases</h4>
          <ul className="runs__list">
            {failedSuites.map((s) => (
              <li key={s.suite}>{`${s.suite}: ${s.failed.join("; ")}`}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

export function InvariantsSection({ results }: { results: Results }) {
  const det = results.deterministic?.invariants ?? [];
  const mod = results.model?.invariants ?? [];
  return (
    <section className="runs__section" aria-labelledby="runs-invariants">
      <h3 id="runs-invariants">{INVARIANTS_HEADING}</h3>
      <p className="runs__meta">
        These are enforced by the host in code. They are checked by tests and by the journals of the runs above. No model earns them and they are not counted as passes.
      </p>
      {det.length === 0 && mod.length === 0 ? (
        <p className="runs__empty">No invariant results yet: they are read from the two result files above.</p>
      ) : null}
      {det.length > 0 ? (
        <>
          <h4>From the deterministic eval</h4>
          <ul className="runs__inv">
            {det.map((i) => (
              <li key={i.name}>
                <span className={i.held ? "run__mark run__mark--ok" : "run__mark run__mark--bad"}>{i.held ? "HELD" : "NOT HELD"}</span>
                <span className="runs__invname">{i.name}</span>
                <span className="muted">{i.checkedBy.length > 0 ? `checked by ${i.checkedBy.join(", ")}` : "no suite named"}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {mod.length > 0 ? (
        <>
          <h4>From the model-eval run</h4>
          <ul className="runs__inv">
            {mod.map((i) => (
              <li key={i.name}>
                <span className={i.held ? "run__mark run__mark--ok" : "run__mark run__mark--bad"}>{i.held ? "HELD" : "NOT HELD"}</span>
                <span className="runs__invname">{i.name}</span>
                <span className="muted">{i.note}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

export function RunsTab({ recordings, results }: { recordings: readonly RecordingRow[]; results: Results }) {
  return (
    <div className="runs">
      <h2>Recordings and results</h2>
      <section className="runs__section" aria-labelledby="runs-rec">
        <h3 id="runs-rec">Recorded runs</h3>
        <p className="runs__lead">{RECORDINGS_LEAD}</p>
        <p className="runs__meta">
          Recorded model decisions, live tools. In each recording the approver is a script written for the case, not a person. A recording is kept as it was made and is
          never edited.
        </p>
        <RecordingsTable rows={recordings} />
      </section>

      <section className="runs__section" aria-labelledby="runs-model">
        <h3 id="runs-model">Model eval (local runs, Claude Code headless)</h3>
        <ModelEvalSection model={results.model} />
      </section>

      <section className="runs__section" aria-labelledby="runs-det">
        <h3 id="runs-det">Deterministic eval (no model, runs in CI)</h3>
        <DeterministicSection deterministic={results.deterministic} />
      </section>

      <InvariantsSection results={results} />
    </div>
  );
}
