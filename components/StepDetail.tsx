import type { StepView } from "../src/domain/view.ts";
import { ArgsList } from "./ArgsList.tsx";
import { PolicyBlock } from "./PolicyBlock.tsx";
import { Shape } from "./Shape.tsx";
import { short8 } from "./format.ts";
import "./desk.css";

/** One tool call: arguments, policy decision, and the result in a box labelled untrusted data. */
export function StepDetail({ step }: { step: StepView }) {
  const untrusted = step.resultTrust !== "trusted";
  return (
    <div className="step" data-step={step.id}>
      <p className="step__meta">
        <span className={`chip chip--${step.kind === "write" ? "write" : "read"}`}>{step.kind === "write" ? "WRITE" : step.kind === "host" ? "HOST" : "READ"}</span>{" "}
        <code className="break">
          {step.server}.{step.tool}
        </code>{" "}
        · status <strong>{step.status}</strong>{step.kind !== "host" && step.attempts > 0 ? ` · attempts ${step.attempts}` : ""}
      </p>
      <h4 className="label step__h">Call arguments</h4>
      <ArgsList args={step.args} />
      {step.policy ? (
        <>
          <h4 className="label step__h">Policy decision</h4>
          <PolicyBlock policy={step.policy} />
        </>
      ) : null}
      {step.error ? (
        <p className="step__error" role="status">
          <Shape kind="cross" /> <strong>Error</strong> · <code>{step.error.code}</code>
          {step.error.retryable ? " (retryable)" : " (not retryable)"}
          <br />
          <span className="break">{step.error.message}</span>
        </p>
      ) : null}
      {step.resultText !== undefined ? (
        <details className="step__result">
          <summary>
            Tool result{step.resultHash ? <span className="muted"> · hash {short8(step.resultHash)}</span> : null}
          </summary>
          <div className={untrusted ? "untrusted" : "untrusted untrusted--trusted"}>
            <p className="untrusted__label label">{untrusted ? "untrusted data" : "host result"}</p>
            <pre className="untrusted__text" role="region" aria-label={`Result text of step ${step.id}`} tabIndex={0}>
              {step.resultText}
            </pre>
          </div>
        </details>
      ) : null}
    </div>
  );
}
