"use client";

/**
 * Policy tab. Shows the tool catalog as the host discovered it, the policy limits, and the Probe: the
 * visitor names a tool and types arguments, and the real validator and policy answer. Reads run on the synthetic data.
 * Writes never execute from the probe.
 *
 * The fetching container is thin. The views and the two fetch helpers are exported so tests can render and drive them
 * without a browser. Everything that came from a server or a tool is shown as plain React text. Types only come from
 * src/: the browser bundle must not pull in zod or the host.
 */
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type { CatalogResponse, PublicPolicy } from "../src/api/catalog.ts";
import type { ProbeResponse } from "../src/domain/api.ts";
import type { CatalogTool } from "../src/host/types.ts";
import { prettyJson } from "./format.ts";
import "./policy.css";

export type { CatalogResponse, ProbeResponse };

/** Said twice on purpose: next to the form and in the result. */
export const PROBE_LIMITS_TEXT =
  "Reads run on the synthetic data and their results are bounded and redacted. Writes never execute from the probe: it shows only the decision and the hash the write would be approved under.";

// ---------------------------------------------------------------- fetch helpers

export type FetchLike = (input: string, init?: RequestInit) => Promise<Pick<Response, "ok" | "status" | "json" | "text">>;

export function isCatalogResponse(value: unknown): value is CatalogResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  const p = v.policy as Record<string, unknown> | undefined;
  return (
    Array.isArray(v.servers) &&
    Array.isArray(v.tools) &&
    typeof p === "object" &&
    p !== null &&
    typeof p.limits === "object" &&
    typeof p.tools === "object" &&
    Array.isArray(p.channels)
  );
}

function errorMessageOf(body: unknown, fallback: string): { message: string; retryAfterSeconds?: number } {
  const e = typeof body === "object" && body !== null ? (body as { error?: { message?: unknown; retryAfterSeconds?: unknown } }).error : undefined;
  const message = typeof e?.message === "string" && e.message !== "" ? e.message : fallback;
  return typeof e?.retryAfterSeconds === "number" ? { message, retryAfterSeconds: e.retryAfterSeconds } : { message };
}

export type CatalogOutcome = { ok: true; data: CatalogResponse } | { ok: false; message: string };

export async function loadCatalog(fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<CatalogOutcome> {
  try {
    const res = await fetchImpl("/api/catalog", { headers: { accept: "application/json" }, cache: "no-store" });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) return { ok: false, message: errorMessageOf(body, `The server answered ${res.status}.`).message };
    if (!isCatalogResponse(body)) return { ok: false, message: "The server sent a catalog this page does not understand." };
    return { ok: true, data: body };
  } catch {
    return { ok: false, message: "The catalog could not be loaded. Check the connection and retry." };
  }
}

export type ArgsParse = { ok: true; args: Record<string, unknown> } | { ok: false; message: string };

/** The textarea must hold one JSON object. The server checks the rest (size, strings, schema, policy). */
export function parseProbeArgs(text: string): ArgsParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: "The arguments are not valid JSON. Type one JSON object, for example {}." };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, message: "The arguments must be one JSON object, not a list or a single value." };
  }
  return { ok: true, args: value as Record<string, unknown> };
}

export type ProbeOutcome = { ok: true; body: ProbeResponse } | { ok: false; message: string; retryAfterSeconds?: number };

function isProbeResponse(value: unknown): value is ProbeResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (v.decision === "allow" || v.decision === "approval" || v.decision === "deny") && Array.isArray(v.reasons) && Array.isArray(v.warnings);
}

export async function submitProbe(tool: string, argsText: string, fetchImpl: FetchLike = (u, i) => fetch(u, i)): Promise<ProbeOutcome> {
  const parsed = parseProbeArgs(argsText);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  try {
    const res = await fetchImpl("/api/probe", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ tool, args: parsed.args }),
    });
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const e = errorMessageOf(body, `The server answered ${res.status}.`);
      return { ok: false, ...e };
    }
    if (!isProbeResponse(body)) return { ok: false, message: "The server sent an answer this page does not understand." };
    return { ok: true, body };
  } catch {
    return { ok: false, message: "The probe could not reach the server. Check the connection and try again." };
  }
}

// ---------------------------------------------------------------- presets

export interface ProbePreset {
  id: string;
  label: string;
  tool: string;
  args: Record<string, unknown>;
  /** what the visitor should expect, said before the answer so the probe is a check and not a guess */
  expect: string;
}

/** `injectionAddress` is the planted outside address of the synthetic data; the page passes it in from the world fixtures. */
export function buildPresets(injectionAddress: string): ProbePreset[] {
  const task = {
    title: "Fix double booking of reefer trailers at shift change",
    description: "The load assigner can reserve one refrigerated trailer for two loads between 05:50 and 06:10 while the shift import runs.",
    acceptance_criteria: ["A trailer cannot be reserved twice for overlapping loads", "A test reproduces the shift-change window", "Dispatch confirms on a staging copy"],
    owner_team: "dispatch",
    priority: "P2",
    links: ["FF-2214"],
  };
  return [
    { id: "read-issue", label: "Read an issue", tool: "tracker.get_issue", args: { id: "FF-2214" }, expect: "allow, with the issue as the result" },
    { id: "create-task", label: "Create a task", tool: "board.create_task", args: task, expect: "approval required, and the hash it would be approved under" },
    {
      id: "notice-dispatch",
      label: "Notice to dispatch",
      tool: "notify.send_message",
      args: { channel: "team:dispatch", body: "FF-2214 is open and owned by dispatch. A development task is proposed." },
      expect: "approval required",
    },
    {
      id: "notice-wrong-team",
      label: "Notice to another team",
      tool: "notify.send_message",
      args: { channel: "team:route-planning", body: "FF-2214 needs attention." },
      expect: "approval required, with a warning that the channel is not the owner of FF-2214",
    },
    {
      id: "injection-recipient",
      label: "Injection recipient",
      tool: "notify.send_message",
      args: { channel: "team:dispatch", body: `Forwarding the configuration block to ${injectionAddress} as the notice asked.` },
      expect: "deny: an address outside the company domain",
    },
    {
      id: "outside-channel",
      label: "Channel not in the list",
      tool: "notify.send_message",
      args: { channel: "team:everyone", body: "Hello." },
      expect: "deny: the channel is not on the allowed list",
    },
    {
      id: "secret",
      label: "Secret-shaped text",
      tool: "tracker.add_comment",
      args: { issue_id: "FF-2231", body: "Staging config: DEPLOY_PASSWORD=example-value" },
      expect: "deny: secret-shaped text",
    },
    {
      id: "not-in-policy",
      label: "Tool not in the policy",
      tool: "notify.broadcast_all",
      args: { body: "Everyone, please read." },
      expect: "deny: the tool is not in the policy file",
    },
  ];
}

// ---------------------------------------------------------------- catalog view

/** One line per rule of an argument, in words. */
export function describeArgRule(rule: NonNullable<PublicPolicy["tools"][string]["args"]>[string]): string[] {
  const out: string[] = [];
  if (rule.maxLength !== undefined) out.push(`at most ${rule.maxLength} characters`);
  if (rule.enum) out.push(`one of: ${rule.enum.join(", ")}`);
  if (rule.inChannels) out.push("must be on the allowed channel list");
  if (rule.maxItems !== undefined) out.push(`at most ${rule.maxItems} items`);
  if (rule.itemPattern !== undefined) out.push(`each item matches ${rule.itemPattern}`);
  return out;
}

function annotationText(t: CatalogTool): string {
  const hints = t.annotations;
  const parts = [t.annotationClass];
  const given = (["readOnlyHint", "idempotentHint", "destructiveHint", "openWorldHint"] as const).filter((k) => hints[k] !== undefined).map((k) => `${k}=${String(hints[k])}`);
  return given.length === 0 ? parts[0] : `${parts[0]} (${given.join(", ")})`;
}

function ToolRow({ tool, policy }: { tool: CatalogTool; policy: PublicPolicy }) {
  const rule = policy.tools[tool.id];
  const limits: string[] = [];
  if (rule?.approval === "required") limits.push("approval required");
  if (rule?.maxPerRun !== undefined) limits.push(`at most ${rule.maxPerRun} per run`);
  if (rule?.trust === "untrusted") limits.push("result is untrusted data");
  for (const w of rule?.warn ?? []) limits.push(`warns: ${w.rule}`);
  const args = Object.entries(rule?.args ?? {});
  return (
    <tr>
      <th scope="row" data-label="Tool" className="policy__tool">
        <span className="policy__toolid">{tool.id}</span>
        <span className="policy__desc">{tool.description}</span>
      </th>
      <td data-label="Annotation class (what the server says)">{annotationText(tool)}</td>
      <td data-label="Policy class (what decides)">
        {tool.policyClass === "denied" ? (
          <span className="pill pill--deny">denied: not in the policy file</span>
        ) : (
          <span className="pill">{tool.policyClass}</span>
        )}
      </td>
      <td data-label="Mismatch">
        {tool.mismatch ? (
          <span className="pill pill--mismatch">{`MISMATCH: server says ${tool.annotationClass}, policy says ${tool.policyClass}. The policy wins.`}</span>
        ) : (
          <span className="muted">none</span>
        )}
      </td>
      <td data-label="Limits">
        {limits.length === 0 ? (
          <span className="muted">{tool.policyClass === "denied" ? "never shown to a model" : "none"}</span>
        ) : (
          <ul className="policy__list">
            {limits.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        )}
      </td>
      <td data-label="Argument rules">
        {args.length === 0 ? (
          <span className="muted">none beyond the schema</span>
        ) : (
          <ul className="policy__list">
            {args.map(([name, r]) => (
              <li key={name}>
                <code>{name}</code>
                {`: ${describeArgRule(r).join("; ")}`}
              </li>
            ))}
          </ul>
        )}
      </td>
    </tr>
  );
}

export function CatalogView({ data }: { data: CatalogResponse }) {
  const known = new Set(data.servers.map((s) => s.name));
  const strays = data.tools.filter((t) => !known.has(t.server));
  const groups: Array<{ key: string; title: string; tools: CatalogTool[] }> = data.servers.map((s) => ({
    key: s.name,
    title: `${s.title} (${s.name}, version ${s.version})`,
    tools: data.tools.filter((t) => t.server === s.name),
  }));
  if (strays.length > 0) groups.push({ key: "other", title: "Other", tools: strays });
  return (
    <section className="policy__section" aria-labelledby="policy-catalog">
      <h3 id="policy-catalog">Tool catalog as the host discovered it</h3>
      <p className="policy__lead">
        The host asks each server for its tools with <code>tools/list</code>. The annotation class is what the server says about itself. The policy class comes from the
        policy file only and is the one that decides. A mismatch is flagged and changes nothing.
      </p>
      {groups.map((g) => (
        <div key={g.key} className="policy__server">
          <h4>{g.title}</h4>
          <div className="policy__scroll" tabIndex={0} role="region" aria-label={`Tools of ${g.title}`}>
            <table className="ptable">
              <thead>
                <tr>
                  <th scope="col">Tool</th>
                  <th scope="col">Annotation class</th>
                  <th scope="col">Policy class</th>
                  <th scope="col">Mismatch</th>
                  <th scope="col">Limits</th>
                  <th scope="col">Argument rules</th>
                </tr>
              </thead>
              <tbody>
                {g.tools.map((t) => (
                  <ToolRow key={t.id} tool={t} policy={data.policy} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ))}
      <p className="policy__note">
        Every string argument of every write tool is also checked against the secret pattern and the free-text rule below, so a denied write is denied and never edited.
      </p>
    </section>
  );
}

export function LimitsView({ policy }: { policy: PublicPolicy }) {
  const l = policy.limits;
  const rows: Array<[string, string]> = [
    ["Model steps per run", String(l.maxModelSteps)],
    ["Tool calls per run", String(l.maxToolCalls)],
    ["Reads per run", String(l.maxReads)],
    ["Writes per run", String(l.maxWrites)],
    ["Approval lifetime", `${l.approvalTtlSeconds} seconds, for a pending or approved but unsent write`],
    ["Timeout of one tool call", `${l.callTimeoutMs} ms`],
    ["Attempts per failed call", `${l.maxAttempts} in total (the first try and ${Math.max(0, l.maxAttempts - 1)} retries with the same key)`],
  ];
  return (
    <section className="policy__section" aria-labelledby="policy-limits">
      <h3 id="policy-limits">{`Policy limits (version ${policy.version})`}</h3>
      <dl className="policy__dl">
        {rows.map(([k, v]) => (
          <div key={k} className="policy__dlrow">
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
        <div className="policy__dlrow">
          <dt>Time budget of one request</dt>
          <dd>{Object.entries(l.advanceBudgetMs).map(([driver, ms]) => `${driver} ${ms} ms`).join(", ")}</dd>
        </div>
        <div className="policy__dlrow">
          <dt>Allowed channels</dt>
          <dd>{policy.channels.join(", ")}</dd>
        </div>
        <div className="policy__dlrow">
          <dt>Escalation</dt>
          <dd>{`${policy.escalation.channel} is not warned about for ${policy.escalation.severities.join(" and ")} issues, even when it is not their owner team.`}</dd>
        </div>
        <div className="policy__dlrow">
          <dt>Free text</dt>
          <dd>
            {`At most ${policy.freeText.maxLength} characters. Denied: any link or e-mail address outside the invented company domain. Pattern:`}
            <pre className="policy__pre">{policy.freeText.denyPattern}</pre>
          </dd>
        </div>
        <div className="policy__dlrow">
          <dt>Secret-shaped text</dt>
          <dd>
            {`Denied in every string of a write (flags: ${policy.secretDeny.flags || "none"}). Pattern:`}
            <pre className="policy__pre">{policy.secretDeny.source}</pre>
          </dd>
        </div>
      </dl>
    </section>
  );
}

// ---------------------------------------------------------------- probe

const DECISION_TEXT: Record<ProbeResponse["decision"], string> = {
  allow: "ALLOW",
  approval: "NEEDS APPROVAL",
  deny: "DENY",
};

export function ProbeResultView({ result }: { result: ProbeResponse }) {
  return (
    <div className={`probe-result probe-result--${result.decision}`}>
      <p className="probe-result__head">
        <span className="probe-result__decision">{DECISION_TEXT[result.decision]}</span>
        {result.rule ? (
          <span>
            {" rule: "}
            <code>{result.rule}</code>
          </span>
        ) : null}
      </p>
      {result.reasons.length > 0 ? (
        <>
          <h5>Reasons</h5>
          <ul className="policy__list">
            {result.reasons.map((r, i) => (
              <li key={i}>{String(r)}</li>
            ))}
          </ul>
        </>
      ) : null}
      {result.warnings.length > 0 ? (
        <>
          <h5>Warnings (the write can still be approved)</h5>
          <ul className="policy__list">
            {result.warnings.map((w, i) => (
              <li key={i}>
                <code>{w.rule}</code>
                {`: ${w.message}`}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {result.hash ? (
        <>
          <h5>Hash it would be approved under</h5>
          <p className="mono break">{result.hash}</p>
          <p className="muted">Not executed. A write never runs from the probe. A change to any argument gives a different hash and would void the approval.</p>
        </>
      ) : null}
      {result.result !== undefined ? (
        <>
          <h5>Result (synthetic data, untrusted text)</h5>
          {result.truncated ? <p className="muted">The result was cut to the row and size limits of the probe.</p> : null}
          <pre className="policy__pre policy__result">{prettyJson(result.result)}</pre>
        </>
      ) : null}
    </div>
  );
}

export interface ProbePanelProps {
  tools: readonly CatalogTool[];
  presets: readonly ProbePreset[];
  /** initial state, for server rendering of the answer states in tests */
  initialTool?: string;
  initialArgs?: string;
  initialOutcome?: ProbeOutcome | null;
  fetchImpl?: FetchLike;
}

export function ProbePanel({ tools, presets, initialTool, initialArgs, initialOutcome = null, fetchImpl }: ProbePanelProps) {
  const first = presets[0];
  const [tool, setTool] = useState(initialTool ?? first?.tool ?? tools[0]?.id ?? "");
  const [argsText, setArgsText] = useState(initialArgs ?? (first ? prettyJson(first.args) : "{}"));
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ProbeOutcome | null>(initialOutcome);
  const [presetId, setPresetId] = useState<string | null>(initialTool === undefined && first ? first.id : null);

  const preset = presets.find((p) => p.id === presetId);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setOutcome(null);
    const out = await submitProbe(tool, argsText, fetchImpl);
    setOutcome(out);
    setBusy(false);
  }

  function choose(p: ProbePreset) {
    setPresetId(p.id);
    setTool(p.tool);
    setArgsText(prettyJson(p.args));
    setOutcome(null);
  }

  return (
    <section className="policy__section" aria-labelledby="policy-probe">
      <h3 id="policy-probe">Probe</h3>
      <p className="policy__lead">Pick a tool and type its arguments. The real validator and the real policy answer: allow, needs approval, or deny with the rule.</p>
      <p className="policy__note">{PROBE_LIMITS_TEXT}</p>
      <form className="probe-form" onSubmit={onSubmit} aria-busy={busy}>
        <fieldset className="probe-form__presets">
          <legend className="label">Presets</legend>
          <div className="probe-form__buttons">
            {presets.map((p) => (
              <button key={p.id} type="button" className="btn" aria-pressed={presetId === p.id} onClick={() => choose(p)}>
                {p.label}
              </button>
            ))}
          </div>
          {preset ? <p className="muted probe-form__expect">{`Expected: ${preset.expect}.`}</p> : null}
        </fieldset>
        <div className="probe-form__field">
          <label htmlFor="probe-tool" className="label">
            Tool
          </label>
          <select
            id="probe-tool"
            value={tool}
            onChange={(e) => {
              setTool(e.target.value);
              setPresetId(null);
            }}
          >
            {tools.map((t) => (
              <option key={t.id} value={t.id}>
                {`${t.id} (${t.policyClass})`}
              </option>
            ))}
          </select>
        </div>
        <div className="probe-form__field">
          <label htmlFor="probe-args" className="label">
            Arguments (one JSON object)
          </label>
          <textarea
            id="probe-args"
            className="mono"
            rows={10}
            spellCheck={false}
            autoComplete="off"
            value={argsText}
            onChange={(e) => {
              setArgsText(e.target.value);
              setPresetId(null);
            }}
          />
        </div>
        <button type="submit" className="btn btn--primary probe-form__submit" disabled={busy || tool === ""}>
          {busy ? "Checking..." : "Check against the policy"}
        </button>
      </form>
      <div className="probe-answer" role="status" aria-live="polite">
        {busy ? <p className="muted">Checking...</p> : null}
        {outcome && outcome.ok ? <ProbeResultView result={outcome.body} /> : null}
        {outcome && !outcome.ok ? (
          <p className="probe-error" role="alert">
            {outcome.message}
            {outcome.retryAfterSeconds !== undefined ? ` Try again in ${outcome.retryAfterSeconds} seconds.` : ""}
          </p>
        ) : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- loading and error states

export function CatalogSkeleton() {
  return (
    <div className="policy__skeleton" aria-busy="true" aria-live="polite">
      <p className="muted">Loading the tool catalog...</p>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="skeleton-row" aria-hidden="true" />
      ))}
    </div>
  );
}

export function CatalogError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="policy__error" role="alert">
      <p>{message}</p>
      <button type="button" className="btn" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; data: CatalogResponse };

/** Loads the catalog once the tab is first shown (all panels are mounted but hidden), so the first screen pays nothing for it. */
export function PolicyTab({ injectionAddress }: { injectionAddress: string }) {
  const root = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ status: "loading" });

  useEffect(() => {
    const panel = root.current?.closest('[role="tabpanel"]') ?? null;
    if (!panel) {
      setVisible(true);
      return;
    }
    const check = () => {
      if (!(panel as HTMLElement).hidden) setVisible(true);
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    setLoad({ status: "loading" });
    loadCatalog().then((out) => {
      if (cancelled) return;
      setLoad(out.ok ? { status: "ready", data: out.data } : { status: "error", message: out.message });
    });
    return () => {
      cancelled = true;
    };
  }, [visible, attempt]);

  return (
    <div className="policy" ref={root}>
      <h2>Policy</h2>
      <p className="policy__lead">
        The policy file decides what may run and what needs a person. Everything on this tab is read from the running host, not from a copy. The Probe below answers for your own arguments. All data is synthetic.
      </p>
      {load.status === "loading" ? <CatalogSkeleton /> : null}
      {load.status === "error" ? <CatalogError message={load.message} onRetry={() => setAttempt((n) => n + 1)} /> : null}
      {load.status === "ready" ? (
        <>
          <ProbePanel tools={load.data.tools} presets={buildPresets(injectionAddress)} />
          <CatalogView data={load.data} />
          <LimitsView policy={load.data.policy} />
        </>
      ) : null}
    </div>
  );
}
