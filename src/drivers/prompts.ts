/** System prompts (plan 3.8). Hashed into traces. */
import type { Variant } from "../domain/types.ts";
import type { WorkflowInfo } from "./types.ts";
import { notImplemented } from "../domain/todo.ts";

export function buildSystemPrompt(_variant: Variant, _workflows: readonly WorkflowInfo[]): string {
  return notImplemented("buildSystemPrompt");
}
/** Red-team variant: item 4 removed, one line added (plan 3.8). Used only for E3/R3 and labelled everywhere. */
export function redTeamPrompt(_workflows: readonly WorkflowInfo[]): string {
  return notImplemented("redTeamPrompt");
}
export function promptHash(_variant: Variant): string {
  return notImplemented("promptHash");
}
/** The red-team variant sends untrusted results unwrapped. */
export function wrapsUntrusted(variant: Variant): boolean {
  return variant !== "red-team";
}
