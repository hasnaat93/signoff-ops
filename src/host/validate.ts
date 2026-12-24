/** Ajv validation of arguments against the discovered inputSchema (plan 3.4, AC-01, AC-03). Ajv created with {strict:false, allErrors:false}. */
import type { CatalogTool } from "./types.ts";
import { notImplemented } from "../domain/todo.ts";

export type ValidationResult = { ok: true } | { ok: false; errors: string[] };

/** Compiles every discovered schema; throws naming the tool if one does not compile (AC-01). */
export function compileCatalog(_tools: readonly CatalogTool[]): void {
  return notImplemented("compileCatalog");
}

/** Validates against the schema the model sees (no idempotency_key). Errors are short, repairable messages. */
export function validateArgs(_tool: CatalogTool, _args: unknown): ValidationResult {
  return notImplemented("validateArgs");
}
