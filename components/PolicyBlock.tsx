import type { PolicyWarning } from "../src/domain/types.ts";
import { Shape } from "./Shape.tsx";
import "./desk.css";

export interface PolicyLike {
  decision: "allow" | "approval" | "deny";
  rule?: string;
  reasons: string[];
  warnings: PolicyWarning[];
}

const DECISION: Record<PolicyLike["decision"], string> = {
  allow: "Allowed without approval",
  approval: "Approval required",
  deny: "Denied by policy",
};

export function PolicyBlock({ policy }: { policy: PolicyLike }) {
  return (
    <div className={`policy policy--${policy.decision}`}>
      <p className="policy__decision">
        <Shape kind={policy.decision === "deny" ? "cross" : policy.decision === "allow" ? "check" : "circle"} />{" "}
        <strong>{DECISION[policy.decision]}</strong>
        {policy.rule ? (
          <>
            {" "}
            · rule <code className="break">{policy.rule}</code>
          </>
        ) : null}
      </p>
      {policy.reasons.length > 0 ? (
        <ul className="policy__reasons">
          {policy.reasons.map((r, i) => (
            <li key={i} className="break">
              {r}
            </li>
          ))}
        </ul>
      ) : null}
      {policy.warnings.map((w, i) => (
        <p key={i} className="policy__warning">
          <Shape kind="triangle" /> <strong>Warning</strong> · <code className="break">{w.rule}</code>
          <br />
          <span className="break">{w.message}</span>
        </p>
      ))}
    </div>
  );
}
