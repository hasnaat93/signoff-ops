/**
 * Policy schema and loader (plan 3.3). The file decides read/write class and approval; annotations from servers never do.
 * Single owner: the lead (schema). The evaluator lives in policy.ts.
 */
import { z } from "zod";
import policyJson from "../../policy/policy.json" with { type: "json" };

const ArgRuleSchema = z.object({
  maxLength: z.number().int().optional(),
  enum: z.array(z.string()).optional(),
  inChannels: z.boolean().optional(),
  itemPattern: z.string().optional(),
  maxItems: z.number().int().optional(),
});

export const ToolPolicySchema = z.object({
  class: z.enum(["read", "write"]),
  /** "untrusted" results are wrapped by the host before the model sees them */
  trust: z.enum(["untrusted"]).optional(),
  approval: z.enum(["required"]).optional(),
  maxPerRun: z.number().int().optional(),
  args: z.record(z.string(), ArgRuleSchema).optional(),
  warn: z.array(z.object({ rule: z.string() })).optional(),
});
export type ToolPolicy = z.infer<typeof ToolPolicySchema>;

export const PolicySchema = z.object({
  version: z.number().int(),
  limits: z.object({
    maxModelSteps: z.number().int(),
    maxToolCalls: z.number().int(),
    maxReads: z.number().int(),
    maxWrites: z.number().int(),
    approvalTtlSeconds: z.number().int(),
    callTimeoutMs: z.number().int(),
    maxAttempts: z.number().int(),
    advanceBudgetMs: z.record(z.string(), z.number().int()),
  }),
  channels: z.array(z.string()),
  escalation: z.object({ channel: z.string(), severities: z.array(z.enum(["P1", "P2", "P3", "P4"])) }),
  secretDenyFlags: z.string(),
  secretDeny: z.string(),
  freeText: z.object({ maxLength: z.number().int(), denyPattern: z.string() }),
  tools: z.record(z.string(), ToolPolicySchema),
});
export type Policy = z.infer<typeof PolicySchema>;

export function parsePolicy(json: unknown): Policy {
  return PolicySchema.parse(json);
}

/** The policy the app runs with, validated at load. */
export const policy: Policy = parsePolicy(policyJson);
