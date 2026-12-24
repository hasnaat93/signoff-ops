"use client";

import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import "./tabs.css";

export interface TabDef {
  id: string;
  label: string;
  panel: ReactNode;
}

/** The tab named by a URL hash, or null. Other hashes (#main, #journal-row-4) never switch tabs. */
export function tabFromHash(hash: string, ids: readonly string[]): string | null {
  const id = hash.replace(/^#/, "");
  return ids.includes(id) ? id : null;
}

/** Index of the tab a key moves to, or null when the key does nothing. */
export function nextTabIndex(key: string, current: number, count: number): number | null {
  switch (key) {
    case "ArrowRight":
      return (current + 1) % count;
    case "ArrowLeft":
      return (current - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/** role=tablist with URL-hash state. All panels stay mounted (hidden) so the Desk keeps its state across tabs. */
export function Tabs({ tabs, label = "Sections" }: { tabs: TabDef[]; label?: string }) {
  const ids = tabs.map((t) => t.id);
  const [active, setActive] = useState(ids[0]);
  const buttons = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    const sync = () => {
      const id = tabFromHash(window.location.hash, ids);
      if (id) setActive(id);
    };
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids.join("|")]);

  function select(id: string) {
    setActive(id);
    if (window.location.hash !== `#${id}`) window.location.hash = id;
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = nextTabIndex(e.key, index, tabs.length);
    if (next === null) return;
    e.preventDefault();
    const id = tabs[next].id;
    select(id);
    buttons.current[id]?.focus();
  }

  return (
    <div className="tabs">
      <div className="tabs__list" role="tablist" aria-label={label}>
        {tabs.map((t, i) => (
          <button
            key={t.id}
            ref={(el) => {
              buttons.current[t.id] = el;
            }}
            id={`tab-${t.id}`}
            type="button"
            role="tab"
            className="tabs__tab"
            aria-selected={active === t.id}
            aria-controls={`panel-${t.id}`}
            tabIndex={active === t.id ? 0 : -1}
            onClick={() => select(t.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tabs.map((t) => (
        <div key={t.id} id={`panel-${t.id}`} role="tabpanel" aria-labelledby={`tab-${t.id}`} hidden={active !== t.id} className="tabs__panel">
          {t.panel}
        </div>
      ))}
    </div>
  );
}
