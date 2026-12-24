import { isJsonObject, prettyJson } from "./format.ts";
import "./desk.css";

function Value({ value }: { value: unknown }) {
  if (typeof value === "string") return <span className="args__text">{value}</span>;
  if (typeof value === "number" || typeof value === "boolean" || value === null) return <span className="mono">{String(value)}</span>;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    if (value.length === 0) return <span className="muted">none</span>;
    return (
      <ol className="args__list">
        {value.map((v, i) => (
          <li key={i} className="args__text">
            {v}
          </li>
        ))}
      </ol>
    );
  }
  return <pre className="args__json">{prettyJson(value)}</pre>;
}

/** Call arguments as a definition list. Every value is plain text. */
export function ArgsList({ args }: { args: unknown }) {
  if (!isJsonObject(args)) {
    return <pre className="args__json">{prettyJson(args)}</pre>;
  }
  const entries = Object.entries(args);
  if (entries.length === 0) return <p className="muted">No arguments.</p>;
  return (
    <dl className="args">
      {entries.map(([k, v]) => (
        <div key={k} className="args__row">
          <dt className="mono">{k}</dt>
          <dd>
            <Value value={v} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
