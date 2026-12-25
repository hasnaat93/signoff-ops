/**
 * Secret redaction (AC-21). Applied to journal data before hashing, to the UI view, to traces and to errors.
 * The same pattern is in policy/policy.json (`secretDeny`) where it DENIES writes instead of redacting.
 */
export const SECRET_PATTERN_SOURCE =
  "([A-Z0-9_]*(TOKEN|KEY|SECRET|PASSWORD)[\"']?(\\s*=\\s*\\S+|\\s*:\\s*((?=\\S*[0-9])\\S{6,}|\\S{16,}))|Bearer\\s+\\S+|sk-ant-\\S+)";
export const SECRET_PATTERN_FLAGS = "i";

export const REDACTED = "[redacted]";

export function redactString(text: string): string {
  return text.replace(new RegExp(SECRET_PATTERN_SOURCE, `g${SECRET_PATTERN_FLAGS}`), REDACTED);
}

/** Returns a deep copy of JSON-like data with every string redacted. Object keys are kept. */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactString(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v);
    return out as T;
  }
  return value;
}
