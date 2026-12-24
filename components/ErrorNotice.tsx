import type { DeskError } from "./types.ts";
import { errorCopy } from "./error-copy.ts";
import { Shape } from "./Shape.tsx";
import "./desk.css";

export interface ErrorNoticeProps {
  error: DeskError;
  onNewRun?: () => void;
  onRetry?: () => void;
  busy?: boolean;
}

export function ErrorNotice({ error, onNewRun, onRetry, busy = false }: ErrorNoticeProps) {
  const copy = errorCopy(error);
  return (
    <div className="banner banner--red desk__error" role="alert" data-error={error.code}>
      <p className="banner__title">
        <Shape kind="cross" /> <strong>{copy.title}</strong>
      </p>
      <p className="banner__text">{copy.body}</p>
      {error.message ? <p className="banner__text mono break">{error.message}</p> : null}
      {copy.action === "new-run" && onNewRun ? (
        <button type="button" className="btn" disabled={busy} onClick={onNewRun}>
          Start a new run
        </button>
      ) : null}
      {copy.action === "retry" && onRetry ? (
        <button type="button" className="btn" disabled={busy} onClick={onRetry}>
          Try again
        </button>
      ) : null}
    </div>
  );
}
