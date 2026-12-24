/**
 * A Driver that returns a fixed list of DriverSteps, for engine tests. It is stateless: the step it returns is
 * `script[ctx.modelStep]`, so a fresh engine on a fresh host (as the API layer builds one per request) continues the script.
 * A script item may be a function of the driver context, to look at what the engine put in the messages.
 */
import type { ContentBlock, DriverId, Message } from "../../src/domain/types.ts";
import type { Driver, DriverCall, DriverContext, DriverStep } from "../../src/drivers/types.ts";

export type ScriptItem = DriverStep | ((ctx: DriverContext, messages: readonly Message[]) => DriverStep);

export interface ScriptedDriver extends Driver {
  /** every context the engine passed, in order */
  contexts: DriverContext[];
  /** the messages the driver saw at each call (deep copies are the engine's job; this is what it was handed) */
  seen: Message[][];
}

let counter = 0;
/** A tool call with a unique tool_use id. `name` is the model-facing name: tracker__get_issue, host__finish. */
export function call(name: string, input: unknown, id?: string): DriverCall {
  counter += 1;
  return { id: id ?? `toolu_${counter}`, name, input };
}

export function step(note: string, ...calls: DriverCall[]): DriverStep {
  return { note, calls };
}

/** host__submit_plan with a plan that names the given tools. */
export function planCall(tools: string[] = []): DriverCall {
  return call("host__submit_plan", {
    goal: "Test goal",
    steps: [
      ...tools.map((t, i) => ({ id: `p${i + 1}`, description: `Use ${t}`, kind: t.startsWith("tracker.get") || t.includes("search") || t.includes("list") ? "read" : "write", tool: t })),
      ...(tools.length === 0 ? [{ id: "p1", description: "Look around", kind: "read", tool: "tracker.get_issue" }] : []),
    ],
  });
}

export function finishCall(input: { status?: "done" | "stopped" | "insufficient_evidence"; summary?: string; evidence?: string[]; actions?: { tool: string; result_id: string }[] } = {}): DriverCall {
  return call("host__finish", { status: "done", summary: "Finished.", evidence: [], actions: [], ...input });
}

export function scriptedDriver(script: ScriptItem[], id: DriverId = "template"): ScriptedDriver {
  const contexts: DriverContext[] = [];
  const seen: Message[][] = [];
  return {
    id,
    contexts,
    seen,
    async next(messages, ctx) {
      contexts.push(ctx);
      seen.push(messages as Message[]);
      const item = script[ctx.modelStep];
      if (item === undefined) throw new Error(`scripted driver: no script item for model step ${ctx.modelStep}`);
      return typeof item === "function" ? item(ctx, messages) : item;
    },
  };
}

/** Text of the tool_result blocks of a user message, by tool_use id. */
export function resultsOf(message: Message): Record<string, { content: string; is_error: boolean }> {
  const out: Record<string, { content: string; is_error: boolean }> = {};
  for (const b of message.content as ContentBlock[]) {
    if (b.type === "tool_result") {
      const r = b as { tool_use_id: string; content: string; is_error?: boolean };
      out[r.tool_use_id] = { content: r.content, is_error: r.is_error === true };
    }
  }
  return out;
}
