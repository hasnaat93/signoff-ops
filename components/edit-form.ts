/**
 * Turns a tool's input JSON Schema into edit-form fields and back (plan 5.1 step 2).
 * Handles string, number, integer, enum, boolean and arrays of strings. Anything else is shown as a JSON box and
 * passed through unchanged, so "Edit" always returns the full argument object.
 */
import { isJsonObject } from "./format.ts";

export type FieldKind = "string" | "text" | "number" | "integer" | "enum" | "lines" | "boolean" | "json";

export interface FormField {
  name: string;
  label: string;
  kind: FieldKind;
  required: boolean;
  options?: string[];
  hint?: string;
  schema: Record<string, unknown>;
  /** initial value as the text the control shows */
  initial: string;
}

/** Name of the single JSON field used when the tool has no usable schema. */
export const WHOLE_ARGS_FIELD = "$args";

function schemaType(s: Record<string, unknown>): string | undefined {
  const t = s.type;
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.find((x): x is string => typeof x === "string" && x !== "null");
  return undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function toText(kind: FieldKind, value: unknown): string {
  if (value === undefined || value === null) return "";
  switch (kind) {
    case "lines":
      return Array.isArray(value) ? value.map((v) => String(v)).join("\n") : "";
    case "json":
      return JSON.stringify(value, null, 2);
    default:
      return typeof value === "string" ? value : String(value);
  }
}

function kindOf(s: Record<string, unknown>): FieldKind {
  if (Array.isArray(s.enum) && s.enum.every((e) => typeof e === "string")) return "enum";
  const t = schemaType(s);
  if (t === "string") return (num(s.maxLength) ?? 0) > 120 ? "text" : "string";
  if (t === "integer") return "integer";
  if (t === "number") return "number";
  if (t === "boolean") return "boolean";
  if (t === "array" && isJsonObject(s.items) && schemaType(s.items) === "string") return "lines";
  return "json";
}

export function fieldsFromSchema(schema: unknown, args: unknown): FormField[] {
  const base = isJsonObject(args) ? args : {};
  const props = isJsonObject(schema) && isJsonObject(schema.properties) ? schema.properties : undefined;
  if (!props || Object.keys(props).length === 0) {
    return [
      {
        name: WHOLE_ARGS_FIELD,
        label: "Arguments (JSON)",
        kind: "json",
        required: true,
        schema: {},
        initial: JSON.stringify(base, null, 2),
        hint: "No input schema is available for this tool, so the arguments are edited as JSON.",
      },
    ];
  }
  const required = isJsonObject(schema) && Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : [];
  return Object.entries(props).map(([name, raw]) => {
    const s = isJsonObject(raw) ? raw : {};
    const kind = kindOf(s);
    const hints: string[] = [];
    if (kind === "lines") hints.push("One item per line.");
    const maxLength = num(s.maxLength);
    if (maxLength !== undefined && (kind === "string" || kind === "text")) hints.push(`Up to ${maxLength} characters.`);
    return {
      name,
      label: name,
      kind,
      required: required.includes(name),
      options: kind === "enum" ? (s.enum as string[]) : undefined,
      hint: hints.length ? hints.join(" ") : undefined,
      schema: s,
      initial: toText(kind, base[name]),
    };
  });
}

function patternError(pattern: unknown, text: string): string | null {
  if (typeof pattern !== "string") return null;
  try {
    return new RegExp(pattern).test(text) ? null : "Does not match the required format.";
  } catch {
    return null;
  }
}

function stringError(s: Record<string, unknown>, text: string, what: string): string | null {
  const min = num(s.minLength);
  const max = num(s.maxLength);
  if (min !== undefined && text.length < min) return min <= 1 ? `${what} cannot be empty.` : `${what} needs at least ${min} characters.`;
  if (max !== undefined && text.length > max) return `${what} is ${text.length} characters; the limit is ${max}.`;
  return patternError(s.pattern, text);
}

/** Client-side check of one field. Returns an error message, or null when the text is acceptable. */
export function checkField(field: FormField, raw: string): string | null {
  const s = field.schema;
  const empty = raw.trim() === "";
  if (field.kind === "boolean") return null;
  if (empty) {
    if (field.kind === "lines") {
      const min = num(s.minItems);
      return field.required && min !== undefined && min > 0 ? `Needs at least ${min} item${min === 1 ? "" : "s"}.` : null;
    }
    if (field.required) return "Required.";
    return null;
  }
  switch (field.kind) {
    case "string":
    case "text":
      return stringError(s, raw, "Text");
    case "enum":
      return field.options?.includes(raw) ? null : "Choose one of the listed values.";
    case "number":
    case "integer": {
      const n = Number(raw);
      if (!Number.isFinite(n)) return "Enter a number.";
      if (field.kind === "integer" && !Number.isInteger(n)) return "Enter a whole number.";
      const min = num(s.minimum);
      const max = num(s.maximum);
      if (min !== undefined && n < min) return `Must be at least ${min}.`;
      if (max !== undefined && n > max) return `Must be at most ${max}.`;
      return null;
    }
    case "lines": {
      const items = splitLines(raw);
      const min = num(s.minItems);
      const max = num(s.maxItems);
      if (min !== undefined && items.length < min) return `Needs at least ${min} item${min === 1 ? "" : "s"}.`;
      if (max !== undefined && items.length > max) return `At most ${max} items.`;
      const itemSchema = isJsonObject(s.items) ? s.items : {};
      for (let i = 0; i < items.length; i++) {
        const e = stringError(itemSchema, items[i], `Item ${i + 1}`);
        if (e) return e;
      }
      return null;
    }
    case "json":
      try {
        JSON.parse(raw);
        return null;
      } catch {
        return "Not valid JSON.";
      }
  }
}

export function splitLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/**
 * Builds the full argument object from the form values. Keys the schema does not list are kept from `baseArgs`.
 * An empty optional field is left out (never NaN, never an empty string).
 */
export function buildArgs(
  fields: FormField[],
  values: Record<string, string>,
  baseArgs: unknown,
): { args: Record<string, unknown>; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const base = isJsonObject(baseArgs) ? baseArgs : {};

  if (fields.length === 1 && fields[0].name === WHOLE_ARGS_FIELD) {
    const raw = values[WHOLE_ARGS_FIELD] ?? fields[0].initial;
    const err = checkField(fields[0], raw);
    if (err) return { args: { ...base }, errors: { [WHOLE_ARGS_FIELD]: err } };
    const parsed: unknown = JSON.parse(raw);
    if (!isJsonObject(parsed)) return { args: { ...base }, errors: { [WHOLE_ARGS_FIELD]: "Arguments must be a JSON object." } };
    return { args: parsed, errors };
  }

  const args: Record<string, unknown> = { ...base };
  for (const f of fields) {
    const raw = values[f.name] ?? f.initial;
    const err = checkField(f, raw);
    if (err) {
      errors[f.name] = err;
      continue;
    }
    const empty = raw.trim() === "";
    switch (f.kind) {
      case "string":
      case "text":
      case "enum":
        if (empty) delete args[f.name];
        else args[f.name] = raw;
        break;
      case "number":
      case "integer":
        if (empty) delete args[f.name];
        else args[f.name] = Number(raw);
        break;
      case "boolean":
        args[f.name] = raw === "true";
        break;
      case "lines":
        if (empty && !f.required) delete args[f.name];
        else args[f.name] = splitLines(raw);
        break;
      case "json":
        if (empty) delete args[f.name];
        else args[f.name] = JSON.parse(raw);
        break;
    }
  }
  return { args, errors };
}
