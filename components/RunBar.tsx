import { SourcePicker } from "./SourcePicker.tsx";
import { sourceOption } from "./sources.ts";
import type { SourceOptionId } from "./types.ts";
import "./desk.css";

export interface RunBarProps {
  source: SourceOptionId;
  request: string;
  onSourceChange(id: SourceOptionId): void;
  onRequestChange(text: string): void;
  onRun(): void;
  /** shown when the run can be resumed (time budget used) */
  onContinue?: () => void;
  hasRun: boolean;
  busy?: boolean;
}

export function RunBar({ source, request, onSourceChange, onRequestChange, onRun, onContinue, hasRun, busy = false }: RunBarProps) {
  const option = sourceOption(source);
  return (
    <div className="runbar">
      <SourcePicker value={source} onChange={onSourceChange} disabled={busy} />
      <div className="field runbar__request">
        <label htmlFor="desk-request" className="field__label">
          Request{option.requestEditable ? "" : " (fixed for this recording)"}
        </label>
        <textarea
          id="desk-request"
          rows={2}
          maxLength={500}
          value={request}
          readOnly={!option.requestEditable}
          onChange={(e) => onRequestChange(e.target.value)}
        />
      </div>
      <div className="runbar__buttons">
        <button type="button" className="btn btn--primary" disabled={busy} onClick={onRun}>
          {hasRun ? "Run again" : "Run"}
        </button>
        {onContinue ? (
          <button type="button" className="btn" disabled={busy} onClick={onContinue}>
            Continue
          </button>
        ) : null}
      </div>
    </div>
  );
}
