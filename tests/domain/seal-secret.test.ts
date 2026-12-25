import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getSealSecret, resetSealSecretCache } from "../../src/domain/seal.ts";

const made: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "signoff-seal-"));
  made.push(dir);
  return dir;
}
function secretOf(result: ReturnType<typeof getSealSecret>): string {
  if (!result.ok) throw new Error(`expected a secret, got ${result.status}`);
  return result.secret;
}

beforeEach(() => resetSealSecretCache());
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("seal secret rule", () => {
  it("AC-15: SEAL_SECRET wins, writes no file and beats VERCEL", () => {
    const dir = tempDir();
    expect(getSealSecret({ SEAL_SECRET: "from-the-environment-0123456789abcdef" }, { dataDir: dir })).toEqual({
      ok: true,
      secret: "from-the-environment-0123456789abcdef",
    });
    expect(getSealSecret({ SEAL_SECRET: "from-the-environment-0123456789abcdef", VERCEL: "1" }, { dataDir: dir }).ok).toBe(true);
    expect(existsSync(join(dir, ".data"))).toBe(false);
  });

  it("AC-15: a SEAL_SECRET shorter than 32 characters counts as unset", () => {
    expect(getSealSecret({ SEAL_SECRET: "x".repeat(31), VERCEL: "1" }, { dataDir: tempDir() })).toMatchObject({ ok: false, status: 503 });
    expect(getSealSecret({ SEAL_SECRET: "x".repeat(32), VERCEL: "1" }, { dataDir: tempDir() }).ok).toBe(true);
  });

  it("AC-15: an empty SEAL_SECRET counts as unset", () => {
    expect(getSealSecret({ SEAL_SECRET: "", VERCEL: "1" }, { dataDir: tempDir() })).toMatchObject({ ok: false, status: 503 });
  });

  it("AC-15: on Vercel without SEAL_SECRET the answer is 503 and nothing is generated or written", () => {
    const dir = tempDir();
    const result = getSealSecret({ VERCEL: "1" }, { dataDir: dir });
    expect(result).toMatchObject({ ok: false, status: 503 });
    if (!result.ok) expect(result.message).toContain("SEAL_SECRET");
    expect(existsSync(join(dir, ".data"))).toBe(false);
  });

  it("AC-15: locally the secret is generated once, persisted under .data/seal-secret and reused after a restart", () => {
    const dir = tempDir();
    const first = secretOf(getSealSecret({}, { dataDir: dir }));
    expect(first.length).toBeGreaterThanOrEqual(32);
    const file = join(dir, ".data", "seal-secret");
    expect(readFileSync(file, "utf8").trim()).toBe(first);
    // a new process has no cache: it must read the file, not generate another secret
    resetSealSecretCache();
    expect(secretOf(getSealSecret({}, { dataDir: dir }))).toBe(first);
    expect(readFileSync(file, "utf8").trim()).toBe(first);
    // two different data dirs give two different secrets
    expect(secretOf(getSealSecret({}, { dataDir: tempDir() }))).not.toBe(first);
  });

  it("AC-15: a secret already on disk is used as is", () => {
    const dir = tempDir();
    const existing = "pre-existing-secret-0123456789abcdefghij";
    secretOf(getSealSecret({}, { dataDir: dir })); // creates .data
    writeFileSync(join(dir, ".data", "seal-secret"), `${existing}\n`);
    resetSealSecretCache();
    expect(secretOf(getSealSecret({}, { dataDir: dir }))).toBe(existing);
  });

  it("AC-15: a damaged (too short) secret file is replaced, not used", () => {
    const dir = tempDir();
    secretOf(getSealSecret({}, { dataDir: dir }));
    const file = join(dir, ".data", "seal-secret");
    writeFileSync(file, "short\n");
    resetSealSecretCache();
    const fresh = secretOf(getSealSecret({}, { dataDir: dir }));
    expect(fresh).not.toBe("short");
    expect(readFileSync(file, "utf8").trim()).toBe(fresh);
  });

  it.skipIf(process.platform === "win32")("the secret file is private to the owner on POSIX systems", () => {
    const dir = tempDir();
    secretOf(getSealSecret({}, { dataDir: dir }));
    expect(statSync(join(dir, ".data", "seal-secret")).mode & 0o077).toBe(0);
  });

  it("AC-15: when the data directory cannot be written the secret falls back to memory and stays stable in the process", () => {
    const base = tempDir();
    // `.data` cannot be created because a plain file sits in its place
    writeFileSync(join(base, ".data"), "in the way");
    const first = secretOf(getSealSecret({}, { dataDir: base }));
    expect(first.length).toBeGreaterThanOrEqual(32);
    expect(secretOf(getSealSecret({}, { dataDir: base }))).toBe(first);
    // still the same secret for another unwritable place, within the same process
    const other = tempDir();
    writeFileSync(join(other, ".data"), "in the way");
    expect(secretOf(getSealSecret({}, { dataDir: other }))).toBe(first);
    expect(readFileSync(join(base, ".data"), "utf8")).toBe("in the way");
    // a new process generates a different one
    resetSealSecretCache();
    expect(secretOf(getSealSecret({}, { dataDir: base }))).not.toBe(first);
  });
});
