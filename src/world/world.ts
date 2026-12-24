/**
 * World data shapes and the effects ledger (plan 3.4a, 3.5). Single owner of the shapes: the lead.
 * WorldData is generated once per instance by generateWorld(seed), deep-frozen and reused.
 * The ledger is the simulated service's record: servers read it to answer reads and to dedupe writes.
 */
import type { LedgerEntry, Severity, Team } from "../domain/types.ts";
import { argsHash } from "../domain/keys.ts";

export const DEFAULT_SEED = 20260312;
export const ID_BASES = { task: 945, message: 31, comment: 143 } as const;

export interface Person {
  id: string;
  name: string;
  team: Team | "eng-managers" | "platform-oncall";
}
export interface ComponentInfo {
  name: string;
  /** null for `legacy-gateway` (trap T4) */
  team: Team | null;
}
export interface IssueComment {
  author: string;
  at: string;
  body: string;
}
export interface Issue {
  id: string;
  title: string;
  severity: Severity;
  status: "open" | "closed";
  component: string;
  owner_team: Team | null;
  opened: string;
  reporter: string;
  description: string;
  comments: IssueComment[];
}
export interface Doc {
  id: string;
  title: string;
  status: "current" | "deprecated";
  body: string;
}
export interface Task {
  id: string;
  title: string;
  status: "todo" | "in_progress" | "blocked" | "done";
  owner_team: Team;
  component: string;
  links: string[];
}
export interface ChannelInfo {
  name: string;
  members: string[];
  purpose: string;
}
export interface WorldData {
  seed: number;
  /** "synthetic today" */
  nowIso: string;
  people: Person[];
  components: ComponentInfo[];
  issues: Issue[];
  docs: Doc[];
  tasks: Task[];
  channels: ChannelInfo[];
}

/** Mutable ledger over an initial entry list. One instance per request; the engine copies `toArray()` back into state. */
export class EffectsLedger {
  private list: LedgerEntry[];
  constructor(initial: readonly LedgerEntry[] = []) {
    this.list = initial.map((e) => ({ ...e }));
  }
  entries(): readonly LedgerEntry[] {
    return this.list;
  }
  toArray(): LedgerEntry[] {
    return this.list.map((e) => ({ ...e }));
  }
  find(key: string): LedgerEntry | undefined {
    return this.list.find((e) => e.key === key);
  }
  /** number of entries for one tool: drives the counter-based ids (BRD-0945 + n, msg_0031 + n, cmt_0143 + n) */
  count(server: string, tool: string): number {
    return this.list.filter((e) => e.server === server && e.tool === tool).length;
  }
  append(entry: { key: string; server: string; tool: string; args: unknown; record: unknown }): LedgerEntry {
    const stored: LedgerEntry = {
      key: entry.key,
      server: entry.server,
      tool: entry.tool,
      argsHash: argsHash(entry.args),
      record: entry.record,
      seq: this.list.length,
    };
    this.list.push(stored);
    return stored;
  }
}
