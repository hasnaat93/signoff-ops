import type { ReactNode } from "react";
import "./desk.css";

/** Wide content scrolls inside its own labelled, keyboard-focusable box, never the page. */
export function ScrollBox({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="scrollbox">
      <p className="scrollbox__hint label">{label}: scrolls sideways</p>
      <div className="scrollbox__body" role="region" aria-label={label} tabIndex={0}>
        {children}
      </div>
    </div>
  );
}
