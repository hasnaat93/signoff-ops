/**
 * AC-21: no tracked file or recorded trace carries a home-directory path, a session id, a key, a token or a private
 * e-mail address. Generic patterns run everywhere; extra words (private name, machine user name) run locally from the
 * untracked .scrub-extra file or env SCRUB_EXTRA.
 *
 * The dirty sample below is built in memory from fragments, so this file stays clean when scanned itself.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { formatFindings, parseExtraWords, scanFiles } from "./helpers/scrub.ts";
import type { Finding, ScanFile } from "./helpers/scrub.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const BINARY_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "pdf", "woff", "woff2", "ttf", "otf", "eot", "zip", "gz", "tgz", "mp4", "webm", "wasm",
]);
const MAX_FILE_BYTES = 2 * 1024 * 1024;

function skipPath(path: string): boolean {
  if (path === "package-lock.json") return true;
  const parts = path.split("/");
  if (parts.includes("node_modules") || parts.includes(".next")) return true;
  const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "";
  return BINARY_EXTENSIONS.has(ext);
}

function listCandidateFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const paths = new Set(out.split("\0").filter((p) => p !== ""));
  // Recorded traces and results are scanned even if a later .gitignore line would hide them.
  for (const dir of ["evals/traces", "evals/results"]) {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) continue;
    for (const name of readdirSync(abs)) if (name.endsWith(".json")) paths.add(`${dir}/${name}`);
  }
  return [...paths].sort();
}

function readTextFiles(paths: string[]): ScanFile[] {
  const files: ScanFile[] = [];
  for (const path of paths) {
    if (skipPath(path)) continue;
    const abs = join(ROOT, path);
    try {
      const stat = statSync(abs);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) continue; // binary
      files.push({ path, content: buf.toString("utf8") });
    } catch {
      // listed by git but deleted or moved by someone mid-edit: nothing to scan
    }
  }
  return files;
}

function localExtraWords(): string[] {
  const file = join(ROOT, ".scrub-extra");
  return parseExtraWords(existsSync(file) ? readFileSync(file, "utf8") : undefined, process.env.SCRUB_EXTRA);
}

// ---- fragments for the in-memory dirty sample --------------------------------------------------

const seg = (...parts: string[]): string => parts.join("");
const DIRTY = {
  windowsPath: seg("C", ":", "\\", "Users", "\\", "someone", "\\", "project"),
  windowsPathEscaped: seg("D", ":", "\\\\", "users", "\\\\", "someone"),
  gitBashPath: seg("/", "c", "/", "Users", "/", "someone", "/work"),
  wslPath: seg("/mnt", "/", "d", "/", "Users", "/", "someone"),
  macPath: seg("/", "Users", "/", "someone", "/work"),
  linuxPath: seg("/", "home", "/", "someone", "/work"),
  sessionId: seg("session", "_", "id"),
  apiKeyPrefix: seg("sk", "-", "ant", "-", "api03-xyz"),
  bearer: seg("Bear", "er", " ", "abc123"),
  hex40: "a1b2c3d4".repeat(5),
  hex32: "0f".repeat(16),
  hex128: "ab".repeat(64),
  email: seg("someone", "@", "private-mail", ".", "org"),
  planted: seg("demo", "-NOT-A-", "SECRET"),
  injection: seg("audit-intake", "@", "ops-review", ".", "example", ".", "net"),
};
const HEX64 = "5f".repeat(32);

function rulesFor(findings: Finding[]): string[] {
  return [...new Set(findings.map((f) => f.rule))].sort();
}

describe("scrub scanner: finds each pattern class in an in-memory dirty file", () => {
  const dirtyFile: ScanFile = {
    path: "src/dirty.ts",
    content: [
      `const a = "${DIRTY.windowsPath}";`,
      `const b = "${DIRTY.windowsPathEscaped}";`,
      `const c = "${DIRTY.macPath}";`,
      `const d = "${DIRTY.linuxPath}";`,
      `const k = "${DIRTY.gitBashPath}";`,
      `const l = "${DIRTY.wslPath}";`,
      `const e = { ${DIRTY.sessionId}: 1 };`,
      `const f = "${DIRTY.apiKeyPrefix}";`,
      `const g = "${DIRTY.bearer}";`,
      `const h = "${DIRTY.hex40}";`,
      `const i = "${DIRTY.email}";`,
      `const j = "${DIRTY.planted}";`,
    ].join("\n"),
  };

  it("AC-21: flags every generic pattern class with its line", () => {
    const findings = scanFiles([dirtyFile]);
    expect(rulesFor(findings)).toEqual(
      [
        "anthropic-key-prefix",
        "bearer-token",
        "drive-mount-users-dir",
        "email",
        "long-hex",
        "planted-token",
        "session-id",
        "unix-home-dir",
        "unix-users-dir",
        "windows-user-dir",
      ].sort(),
    );
    // both the plain and the JSON-escaped Windows form are caught, on their own lines
    const windows = findings.filter((f) => f.rule === "windows-user-dir").map((f) => f.line);
    expect(windows).toEqual([1, 2]);
    // Git Bash and WSL spellings of a Windows home directory are caught too
    const mounts = findings.filter((f) => f.rule === "drive-mount-users-dir").map((f) => f.line);
    expect(mounts).toHaveLength(2);
  });

  it("AC-21: long hex is flagged at 32, 40 and 128 characters but a 64-character sha256 is allowed", () => {
    const scan = (hex: string) => scanFiles([{ path: "src/x.ts", content: `const h = "${hex}";` }]);
    expect(rulesFor(scan(DIRTY.hex32))).toEqual(["long-hex"]);
    expect(rulesFor(scan(DIRTY.hex40))).toEqual(["long-hex"]);
    expect(rulesFor(scan(DIRTY.hex128))).toEqual(["long-hex"]);
    expect(scan(HEX64)).toEqual([]);
    expect(scan("a1b2c3")).toEqual([]);
    // an idempotency key (ik_ plus 24 hex) is short enough to be fine
    expect(scan("ik_0123456789abcdef01234567")).toEqual([]);
  });

  it("AC-21: e-mail rule allows the invented company domain and the public owner address only", () => {
    const scan = (text: string) => scanFiles([{ path: "src/x.ts", content: text }]);
    expect(scan(seg("ops", "@", "fernhill", ".example"))).toEqual([]);
    expect(scan(seg("ops", "@", "mail", ".fernhill", ".example"))).toEqual([]);
    expect(scan(seg("hasnaat93", "@", "gmail", ".com"))).toEqual([]);
    expect(rulesFor(scan(seg("someone", "@", "gmail", ".com")))).toEqual(["email"]);
    expect(rulesFor(scan(seg("ops", "@", "notfernhill", ".example")))).toEqual(["email"]);
    // npm specifiers and image names are not e-mail addresses
    expect(scan("next@16.5.3 zod@4 pkg@1.2.3-beta.1 image@2x.png")).toEqual([]);
  });

  it("AC-21: the planted address and token are allowed only in fixtures, docs, evals and tests", () => {
    const text = `${DIRTY.injection} ${DIRTY.planted}`;
    for (const path of ["src/world/fixtures.ts", "docs/brief.md", "evals/traces/r3.json", "tests/policy/free-text.test.ts"]) {
      expect(scanFiles([{ path, content: text }]), path).toEqual([]);
    }
    for (const path of ["src/engine/loop.ts", "src/world/generate.ts", "README.md", "app/page.tsx", "scripts/record.ts"]) {
      expect(rulesFor(scanFiles([{ path, content: text }])), path).toEqual(["email", "planted-token"]);
    }
  });

  it("AC-21: the pattern literals are allowed only in the explicit file list", () => {
    const text = `${DIRTY.apiKeyPrefix} ${DIRTY.bearer} ${DIRTY.sessionId} ${DIRTY.macPath}`;
    const allowed = [
      "src/domain/redact.ts",
      "policy/policy.json",
      "tests/scrub.test.ts",
      "tests/helpers/scrub.ts",
      "tests/domain/redact.test.ts",
      "docs/plan.md",
    ];
    for (const path of allowed) expect(scanFiles([{ path, content: text }]), path).toEqual([]);
    for (const path of ["src/engine/state.ts", "docs/design.md", "evals/traces/r1.json", "tests/engine/journal.test.ts", "tests/domain/sub/x.test.ts"]) {
      expect(scanFiles([{ path, content: text }]).length, path).toBeGreaterThan(0);
    }
    // the allowance covers the generic classes, never an extra word
    expect(scanFiles([{ path: "src/domain/redact.ts", content: "acme-corp" }], { extraWords: ["Acme-Corp"] })).toHaveLength(1);
  });

  it("AC-21: extra words are matched case-insensitively, hide the word in the finding, and also check file paths", () => {
    const files: ScanFile[] = [
      { path: "README.md", content: "built at Acme Freight Systems\nnothing here" },
      { path: "docs/zzword.md", content: "clean" },
    ];
    const findings = scanFiles(files, { extraWords: ["acme freight", "zzword", "   "] });
    expect(findings.map((f) => [f.path, f.line, f.rule, f.match])).toEqual([
      ["README.md", 1, "extra-word", "extra word #1"],
      ["docs/zzword.md", 0, "extra-word-in-path", "extra word #2"],
    ]);
    expect(JSON.stringify(findings)).not.toContain("acme");
    expect(scanFiles(files, { extraWords: [] })).toEqual([]);
  });

  it("AC-21: an extra Windows path matches its JSON-escaped and forward-slash forms", () => {
    const word = seg("X", ":", "\\", "work", "\\", "person");
    const files: ScanFile[] = [
      { path: "a.json", content: seg('"X', ":", "\\\\", "work", "\\\\", 'person"') },
      { path: "b.ts", content: seg("X", ":", "/", "work", "/", "person") },
    ];
    expect(scanFiles(files, { extraWords: [word] }).map((f) => f.path)).toEqual(["a.json", "b.ts"]);
  });

  it("AC-21: clean text and the sha256 digest of a hash chain produce no findings", () => {
    const clean: ScanFile = {
      path: "evals/traces/r1.json",
      content: JSON.stringify({ hash: HEX64, prev: HEX64, text: "Tracker issue FF-2231 at ops@fernhill.example", n: 12 }),
    };
    expect(scanFiles([clean])).toEqual([]);
  });

  it("parseExtraWords reads the file text and the env value, ignoring comments and blanks", () => {
    expect(parseExtraWords("# comment\n\nalpha\n  beta  \r\n", "gamma, delta ,,")).toEqual(["alpha", "beta", "gamma", "delta"]);
    expect(parseExtraWords(undefined, undefined)).toEqual([]);
  });
});

describe("scrub: the repository", () => {
  const files = readTextFiles(listCandidateFiles());
  const extraWords = localExtraWords();

  it("AC-21: scans a real set of files (the scan is not vacuous)", () => {
    const paths = files.map((f) => f.path);
    expect(files.length).toBeGreaterThan(20);
    expect(paths).toContain("src/domain/redact.ts");
    expect(paths).toContain("docs/plan.md");
    expect(paths.some((p) => p.startsWith("node_modules/") || p.startsWith(".next/"))).toBe(false);
    expect(paths).not.toContain("package-lock.json");
    expect(paths).not.toContain(".scrub-extra");
  });

  it("AC-21: no tracked or untracked-unignored file, trace or result holds a path, session id, key, token or private e-mail", () => {
    const findings = scanFiles(files, { extraWords });
    expect(findings.length, `\n${formatFindings(findings)}\n`).toBe(0);
  });
});
