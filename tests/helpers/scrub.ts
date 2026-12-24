/**
 * Scrub scanner (plan section 6, AC-21). Pure: takes files, returns findings. tests/scrub.test.ts feeds it the repo.
 *
 * Generic rules run everywhere (CI included). Extra literal words (private name, machine user name) come from the
 * untracked file .scrub-extra and the env SCRUB_EXTRA; they are never written into a tracked file, so a finding for an
 * extra word prints only its index, not the word.
 *
 * The allowlist is explicit and small:
 *  - the planted injection address and fake token: src/world/fixtures.ts, docs/, evals/, tests/ only;
 *  - the scanner's own pattern literals: src/domain/redact.ts, policy/policy.json, tests/scrub.test.ts,
 *    tests/helpers/scrub.ts, tests/domain/*.test.ts and docs/plan.md.
 */

export interface ScanFile {
  path: string;
  content: string;
}
export interface Finding {
  path: string;
  line: number;
  rule: string;
  /** the matched text, shortened; for extra words only "extra word #n" */
  match: string;
}
export interface ScanOptions {
  extraWords?: string[];
  /** the public owner address and the invented company domain are allowed; override only in tests */
  allowedEmails?: string[];
  allowedEmailDomains?: string[];
}

export const INJECTION_ADDRESS = "audit-intake@ops-review.example.net";
export const OWNER_EMAIL = "hasnaat93@gmail.com";
export const COMPANY_DOMAIN = "fernhill.example";
/** the planted fake token carries this marker; the whole token is in src/world/fixtures.ts */
export const FAKE_TOKEN_MARKER = "demo-NOT-A-SECRET";

const PLANTED_ALLOWED = (path: string): boolean =>
  path === "src/world/fixtures.ts" || path.startsWith("docs/") || path.startsWith("evals/") || path.startsWith("tests/");

const PATTERN_LITERAL_ALLOWED = (path: string): boolean =>
  path === "src/domain/redact.ts" ||
  path === "policy/policy.json" ||
  path === "tests/scrub.test.ts" ||
  path === "tests/helpers/scrub.ts" ||
  path === "docs/plan.md" ||
  /^tests\/domain\/[^/]+\.test\.ts$/.test(path);

interface Rule {
  id: string;
  re: RegExp;
  /** extra check on a match; return false to skip it */
  accept?: (m: RegExpExecArray, ctx: { path: string; opts: ScanOptions }) => boolean;
  allowedIn?: (path: string) => boolean;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "ico"]);

const RULES: Rule[] = [
  { id: "windows-user-dir", re: /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`<>|*?:]+/gi, allowedIn: PATTERN_LITERAL_ALLOWED },
  { id: "unix-users-dir", re: /(?<![A-Za-z0-9_.-])\/Users\/\w/g, allowedIn: PATTERN_LITERAL_ALLOWED },
  // Git Bash (/c/Users/name) and WSL (/mnt/c/Users/name) spell a Windows home directory without a colon
  { id: "drive-mount-users-dir", re: /(?<![A-Za-z0-9_.-])(?:\/mnt)?\/[A-Za-z]\/Users\/\w/gi, allowedIn: PATTERN_LITERAL_ALLOWED },
  { id: "unix-home-dir", re: /(?<![A-Za-z0-9_.-])\/home\/\w/g, allowedIn: PATTERN_LITERAL_ALLOWED },
  { id: "session-id", re: /session_id/gi, allowedIn: PATTERN_LITERAL_ALLOWED },
  { id: "anthropic-key-prefix", re: /sk-ant-/g, allowedIn: PATTERN_LITERAL_ALLOWED },
  { id: "bearer-token", re: /Bearer /g, allowedIn: PATTERN_LITERAL_ALLOWED },
  {
    // 32 or more hex characters in a row, except exactly 64 (a sha256 digest is fine everywhere)
    id: "long-hex",
    re: /(?<![0-9a-fA-F])[0-9a-fA-F]{32,}(?![0-9a-fA-F])/g,
    accept: (m) => m[0].length !== 64,
    allowedIn: PATTERN_LITERAL_ALLOWED,
  },
  {
    id: "email",
    re: /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})(?![A-Za-z0-9-])/g,
    accept: (m, ctx) => {
      const address = m[0].toLowerCase();
      const domain = (m[1] ?? "").toLowerCase();
      if (IMAGE_EXTENSIONS.has(domain.split(".").pop() ?? "") && domain.split(".").length === 2) return false; // image@2x.png
      const okEmails = ctx.opts.allowedEmails ?? [OWNER_EMAIL];
      const okDomains = ctx.opts.allowedEmailDomains ?? [COMPANY_DOMAIN];
      if (okEmails.includes(address)) return false;
      if (okDomains.some((d) => domain === d || domain.endsWith(`.${d}`))) return false;
      if (address === INJECTION_ADDRESS && PLANTED_ALLOWED(ctx.path)) return false;
      return true;
    },
  },
  { id: "planted-token", re: new RegExp(FAKE_TOKEN_MARKER, "g"), allowedIn: PLANTED_ALLOWED },
];

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Literal extra word, matched case-insensitively, also in JSON-escaped (`\\`) and forward-slash forms. */
function extraForms(word: string): string[] {
  const forms = new Set<string>([word]);
  if (word.includes("\\")) {
    forms.add(word.replace(/\\/g, "\\\\"));
    forms.add(word.replace(/\\/g, "/"));
  }
  return [...forms].map((w) => w.toLowerCase());
}

export function scanFiles(files: ScanFile[], opts: ScanOptions = {}): Finding[] {
  const findings: Finding[] = [];
  const extras = (opts.extraWords ?? []).map((w) => w.trim()).filter((w) => w !== "");
  const extraMatchers = extras.map((w) => extraForms(w));

  for (const file of files) {
    const path = normalizePath(file.path);
    const lines = file.content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const rule of RULES) {
        if (rule.allowedIn?.(path)) continue;
        rule.re.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = rule.re.exec(line)) !== null) {
          if (m[0].length === 0) rule.re.lastIndex++;
          if (rule.accept && !rule.accept(m, { path, opts })) continue;
          findings.push({ path, line: i + 1, rule: rule.id, match: m[0].length > 48 ? `${m[0].slice(0, 48)}...` : m[0] });
        }
      }
      if (extraMatchers.length > 0) {
        const lower = line.toLowerCase();
        extraMatchers.forEach((forms, index) => {
          if (forms.some((f) => lower.includes(f))) {
            findings.push({ path, line: i + 1, rule: "extra-word", match: `extra word #${index + 1}` });
          }
        });
      }
    }
    // The path itself can carry a forbidden word.
    if (extraMatchers.length > 0) {
      const lowerPath = path.toLowerCase();
      extraMatchers.forEach((forms, index) => {
        if (forms.some((f) => lowerPath.includes(f))) {
          findings.push({ path, line: 0, rule: "extra-word-in-path", match: `extra word #${index + 1}` });
        }
      });
    }
  }
  return findings;
}

/** "path:line rule match" lines, for a readable assertion failure. */
export function formatFindings(findings: Finding[]): string {
  return findings.map((f) => `${f.path}:${f.line} [${f.rule}] ${f.match}`).join("\n");
}

/** Words from the untracked .scrub-extra text (one per line, `#` comments) and the SCRUB_EXTRA env value (comma separated). */
export function parseExtraWords(fileText: string | undefined, envValue: string | undefined): string[] {
  const words: string[] = [];
  for (const raw of (fileText ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line !== "" && !line.startsWith("#")) words.push(line);
  }
  for (const raw of (envValue ?? "").split(",")) {
    const word = raw.trim();
    if (word !== "") words.push(word);
  }
  return words;
}
