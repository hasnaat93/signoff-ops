/**
 * Canonical JSON: object keys sorted, no whitespace added, `undefined` object members dropped.
 * Strings are never trimmed or normalised, so whitespace inside a string changes the output.
 * Used for every hash in the project (approval hash, args hash, journal chain, trace hashes).
 */
export function canonical(value: unknown): string {
  return JSON.stringify(sortValue(value, new Set()));
}

function sortValue(value: unknown, seen: Set<object>): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonical: non-finite number");
      return value;
    case "undefined":
      return null; // only reached for array members; object members are dropped below
    case "object": {
      if (seen.has(value)) throw new TypeError("canonical: circular structure");
      seen.add(value);
      let out: unknown;
      if (Array.isArray(value)) {
        out = value.map((v) => sortValue(v, seen));
      } else {
        const rec = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const k of Object.keys(rec).sort()) {
          if (rec[k] === undefined) continue;
          sorted[k] = sortValue(rec[k], seen);
        }
        out = sorted;
      }
      seen.delete(value);
      return out;
    }
    default:
      throw new TypeError(`canonical: unsupported type ${typeof value}`);
  }
}
