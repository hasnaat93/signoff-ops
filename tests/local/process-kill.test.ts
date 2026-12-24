/**
 * AC-09 (local only, `npm run test:local`): a real child process dies between its ledger write and its reply.
 * The host sees the closed transport, retries on a fresh process with the same key, and the ledger holds exactly
 * one line; the second answer is `deduplicated: true`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStdioNotifyHost } from "../../src/host/mcp-host.ts";
import { policy } from "../../src/host/policy-config.ts";
import { ManualClock, recordingSleep } from "../../src/domain/clock.ts";
import { idempotencyKey } from "../../src/domain/keys.ts";
import { RunStateSchema } from "../../src/domain/types.ts";
import type { RunState } from "../../src/domain/types.ts";
import { createEngine } from "../../src/engine/engine.ts";
import type { Engine } from "../../src/engine/engine.ts";
import type { TestableHost } from "../../src/host/mcp-host.ts";
import { expectConsistent, SYSTEM_PROMPT_FOR_TESTS, TEST_WORKFLOWS } from "../helpers/engine-env.ts";
import { call, finishCall, planCall, scriptedDriver, step } from "../helpers/scripted-driver.ts";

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

/** pids of notify stdio servers that are running now, or undefined when the platform listing is not available */
function notifyChildren(): number[] | undefined {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.ParentProcessId -eq ${process.pid} -and $_.CommandLine -match 'servers.stdio.notify\\.ts' } | ForEach-Object { $_.ProcessId }`],
        { encoding: "utf8", timeout: 20000 },
      );
      return out.split(/\s+/).filter(Boolean).map(Number);
    }
    const out = execFileSync("pgrep", ["-P", String(process.pid), "-f", "servers/stdio/notify\\.ts"], { encoding: "utf8" });
    return out.split(/\s+/).filter(Boolean).map(Number);
  } catch (err) {
    // pgrep exits 1 when nothing matches; any other failure means the listing is not available here
    return (err as { status?: number }).status === 1 ? [] : undefined;
  }
}

async function waitForNoChildren(before: number[] | undefined): Promise<void> {
  if (before === undefined) return;
  for (let i = 0; i < 40; i++) {
    const now = notifyChildren() ?? [];
    if (now.every((pid) => before.includes(pid))) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  expect(notifyChildren()?.filter((pid) => !before.includes(pid))).toEqual([]);
}

describe("AC-09 through the engine: the child dies after its ledger write; retry on a fresh process", () => {
  it("send_message through the engine: three TRANSPORT_CLOSED attempts, a failed step and a crashed run; Retry on a fresh host and engine reconciles to one ledger line", async () => {
    const dir = mkdtempSync(join(tmpdir(), "signoff-kill-engine-"));
    dirs.push(dir);
    const ledgerFile = join(dir, "notify-ledger.jsonl");
    const childrenBefore = notifyChildren();
    const clock = new ManualClock();
    const rec = recordingSleep(clock);
    const driver = scriptedDriver([step("send", planCall(["notify.send_message"]), call("notify__send_message", ARGS, "w1")), step("end", finishCall({ status: "stopped", summary: "Sent the notice." }))]);
    const hosts: TestableHost[] = [];
    const engineOn = (host: TestableHost): Engine => {
      hosts.push(host);
      return createEngine({ clock, sleep: rec.sleep, driver, host, policy, wrapUntrusted: true, systemPrompt: () => SYSTEM_PROMPT_FOR_TESTS, workflows: { list: () => TEST_WORKFLOWS, read: () => null } });
    };
    // the state the browser holds between the two requests
    const roundTrip = (s: RunState): RunState => RunStateSchema.parse(JSON.parse(JSON.stringify(s)));

    try {
      const dying = await createStdioNotifyHost({ policy, ledgerFile, dieAfterLedgerWrite: true });
      const first = engineOn(dying);
      let state = await first.start({ source: "template", request: "Notify the dispatch team.", runId: "r-kill-1" });
      state = await first.apply(state, { action: "advance" });
      expect(state.status).toBe("awaiting_approval");
      expect(ledgerLines(ledgerFile)).toHaveLength(0);
      const id = state.steps.find((x) => x.kind === "write")?.id as string;
      state = await first.apply(roundTrip(state), { action: "decide", stepId: id, decision: "approve" });

      // the service has the effect (its ledger file has the line), the journal has no record of it, and the run is paused
      expect(ledgerLines(ledgerFile)).toHaveLength(1);
      expect(state.status).toBe("crashed");
      expect(state.crashedStepId).toBe(id);
      expect(state.steps.find((x) => x.id === id)).toMatchObject({ status: "failed", attempts: 3, error: { code: "TRANSPORT_CLOSED", retryable: true } });
      expect(rec.delays).toEqual([200, 400]);
      expect(state.journal.filter((e) => e.type === "retry_scheduled")).toHaveLength(2);
      expect(state.journal.filter((e) => e.type === "effect_recorded")).toHaveLength(0);
      expect(state.effects).toHaveLength(1);
      expectConsistent(state, { policy, nowMs: clock.now() });
      await dying.close();

      // a fresh process, a fresh engine, the state as the browser held it
      const fresh = await createStdioNotifyHost({ policy, ledgerFile });
      const second = engineOn(fresh);
      state = await second.apply(roundTrip(state), { action: "retry" });
      expect(ledgerLines(ledgerFile)).toHaveLength(1);
      expect(state.status).toBe("stopped");
      expect(state.steps.find((x) => x.id === id)).toMatchObject({ status: "recorded", deduplicated: true });
      expect(state.journal.find((e) => e.type === "reconcile")?.data).toMatchObject({ found: true, key: idempotencyKey("r-kill-1", id, "notify", "send_message") });
      expect(state.journal.find((e) => e.type === "effect_recorded")?.data).toMatchObject({ tool: "notify.send_message", resultId: "msg_0031", deduplicated: true });
      expect(state.effects).toHaveLength(1);
      expectConsistent(state, { policy, nowMs: clock.now() });
    } finally {
      await Promise.allSettled(hosts.map((h) => h.close()));
    }
    await waitForNoChildren(childrenBefore);
  });
});
