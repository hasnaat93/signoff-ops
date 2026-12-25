import { hashOf, sha256Hex } from "./hash.ts";

/**
 * Idempotency key. Wire name `idempotency_key` in callTool arguments, field `key` in the effects ledger.
 * `stepId` is the engine's own counter ("s1", ...), never from the model. An edit at the gate keeps step and key.
 */
export function idempotencyKey(runId: string, stepId: string, server: string, tool: string): string {
  return "ik_" + sha256Hex(`${runId}|${stepId}|${server}.${tool}`).slice(0, 24);
}

/** The one name of the key argument: the host strips it from what the model sees and injects it on the wire. */
export const IDEMPOTENCY_ARG = "idempotency_key";

/** Hash of the arguments a write will be sent with (the injected key excluded). */
export function argsHash(args: unknown): string {
  return hashOf(args);
}

/** Approval hash: sha256(canonical{run, step, server, tool, args, policyVersion}). */
export function approvalHash(input: {
  runId: string;
  stepId: string;
  server: string;
  tool: string;
  args: unknown;
  policyVersion: number;
}): string {
  return hashOf({
    run: input.runId,
    step: input.stepId,
    server: input.server,
    tool: input.tool,
    args: input.args,
    policyVersion: input.policyVersion,
  });
}
