"use client";

import { useEffect, useRef } from "react";
import type { RunView } from "../src/domain/view.ts";
import { Shape } from "./Shape.tsx";
import "./desk.css";

const TITLES = { done: "Done", stopped: "Stopped", insufficient_evidence: "Stopped: insufficient evidence" } as const;

/** The run's end: summary, evidence ids linking to the journal rows that read them, and the checks that passed. */
export function FinalPanel({ final, focusOnShow = false }: { final: NonNullable<RunView["final"]>; focusOnShow?: boolean }) {
  const statusRef = useRef<HTMLParagraphElement>(null);
  // The last approval removes the buttons the visitor was on; focus goes to the outcome instead of to the page.
  useEffect(() => {
    if (focusOnShow) statusRef.current?.focus();
  }, [focusOnShow]);
  return (
    <div className="final">
      <p className="final__status" ref={statusRef} tabIndex={-1}>
        <Shape kind={final.status === "done" ? "check" : "square"} /> <strong>{TITLES[final.status]}</strong>
      </p>
      <p className="final__summary">{final.summary}</p>
      {final.evidence.length > 0 ? (
        <>
          <h3 className="label">Evidence read in this run</h3>
          <ul className="final__evidence">
            {final.evidence.map((e) => (
              <li key={e.id}>
                {e.journalIndex !== undefined ? (
                  <a className="mono" href={`#journal-row-${e.journalIndex}`}>
                    {e.id}
                  </a>
                ) : (
                  <span className="mono">{e.id}</span>
                )}
                {e.journalIndex !== undefined ? <span className="muted"> · journal entry {e.journalIndex}</span> : null}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {final.actions.length > 0 ? (
        <>
          <h3 className="label">Writes the agent claims</h3>
          <ul className="final__actions">
            {final.actions.map((a, i) => (
              <li key={i}>
                <code>{a.tool}</code> → <span className="mono">{a.resultId}</span>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="muted">No writes were made.</p>
      )}
      {final.checksPassed.length > 0 ? (
        <>
          <h3 className="label">Checks that passed</h3>
          <ul className="final__checks">
            {final.checksPassed.map((c, i) => (
              <li key={i}>
                <Shape kind="check" /> {c}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
