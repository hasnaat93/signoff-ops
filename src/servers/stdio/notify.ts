/**
 * Local entry point: the notify server over stdio (AC-09 only; no other server has one, nothing is public).
 * Env: NOTIFY_LEDGER_FILE (append-only JSON-lines ledger, loaded at start), NOTIFY_DIE_AFTER_LEDGER_WRITE=1 (exit before replying, for the kill test).
 * Run with `node src/servers/stdio/notify.ts` (Node type stripping). Stdout carries protocol messages only; diagnostics go to stderr.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { LedgerEntrySchema } from "../../domain/types.ts";
import type { LedgerEntry } from "../../domain/types.ts";
import { getWorld } from "../../world/generate.ts";
import { EffectsLedger } from "../../world/world.ts";
import { createNotifyServer } from "../notify.ts";

/** Parse a JSON-lines ledger. A damaged line is an error, not something to skip: a skipped line could let a send happen twice. */
function loadLedgerFile(path: string): LedgerEntry[] {
  if (!existsSync(path)) return [];
  const entries: LedgerEntry[] = [];
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (line.trim() === "") return;
    const parsed = LedgerEntrySchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`ledger file line ${i + 1} is not a ledger entry`);
    entries.push(parsed.data);
  });
  return entries;
}

function main(): void {
  const ledgerFile = process.env.NOTIFY_LEDGER_FILE;
  const dieAfterWrite = process.env.NOTIFY_DIE_AFTER_LEDGER_WRITE === "1";
  const ledger = new EffectsLedger(ledgerFile ? loadLedgerFile(ledgerFile) : []);
  const server = createNotifyServer({
    world: getWorld(),
    ledger,
    onWrite: (entry) => {
      // Durable before the reply: this is what makes the kill test meaningful.
      if (ledgerFile) appendFileSync(ledgerFile, `${JSON.stringify(entry)}\n`);
      if (dieAfterWrite) process.exit(3);
    },
  });
  server.connect(new StdioServerTransport()).catch((err: unknown) => {
    process.stderr.write(`notify stdio server failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}

main();
