/**
 * AC-09 (local only, `npm run test:local`): a real child process dies between its ledger write and its reply.
 * The host sees the closed transport, retries on a fresh process with the same key, and the ledger holds exactly
 * one line; the second answer is `deduplicated: true`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStdioNotifyHost } from "../../src/host/mcp-host.ts";
import { policy } from "../../src/host/policy-config.ts";

const KEY = "ik_0123456789abcdef01234567";
const ARGS = { channel: "team:dispatch", body: "FF-2214: dispatch assigner is failing, see BRD-0945." };
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function ledgerLines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "") : [];
}

describe("AC-09: real process death between the ledger write and the reply", () => {
  it("one ledger line after a kill and a retry on a fresh process; the second answer is deduplicated", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signoff-kill-"));
    dirs.push(dir);
    const ledgerFile = join(dir, "notify-ledger.jsonl");

    const dying = await createStdioNotifyHost({ policy, ledgerFile, dieAfterLedgerWrite: true });
    const first = await dying.callTool({ server: "notify", tool: "send_message", args: ARGS, idempotencyKey: KEY, timeoutMs: 5000 });
    expect(first.ok).toBe(false);
    expect(first.transportFailure).toBe(true);
    expect(first.error?.code).toBe("TRANSPORT_CLOSED");
    expect(first.error?.retryable).toBe(true);
    // The effect exists in the service's record although the host never saw the reply.
    expect(ledgerLines(ledgerFile)).toHaveLength(1);
    await dying.close();

    const fresh = await createStdioNotifyHost({ policy, ledgerFile });
    try {
      const second = await fresh.callTool({ server: "notify", tool: "send_message", args: ARGS, idempotencyKey: KEY, timeoutMs: 5000 });
      expect(second.ok).toBe(true);
      expect((second.structured as { deduplicated?: boolean }).deduplicated).toBe(true);
      expect(ledgerLines(ledgerFile)).toHaveLength(1);

      // The same key with other arguments is a conflict, not a second message.
      const other = await fresh.callTool({ server: "notify", tool: "send_message", args: { ...ARGS, body: "different text" }, idempotencyKey: KEY, timeoutMs: 5000 });
      expect(other.ok).toBe(false);
      expect(other.error?.code).toBe("CONFLICT");
      expect(ledgerLines(ledgerFile)).toHaveLength(1);
    } finally {
      await fresh.close();
    }
  });
});
