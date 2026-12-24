/** Workflow templates (plan 3.10): workflows/<name>/SKILL.md plus steps.json, read with fs from process.cwd() (traced into the build, AC-24). */
import type { WorkflowInfo } from "../drivers/types.ts";
import { notImplemented } from "../domain/todo.ts";

export interface WorkflowStep {
  /** label; becomes the tool_use id and the `$ref` target */
  ref: string;
  tool: string;
  args: Record<string, unknown>;
  onMissing?: "stop";
}
export interface Workflow extends WorkflowInfo {
  body: string;
  steps: WorkflowStep[];
}

export function listWorkflows(): WorkflowInfo[] {
  return notImplemented("listWorkflows");
}
export function readWorkflow(_name: string): Workflow | null {
  return notImplemented("readWorkflow");
}
