"use client";

import { useState } from "react";
import type { VerifyResult } from "./types.ts";
import "./desk.css";

export interface VerifyBoxProps {
  /** the journal as JSON text; the visitor may edit it */
  journalText: string;
  result?: VerifyResult | null;
  onVerify(text: string): void;
  busy?: boolean;
}

export function VerifyBox({ journalText, result, onVerify, busy = false }: VerifyBoxProps) {
  const [edited, setEdited] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const text = edited ?? journalText;
  const stale = checked !== null && checked !== text;

  function verify() {
    try {
      JSON.parse(text);
    } catch (e) {
      setParseError(`Not valid JSON: ${e instanceof Error ? e.message : "parse error"}`);
      return;
    }
    setParseError(null);
    setChecked(text);
    onVerify(text);
  }

  return (
    <div className="verify">
      <label htmlFor="verify-text" className="field__label">
        Journal JSON (you may edit it)
      </label>
      <textarea id="verify-text" className="mono verify__text" rows={8} spellCheck={false} value={text} onChange={(e) => setEdited(e.target.value)} />
      <div className="verify__buttons">
        <button type="button" className="btn" disabled={busy || text.trim() === ""} onClick={verify}>
          Verify journal
        </button>
        {edited !== null ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              setEdited(null);
              setParseError(null);
            }}
          >
            Reload from the run
          </button>
        ) : null}
      </div>
      <div className="verify__result" role="status" aria-live="polite">
        {parseError ? (
          <p className="verify__bad">{parseError}</p>
        ) : result ? (
          <p className={result.ok ? "verify__ok" : "verify__bad"}>
            <strong>{result.ok ? "Chain intact." : `Chain broken at index ${result.firstBadIndex ?? "unknown"}.`}</strong>
            {!result.ok && result.reason ? <> {result.reason}</> : null}
            {stale ? <span className="muted"> (The text was edited after this check.)</span> : null}
          </p>
        ) : null}
      </div>
      <p className="muted verify__limit">
        This chain detects partial edits only. See <a href="#about">About</a>.
      </p>
    </div>
  );
}
