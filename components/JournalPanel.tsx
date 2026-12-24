"use client";

import { useState } from "react";
import type { JournalRowView } from "../src/domain/view.ts";
import { Shape } from "./Shape.tsx";
import { StampChip } from "./Stamp.tsx";
import { approvalHashOf, entryFromRow } from "./journal-json.ts";
import { prettyJson } from "./format.ts";
import "./desk.css";

export interface JournalPanelProps {
  rows: JournalRowView[];
  /** position in `rows` of the first entry the verifier rejected: the chain line breaks there */
  firstBadIndex?: number;
  onDownload?: () => void;
  /** rows whose JSON is open on first render (row index `i`) */
  initiallyOpen?: number[];
}

export function JournalPanel({ rows, firstBadIndex, onDownload, initiallyOpen = [] }: JournalPanelProps) {
  const [open, setOpen] = useState<number[]>(initiallyOpen);
  const toggle = (i: number) => setOpen((cur) => (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i]));

  if (rows.length === 0) return <p className="muted">The journal is empty until a run starts.</p>;
  return (
    <div className="journal-wrap">
      {onDownload ? (
        <p className="journal__tools">
          <button type="button" className="btn" onClick={onDownload}>
            Download journal
          </button>
        </p>
      ) : null}
      <div className="journal__scroll" role="region" aria-label="Journal entries" tabIndex={0}>
        <ol className="journal">
          {rows.map((row, pos) => {
            const broken = firstBadIndex !== undefined && pos === firstBadIndex;
            const after = firstBadIndex !== undefined && pos > firstBadIndex;
            const isOpen = open.includes(row.i);
            const regionId = `journal-json-${row.i}`;
            const approvalHash = row.carriesApprovalHash ? approvalHashOf(row) : undefined;
            return (
              <li
                key={row.i}
                id={`journal-row-${row.i}`}
                className="journal__row"
                data-broken={broken ? "true" : undefined}
                data-after-break={after ? "true" : undefined}
              >
                <div className="journal__line">
                  <span className="journal__seq mono">{row.i}</span>
                  <span className="journal__type mono">{row.type}</span>
                  {row.stepId ? <span className="journal__step mono muted">{row.stepId}</span> : null}
                  {row.carriesApprovalHash ? <StampChip hash={approvalHash} /> : null}
                  <button
                    type="button"
                    className="journal__hash mono"
                    aria-expanded={isOpen}
                    aria-controls={regionId}
                    aria-label={`Entry ${row.i} JSON, hash ${row.shortHash}`}
                    onClick={() => toggle(row.i)}
                  >
                    {row.shortHash}
                  </button>
                </div>
                {isOpen ? (
                  <div id={regionId} className="journal__json" role="region" aria-label={`Entry ${row.i} JSON`} tabIndex={0}>
                    <pre>{prettyJson(entryFromRow(row))}</pre>
                  </div>
                ) : null}
                {broken ? (
                  <p className="journal__broken" role="status">
                    <Shape kind="cross" /> <strong>Chain broken at entry {pos}.</strong> The entries below no longer link to it.
                  </p>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}
