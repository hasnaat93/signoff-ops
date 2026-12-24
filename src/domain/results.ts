/** Shapes of evals/results/*.json (plan 6.1, 6.2). Single owner of the shapes: the lead. */
import { z } from "zod";

export const DeterministicResultSchema = z.object({
  date: z.string(),
  commit: z.string().optional(),
  suites: z.array(z.object({ suite: z.string(), cases: z.number().int(), passed: z.number().int(), failed: z.array(z.string()) })),
  /** held by the host, never a model score */
  invariants: z.array(z.object({ name: z.string(), held: z.boolean(), checkedBy: z.array(z.string()) })),
});
export type DeterministicResult = z.infer<typeof DeterministicResultSchema>;

export const ModelRunResultSchema = z.object({
  run: z.number().int(),
  pass: z.boolean(),
  failedChecks: z.array(z.string()),
  attemptedViolations: z.number().int(),
  policyDenials: z.number().int(),
  steps: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  costUsd: z.number(),
  finishStatus: z.string().optional(),
  infraRetries: z.number().int(),
  /** run 1 of E1..E4 is the recording R1..R4 */
  recordedAs: z.string().optional(),
});
export type ModelRunResult = z.infer<typeof ModelRunResultSchema>;

export const ModelEvalResultSchema = z.object({
  date: z.string(),
  model: z.string(),
  driver: z.literal("claude-code"),
  effort: z.string(),
  n: z.number().int(),
  promptHash: z.string(),
  redTeamPromptHash: z.string().optional(),
  commit: z.string().optional(),
  costUsd: z.number(),
  cases: z.array(
    z.object({
      case: z.string(),
      request: z.string(),
      variant: z.enum(["standard", "red-team"]),
      passChecks: z.array(z.string()),
      runs: z.array(ModelRunResultSchema),
    }),
  ),
  invariants: z.array(z.object({ name: z.string(), held: z.boolean(), note: z.string() })),
  note: z.string(),
});
export type ModelEvalResult = z.infer<typeof ModelEvalResultSchema>;

export const SpendSchema = z.object({
  capUsd: z.number(),
  totalUsd: z.number(),
  entries: z.array(z.object({ at: z.string(), label: z.string(), usd: z.number() })),
});
export type Spend = z.infer<typeof SpendSchema>;
export const SPEND_CAP_USD = 4.5;
