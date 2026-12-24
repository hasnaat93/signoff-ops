import type { PlanStep } from "../src/domain/types.ts";
import { Shape } from "./Shape.tsx";
import type { ShapeKind } from "./Shape.tsx";
import "./desk.css";

const STATUS: Record<PlanStep["status"], { label: string; shape: ShapeKind }> = {
  planned: { label: "planned", shape: "circle" },
  running: { label: "running", shape: "half" },
  done: { label: "done", shape: "check" },
  failed: { label: "failed", shape: "cross" },
  skipped: { label: "skipped", shape: "dash" },
  blocked: { label: "blocked", shape: "square" },
};

export function PlanList({ plan, loading = false }: { plan: PlanStep[]; loading?: boolean }) {
  if (loading) {
    return (
      <div className="skeleton" aria-hidden="true">
        <span className="skeleton__line" />
        <span className="skeleton__line" />
        <span className="skeleton__line skeleton__line--short" />
      </div>
    );
  }
  if (plan.length === 0) return <p className="muted">The agent has not written a plan yet.</p>;
  return (
    <ol className="plan">
      {plan.map((step) => {
        const st = STATUS[step.status];
        return (
          <li key={step.id} className="plan__item" data-status={step.status} data-kind={step.kind}>
            <div className="plan__head">
              <span className={`chip chip--${step.kind}`}>{step.kind === "write" ? "WRITE" : "READ"}</span>
              <span className="plan__status">
                <Shape kind={st.shape} /> {st.label}
              </span>
            </div>
            <p className="plan__desc">{step.description}</p>
            {step.tool ? <p className="plan__tool mono">{step.tool}</p> : null}
          </li>
        );
      })}
    </ol>
  );
}
