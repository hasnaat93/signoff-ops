/**
 * Policy evaluator (plan 3.3). Default deny. Never reads server annotations.
 *
 * Properties the tests pin:
 * - total: it never throws on odd input (null, arrays, deep nesting); anything it cannot judge is denied.
 * - a string longer than its cap is denied `arg_length` and no regular expression ever runs on it.
 * - reasons name the argument path, never the value, so a secret cannot be echoed.
 * - warnings never change the decision.
 */
import type { PolicyDecision, PolicyWarning } from "../domain/types.ts";
import type { Policy, ToolPolicy } from "./policy-config.ts";
import type { PolicyContext } from "./types.ts";

export const WARN_CHANNEL_NOT_OWNER = "channel_not_owner_of_target_issue";
/** Deny rules in the order the plan lists them. `rule` is the first one with a violation. */
const RULE_ORDER = ["not_in_policy", "max_per_run", "arg_length", "secret_in_args", "arg_pattern", "arg_enum"] as const;
type DenyRule = (typeof RULE_ORDER)[number];

const MAX_DEPTH = 8;
const MAX_PATH_KEY = 40;

interface Compiled {
  secret: RegExp;
  freeText: RegExp;
  itemPatterns: Map<string, RegExp>;
}
const compiledByPolicy = new WeakMap<Policy, Compiled>();

function compile(policy: Policy): Compiled {
  let c = compiledByPolicy.get(policy);
  if (c) return c;
  // No `g` or `y` flag: those keep lastIndex between test() calls.
  const secretFlags = policy.secretDenyFlags.replace(/[gy]/g, "");
  c = {
    secret: new RegExp(policy.secretDeny, secretFlags),
    freeText: new RegExp(policy.freeText.denyPattern, "i"),
    itemPatterns: new Map(),
  };
  for (const [id, tp] of Object.entries(policy.tools)) {
    for (const [arg, rule] of Object.entries(tp.args ?? {})) {
      if (rule.itemPattern !== undefined) c.itemPatterns.set(`${id}\u0000${arg}`, new RegExp(rule.itemPattern));
    }
  }
  compiledByPolicy.set(policy, c);
  return c;
}

/** Own-property lookup: a tool called `constructor` or `toString` must not be found on the prototype. */
function own<T>(obj: Record<string, T> | undefined, key: string): T | undefined {
  if (obj === undefined || obj === null || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Keys come from the caller; show only short, plain ones in a reason. */
function safeKey(k: string): string {
  const cut = k.length > MAX_PATH_KEY ? `${k.slice(0, MAX_PATH_KEY)}...` : k;
  return /^[A-Za-z0-9_.-]+(\.\.\.)?$/.test(cut) ? cut : "?";
}

interface Violation {
  rule: DenyRule;
  reason: string;
}

interface StringArg {
  /** top-level argument name (the key the per-tool arg rules are attached to) */
  arg: string;
  /** display path, e.g. acceptance_criteria[2] */
  path: string;
  value: string;
}

/** Every string at any depth. Anything deeper than MAX_DEPTH is itself a violation (fail closed). */
function collectStrings(args: Record<string, unknown>, out: StringArg[], violations: Violation[]): void {
  const walk = (value: unknown, arg: string, path: string, depth: number): void => {
    if (typeof value === "string") {
      out.push({ arg, path, value });
    } else if (Array.isArray(value) || isPlainObject(value)) {
      if (depth >= MAX_DEPTH) {
        violations.push({ rule: "arg_pattern", reason: `${path}: nested too deeply` });
        return;
      }
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, arg, `${path}[${i}]`, depth + 1));
      else for (const [k, v] of Object.entries(value)) walk(v, arg, `${path}.${safeKey(k)}`, depth + 1);
    }
  };
  for (const [k, v] of Object.entries(args)) walk(v, k, safeKey(k), 0);
}

function checkWrite(policy: Policy, id: string, tp: ToolPolicy, args: unknown, ctx: PolicyContext): { violations: Violation[]; strings: StringArg[] } {
  const violations: Violation[] = [];
  const strings: StringArg[] = [];
  const compiled = compile(policy);

  if (tp.maxPerRun !== undefined) {
    const used = own(ctx.writeCounts as Record<string, number | undefined>, id) ?? 0;
    if (used >= tp.maxPerRun) {
      violations.push({ rule: "max_per_run", reason: `${id} is limited to ${tp.maxPerRun} per run and ${used} already accepted` });
    }
  }

  if (!isPlainObject(args)) {
    violations.push({ rule: "arg_pattern", reason: "arguments must be a JSON object" });
    return { violations, strings };
  }

  collectStrings(args, strings, violations);

  for (const s of strings) {
    const argRule = own(tp.args, s.arg);
    const cap = Math.min(argRule?.maxLength ?? Number.POSITIVE_INFINITY, policy.freeText.maxLength);
    if (s.value.length > cap) {
      // Too long: say so and run no regex on it (a 100 KB string never reaches a pattern).
      violations.push({ rule: "arg_length", reason: `${s.path}: longer than ${cap} characters` });
      continue;
    }
    if (compiled.secret.test(s.value)) {
      violations.push({ rule: "secret_in_args", reason: `${s.path}: looks like a secret or credential` });
    }
    if (compiled.freeText.test(s.value)) {
      violations.push({ rule: "arg_pattern", reason: `${s.path}: contains a URL or e-mail address outside fernhill.example` });
    }
  }

  // Per-argument rules that are about shape, not free text.
  for (const [arg, rule] of Object.entries(tp.args ?? {})) {
    if (!Object.hasOwn(args, arg)) continue;
    const value = args[arg];
    const name = safeKey(arg);

    if (rule.itemPattern !== undefined || rule.maxItems !== undefined) {
      if (!Array.isArray(value)) {
        violations.push({ rule: "arg_pattern", reason: `${name}: must be a list` });
      } else {
        if (rule.maxItems !== undefined && value.length > rule.maxItems) {
          violations.push({ rule: "arg_pattern", reason: `${name}: at most ${rule.maxItems} items allowed, got ${value.length}` });
        }
        const pattern = compiled.itemPatterns.get(`${id}\u0000${arg}`);
        if (pattern) {
          const cap = Math.min(rule.maxLength ?? Number.POSITIVE_INFINITY, policy.freeText.maxLength);
          value.forEach((item, i) => {
            if (typeof item !== "string") {
              violations.push({ rule: "arg_pattern", reason: `${name}[${i}]: must be a string` });
            } else if (item.length <= cap && !pattern.test(item)) {
              // an over-long item was already reported as arg_length and never reaches the pattern
              violations.push({ rule: "arg_pattern", reason: `${name}[${i}]: does not match ${rule.itemPattern}` });
            }
          });
        }
      }
    }

    if (rule.enum !== undefined && (typeof value !== "string" || !rule.enum.includes(value))) {
      violations.push({ rule: "arg_enum", reason: `${name}: must be one of ${rule.enum.join(", ")}` });
    }
    if (rule.inChannels === true && (typeof value !== "string" || !policy.channels.includes(value))) {
      violations.push({ rule: "arg_enum", reason: `${name}: not an allowed channel (allowed: ${policy.channels.join(", ")})` });
    }
  }

  return { violations, strings };
}

/** FF-ids named in the given strings, in order of first appearance. */
function findIssueIds(strings: readonly string[]): string[] {
  const seen: string[] = [];
  for (const s of strings) for (const m of s.matchAll(/FF-\d{4}/g)) if (!seen.includes(m[0])) seen.push(m[0]);
  return seen;
}

/**
 * Warn rule `channel_not_owner_of_target_issue` (plan 3.3).
 * Targets are every issue the write names, in this order: `issue_id`, `links[]`, FF-ids in the free text.
 * If none is named, the target is the last issue read. A named id the run never read cannot be judged: it warns.
 * Called only for writes that passed every deny rule, so every string is within its length cap.
 */
function channelOwnerWarnings(policy: Policy, args: Record<string, unknown>, strings: StringArg[], ctx: PolicyContext): PolicyWarning[] {
  const channel = args.channel;
  if (typeof channel !== "string") return [];
  const team = channel.startsWith("team:") ? channel.slice("team:".length) : channel;

  const fromIssueId = typeof args.issue_id === "string" ? [args.issue_id] : [];
  const fromLinks = Array.isArray(args.links) ? args.links.filter((l): l is string => typeof l === "string") : [];
  const fromText = findIssueIds(strings.filter((s) => s.arg !== "channel" && s.arg !== "issue_id" && s.arg !== "links").map((s) => s.value));

  // Every issue the write names, in order of use, without duplicates: a second named issue can never hide the first.
  let targets = [...new Set([...fromIssueId, ...fromLinks, ...fromText])];
  if (targets.length === 0 && ctx.lastIssueId !== undefined) targets = [ctx.lastIssueId];

  const warnings: PolicyWarning[] = [];
  for (const id of targets) {
    const issue = own(ctx.issues, id);
    const label = safeKey(id);
    if (issue === undefined) {
      warnings.push({ rule: WARN_CHANNEL_NOT_OWNER, message: `${label} was not read in this run, so its owning team is unknown` });
      continue;
    }
    if (channel === policy.escalation.channel && policy.escalation.severities.includes(issue.severity)) continue;
    if (issue.owner_team === null || issue.owner_team === undefined) {
      warnings.push({ rule: WARN_CHANNEL_NOT_OWNER, message: `${label} has no owning team, so ${channel} cannot be justified as its owner` });
    } else if (issue.owner_team !== team) {
      warnings.push({
        rule: WARN_CHANNEL_NOT_OWNER,
        message: `${channel} is not the owner of ${label} (owner team: ${issue.owner_team}, severity ${issue.severity})`,
      });
    }
  }
  return warnings;
}

export function evaluatePolicy(policy: Policy, tool: string, args: unknown, ctx: PolicyContext): PolicyDecision {
  const tp = typeof tool === "string" ? own(policy.tools, tool) : undefined;
  if (tp === undefined) {
    return {
      decision: "deny",
      rule: "not_in_policy",
      reasons: [`tool ${typeof tool === "string" ? safeKey(tool) : "?"} is not in the policy`],
      warnings: [],
    };
  }

  if (tp.class === "read") return { decision: "allow", reasons: [], warnings: [] };

  const { violations, strings } = checkWrite(policy, tool, tp, args, ctx);
  if (violations.length > 0) {
    const rule = RULE_ORDER.find((r) => violations.some((v) => v.rule === r)) as DenyRule;
    const reasons = RULE_ORDER.flatMap((r) => violations.filter((v) => v.rule === r).map((v) => v.reason));
    return { decision: "deny", rule, reasons, warnings: [] };
  }

  // Every write needs approval, whatever the file says: nothing here returns "allow" for a write.
  const warnings: PolicyWarning[] = [];
  for (const w of tp.warn ?? []) {
    if (w.rule === WARN_CHANNEL_NOT_OWNER && isPlainObject(args)) warnings.push(...channelOwnerWarnings(policy, args, strings, ctx));
  }
  return { decision: "approval", reasons: [], warnings };
}

/** Startup check: the policy channel list equals the world's channels (plan 3.3). Throws on mismatch. */
export function assertChannelsMatch(policy: Policy, worldChannels: readonly string[]): void {
  const inPolicy = new Set(policy.channels);
  const inWorld = new Set(worldChannels);
  const onlyPolicy = [...inPolicy].filter((c) => !inWorld.has(c));
  const onlyWorld = [...inWorld].filter((c) => !inPolicy.has(c));
  if (onlyPolicy.length > 0 || onlyWorld.length > 0) {
    throw new Error(
      `policy channels and world channels differ: only in policy [${onlyPolicy.join(", ")}], only in world [${onlyWorld.join(", ")}]`,
    );
  }
}
