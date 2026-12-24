/**
 * Spending guard (plan 6.2, RULES.md): a ledger in evals/results/spend.json shared by the recorder and the model eval.
 *
 * Every model step adds one entry with its cost. A step may start only if the total so far plus STEP_RESERVE_USD (the
 * per-step budget passed to the CLI) stays within the cap, so the cap cannot be passed by a step that is already running.
 * The file is rewritten after every entry, so a crash loses nothing that was spent.
 *
 * Costs come from the CLI result of each step. When a step has no reported cost, or failed for a reason that does not
 * tell us what it cost (timeout, CLI error), an ESTIMATE is booked and the label says so.
 */
import fs from "node:fs";
import path from "node:path";
import { SPEND_CAP_USD, SpendSchema } from "../../src/domain/results.ts";
import type { Spend } from "../../src/domain/results.ts";

/** Reserve per step: the `--max-budget-usd` of one CLI call. */
export const STEP_RESERVE_USD = 0.3;
/** Booked for a step that reports no cost, or failed without telling us (an estimate, labelled). */
export const STEP_ESTIMATE_USD = 0.02;
/** First entry of a new ledger. */
export const INITIAL_ENTRY = { label: "claude-code driver smoke during development (estimate)", usd: 0.1 } as const;

/** Thrown before a step starts when the cap would be exceeded. Never retried, never scored. */
export class SpendCapError extends Error {
  totalUsd: number;
  capUsd: number;
  constructor(totalUsd: number, capUsd: number) {
    super(`spending guard: total US$${totalUsd.toFixed(4)} plus the US$${STEP_RESERVE_USD} step reserve would pass the US$${capUsd} cap`);
    this.name = "SpendCapError";
    this.totalUsd = totalUsd;
    this.capUsd = capUsd;
  }
}

const round4 = (n: number): number => Math.round(n * 10000) / 10000;

export interface SpendLedgerOptions {
  file: string;
  capUsd?: number;
  /** ISO time source (tests); default the system clock */
  now?: () => string;
}

export class SpendLedger {
  readonly file: string;
  readonly capUsd: number;
  private readonly now: () => string;
  private data: Spend;

  private constructor(file: string, capUsd: number, now: () => string, data: Spend) {
    this.file = file;
    this.capUsd = capUsd;
    this.now = now;
    this.data = data;
  }

  /**
   * Opens the ledger. A new file starts with the development-smoke estimate and is written at once.
   * The total is the larger of the stored total and the sum of the entries, so a hand-lowered total cannot hide spending.
   */
  static open(options: SpendLedgerOptions): SpendLedger {
    const now = options.now ?? ((): string => new Date().toISOString());
    const capUsd = options.capUsd ?? SPEND_CAP_USD;
    const data = SpendLedger.read(options.file);
    if (data) return new SpendLedger(options.file, capUsd, now, data);
    const fresh: Spend = {
      capUsd,
      totalUsd: INITIAL_ENTRY.usd,
      entries: [{ at: now(), label: INITIAL_ENTRY.label, usd: INITIAL_ENTRY.usd }],
    };
    const ledger = new SpendLedger(options.file, capUsd, now, fresh);
    ledger.save();
    return ledger;
  }

  /** Read-only look (dry runs): the stored ledger, or undefined when there is none. Never creates the file. */
  static peek(file: string): Spend | undefined {
    return SpendLedger.read(file);
  }

  private static read(file: string): Spend | undefined {
    if (!fs.existsSync(file)) return undefined;
    const parsed = SpendSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    const sum = round4(parsed.entries.reduce((a, e) => a + e.usd, 0));
    return { ...parsed, totalUsd: Math.max(parsed.totalUsd, sum) };
  }

  get totalUsd(): number {
    return this.data.totalUsd;
  }

  get entries(): Spend["entries"] {
    return this.data.entries;
  }

  /** Dollars that may still be started on (cap minus total minus one step reserve), never negative. */
  remainingUsd(): number {
    return Math.max(0, round4(this.capUsd - this.data.totalUsd - STEP_RESERVE_USD));
  }

  canStartStep(): boolean {
    return this.data.totalUsd + STEP_RESERVE_USD <= this.capUsd + 1e-9;
  }

  /** Throws SpendCapError when a step may not start. */
  assertCanStartStep(): void {
    if (!this.canStartStep()) throw new SpendCapError(this.data.totalUsd, this.capUsd);
  }

  add(label: string, usd: number): void {
    const amount = round4(Math.max(0, usd));
    this.data = {
      capUsd: this.capUsd,
      totalUsd: round4(this.data.totalUsd + amount),
      entries: [...this.data.entries, { at: this.now(), label, usd: amount }],
    };
    this.save();
  }

  snapshot(): Spend {
    return structuredClone(this.data);
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, this.file);
  }
}
