/** Ajv validation of arguments against the discovered inputSchema (AC-01, AC-03). Ajv created with {strict:false, allErrors:false}. */
import Ajv from "ajv";
import type { ErrorObject, ValidateFunction } from "ajv";
import { IDEMPOTENCY_ARG } from "../domain/keys.ts";
import { NON_BLANK_PATTERN } from "../domain/text.ts";
import type { CatalogTool } from "./types.ts";

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

export const MAX_VALIDATION_ERRORS = 3;
const MAX_ERROR_LENGTH = 160;

/**
 * Each schema gets its own Ajv, and the compiled function is held in a WeakMap keyed by the schema object.
 * A shared Ajv would keep every schema it ever compiled (measured: about 11 KB per schema, never released, and hosts
 * are created per request); a throwaway instance is released with the schema. Cost: about 4 ms per compile, paid once
 * per schema object, so a catalog the API layer caches compiles once per instance.
 * `logger: false` silences "unknown format ignored" notes for zod formats such as `email`; the policy, not the
 * schema, is what denies e-mail addresses in write arguments.
 */
const compiled = new WeakMap<object, ValidateFunction>();

function compileSchema(schema: Record<string, unknown>): ValidateFunction {
  const hit = compiled.get(schema);
  if (hit) return hit;
  const fn = new Ajv({ strict: false, allErrors: false, logger: false }).compile(schema);
  compiled.set(schema, fn);
  return fn;
}

/** The model-facing schema equals the discovered one for tools without a host key: compile that once. */
function validatorFor(tool: CatalogTool): ValidateFunction {
  const same = JSON.stringify(tool.modelInputSchema) === JSON.stringify(tool.inputSchema);
  return compileSchema(same ? tool.inputSchema : tool.modelInputSchema);
}

/** Compiles every discovered schema; throws naming the tool if one does not compile (AC-01). */
export function compileCatalog(tools: readonly CatalogTool[]): void {
  for (const tool of tools) {
    try {
      compileSchema(tool.inputSchema);
      validatorFor(tool);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(`input schema of ${tool.id} does not compile: ${why.slice(0, 300)}`);
    }
  }
}

function where(e: ErrorObject): string {
  const parts = e.instancePath.split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  if (parts.length === 0) return "arguments";
  return parts.map((p, i) => (/^\d+$/.test(p) ? `[${p}]` : i === 0 ? p : `.${p}`)).join("");
}

/** A short message that says what to change. It never repeats the offending value. */
function describeError(e: ErrorObject): string {
  const at = where(e);
  const p = e.params as Record<string, unknown>;
  let msg: string;
  switch (e.keyword) {
    case "required":
      msg = `${at}: missing required argument "${String(p.missingProperty)}"`;
      break;
    case "additionalProperties":
      msg = `${at}: unexpected argument "${String(p.additionalProperty)}"`;
      break;
    case "enum":
      msg = `${at}: must be one of ${Array.isArray(p.allowedValues) ? p.allowedValues.join(", ") : "the listed values"}`;
      break;
    case "type":
      msg = `${at}: must be ${String(p.type)}`;
      break;
    case "pattern":
      msg = p.pattern === NON_BLANK_PATTERN ? `${at}: must not be blank` : `${at}: ${e.message ?? "is invalid"}`;
      break;
    default:
      msg = `${at}: ${e.message ?? "is invalid"}`;
  }
  return msg.length > MAX_ERROR_LENGTH ? `${msg.slice(0, MAX_ERROR_LENGTH - 3)}...` : msg;
}

/** Validates against the schema the model sees (no idempotency_key). Errors are short, repairable messages. */
export function validateArgs(tool: CatalogTool, args: unknown): ValidationResult {
  const props = tool.inputSchema.properties;
  const hostOwnsKey = props !== null && typeof props === "object" && Object.hasOwn(props, IDEMPOTENCY_ARG);
  if (hostOwnsKey && args !== null && typeof args === "object" && Object.hasOwn(args, IDEMPOTENCY_ARG)) {
    return { ok: false, errors: [`the idempotency key is set by the host, remove ${IDEMPOTENCY_ARG} from the arguments`] };
  }
  const validate = validatorFor(tool);
  if (validate(args)) return { ok: true };
  const errors = (validate.errors ?? []).slice(0, MAX_VALIDATION_ERRORS).map(describeError);
  return { ok: false, errors: errors.length > 0 ? errors : ["arguments: invalid"] };
}
