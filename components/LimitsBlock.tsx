import type { RunView } from "../src/domain/view.ts";
import "./desk.css";

export const LIMITS: readonly string[] = [
  "The crash is injected by this demo. The journal and the service record live in one document, so this shows the key logic and the reconcile order, not a failure between two real systems.",
  "The service is a simulation that honours idempotency keys.",
  "The business-key fallback for a service that ignores keys (look the task up by title and linked issue before creating it again) is described in the design notes. It is not built.",
  "State is held in your browser and sealed by the server. The seal gives integrity, not secrecy, and does not stop you from sending an older copy back.",
  "The hash chain is not an audit log. It detects partial edits of a downloaded copy only. A real audit log needs an external append-only store.",
];

export function LimitsBlock({ view }: { view: RunView | null }) {
  return (
    <details className="limits">
      <summary>Limits of this demo</summary>
      <ol className="limits__list">
        {LIMITS.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ol>
      {view ? (
        <>
          <h3 className="label">This run&apos;s budget</h3>
          <dl className="limits__budget">
            <div>
              <dt>Model steps</dt>
              <dd className="mono">
                {view.limits.used.modelSteps} of {view.limits.max.modelSteps}
              </dd>
            </div>
            <div>
              <dt>Tool calls</dt>
              <dd className="mono">
                {view.limits.used.toolCalls} of {view.limits.max.toolCalls}
              </dd>
            </div>
            <div>
              <dt>Writes</dt>
              <dd className="mono">
                {view.limits.used.writes} of {view.limits.max.writes}
              </dd>
            </div>
          </dl>
        </>
      ) : null}
    </details>
  );
}
