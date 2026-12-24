/**
 * AC-24 (file tracing part): after `next build`, the files the hosted code reads at run time are part of each route's
 * traced file list, and the policy and the traces are in the server bundle. Reads `.next`, so it runs with
 * `npm run test:build` after `npm run build`, not in `npm test`.
 *
 * What is traced and what is bundled differ, and the test says which is which:
 * - Files read with `fs.readFileSync(path.join(process.cwd(), ...))` are listed in `route.js.nft.json`. These are
 *   `workflows/<name>/SKILL.md` and `steps.json` (src/engine/workflows.ts) and `evals/results/*.json` (src/results.ts).
 * - `policy/policy.json` and the recorded traces are imported with `import ... with { type: "json" }`. The bundler puts
 *   them into a server chunk, so they are NOT in the nft list. The test finds the policy text inside a chunk that the
 *   route loads.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const NEXT = join(ROOT, ".next");
const SERVER_APP = join(NEXT, "server", "app");

/** Normalises a path for comparison: absolute, forward slashes, lower case on case-insensitive systems. */
function norm(p: string): string {
  const abs = resolve(p).split(sep).join("/");
  return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

interface Nft {
  /** absolute, normalised path of every file the route needs */
  files: Set<string>;
  /** the same files, relative to the repository root, forward slashes */
  repoRelative: string[];
}

function readNft(routeDir: string): Nft {
  const file = join(SERVER_APP, routeDir, routeDir === "" ? "page.js.nft.json" : "route.js.nft.json");
  expect(existsSync(file), `${relative(ROOT, file)} exists (run \`npm run build\` first)`).toBe(true);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { files: string[] };
  const base = dirname(file);
  const abs = parsed.files.map((f) => resolve(base, f));
  return {
    files: new Set(abs.map(norm)),
    repoRelative: abs.map((a) => relative(ROOT, a).split(sep).join("/")),
  };
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const API_ROUTES = ["api/run", "api/catalog", "api/probe", "api/verify"] as const;

/** Every workflow folder in the repository: each one must ship with its two files. */
function workflowFiles(): string[] {
  const dir = join(ROOT, "workflows");
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!statSync(join(dir, name)).isDirectory()) continue;
    out.push(join(dir, name, "SKILL.md"), join(dir, name, "steps.json"));
  }
  return out;
}

/** Result files the page reads (src/results.ts) that already existed when the build ran. */
function resultFilesPresentAtBuild(): string[] {
  const builtAt = statSync(join(NEXT, "BUILD_ID")).mtimeMs;
  return ["deterministic.json", "model-latest.json"]
    .map((n) => join(ROOT, "evals", "results", n))
    .filter((f) => existsSync(f) && statSync(f).mtimeMs <= builtAt);
}

describe("the helpers", () => {
  it("AC-24: norm treats forward and back slashes and drive-letter case alike", () => {
    expect(norm(join(ROOT, "workflows", "a", "SKILL.md"))).toBe(norm(`${ROOT.split(sep).join("/")}/workflows/a/SKILL.md`));
  });
});

describe("AC-24: file tracing of the hosted routes", () => {
  it("there is a build to read (run `npm run build` first)", () => {
    expect(existsSync(join(NEXT, "BUILD_ID")), "no .next/BUILD_ID: run `npm run build` before `npm run test:build`").toBe(true);
  });

  it("the repository has at least one workflow with both files (so the check below is not empty)", () => {
    const files = workflowFiles();
    expect(files.length).toBeGreaterThanOrEqual(2);
    for (const f of files) expect(existsSync(f), f).toBe(true);
  });

  it("the run route lists every workflows/*/SKILL.md and steps.json", () => {
    const nft = readNft("api/run");
    for (const f of workflowFiles()) {
      expect(nft.files.has(norm(f)), `${relative(ROOT, f).split(sep).join("/")} is in api/run route.js.nft.json`).toBe(true);
    }
  });

  it("the page lists the result files it reads (those that existed at build time)", () => {
    const nft = readNft("");
    const present = resultFilesPresentAtBuild();
    expect(present.length, "evals/results/deterministic.json exists (run `npm run eval:det`, then build)").toBeGreaterThanOrEqual(1);
    for (const f of present) {
      expect(nft.files.has(norm(f)), `${relative(ROOT, f).split(sep).join("/")} is in page.js.nft.json`).toBe(true);
    }
  });

  it("the page is prerendered, so what it shows was fixed at build time", () => {
    expect(existsSync(join(SERVER_APP, "index.html"))).toBe(true);
  });

  it("no route traces a file from the repository other than workflows and result files", () => {
    // A stray fs path (for example one built from process.cwd() alone) makes the tracer pull in a whole folder,
    // and with it things that must never ship: .env files, .data/seal-secret, .git, docs, traces.
    const allowed = [/^workflows\/[^/]+\/(SKILL\.md|steps\.json)$/, /^evals\/results\/[^/]+\.json$/];
    for (const route of ["", ...API_ROUTES]) {
      const nft = readNft(route);
      const inRepo = nft.repoRelative.filter((p) => !p.startsWith("../") && !p.startsWith(".next/") && !p.startsWith("node_modules/"));
      const stray = inRepo.filter((p) => !allowed.some((re) => re.test(p)));
      expect(stray, `files traced for ${route === "" ? "/" : route} outside the allowed set`).toEqual([]);
    }
  });

  it("no route traces a secret or local-state file", () => {
    for (const route of ["", ...API_ROUTES]) {
      const nft = readNft(route);
      const bad = nft.repoRelative.filter((p) => /(^|\/)(\.env[^/]*|\.data(\/|$)|\.git(\/|$)|seal-secret|\.scrub-extra)/.test(p) && !p.endsWith(".env.example"));
      expect(bad, `secret-like files traced for ${route === "" ? "/" : route}`).toEqual([]);
    }
  });

  it("every file listed for the run route that lives in the repository exists", () => {
    const nft = readNft("api/run");
    for (const rel of nft.repoRelative.filter((p) => !p.startsWith("../") && !p.startsWith("node_modules/"))) {
      expect(existsSync(join(ROOT, rel)), rel).toBe(true);
    }
  });
});

describe("AC-24: JSON imports are bundled, not traced", () => {
  const policy = JSON.parse(readFileSync(join(ROOT, "policy", "policy.json"), "utf8")) as { freeText: { denyPattern: string }; secretDeny: string };
  // A distinctive string from the file. The bundler writes the JSON as a JS object literal, which spells a backslash
  // as two characters, exactly as the JSON file does; a JSON.parse("...") form would double them again.
  const needles = [policy.freeText.denyPattern, policy.secretDeny].flatMap((s) => [JSON.stringify(s).slice(1, -1), JSON.stringify(JSON.stringify(s)).slice(1, -1)]);

  function chunksWithPolicy(): string[] {
    const found: string[] = [];
    for (const f of walk(join(NEXT, "server", "chunks")).filter((p) => p.endsWith(".js"))) {
      const text = readFileSync(f, "utf8");
      if (needles.slice(0, 2).some((n) => text.includes(n)) && needles.slice(2).some((n) => text.includes(n))) found.push(f);
    }
    return found;
  }

  it("the policy text is inside a server chunk (so policy/policy.json need not be traced)", () => {
    expect(chunksWithPolicy().length).toBeGreaterThanOrEqual(1);
  });

  for (const route of ["api/run", "api/probe", "api/catalog"] as const) {
    it(`the ${route} route loads a chunk that holds the policy, or lists policy/policy.json`, () => {
      const nft = readNft(route);
      const listed = nft.files.has(norm(join(ROOT, "policy", "policy.json")));
      const viaChunk = chunksWithPolicy().some((c) => nft.files.has(norm(c)));
      expect(listed || viaChunk, `policy reachable from ${route}`).toBe(true);
    });
  }

  it("the build is not older than policy/policy.json (the bundler read the file at build time)", () => {
    const builtAt = statSync(join(NEXT, "BUILD_ID")).mtimeMs;
    const editedAt = statSync(join(ROOT, "policy", "policy.json")).mtimeMs;
    expect(editedAt, "policy/policy.json was edited after the build: run `npm run build` again").toBeLessThanOrEqual(builtAt);
  });
});

describe("AC-24: every server-side file read in the source is accounted for", () => {
  // Files under src/, app/ and components/ that call an fs read. A new entry here is a decision: is the file needed at
  // run time on the host, and if so is it traced? Add it to the list above (and to the nft check) or say why not.
  const KNOWN: Record<string, string> = {
    "src/engine/workflows.ts": "hosted: workflows/*/SKILL.md and steps.json, traced (checked above)",
    "src/results.ts": "hosted: evals/results/*.json for the prerendered page, traced (checked above)",
    "src/domain/seal.ts": "hosted only when SEAL_SECRET is unset and VERCEL is unset: reads .data/seal-secret, never traced",
    "src/host/mcp-host.ts": "local only: reads the ledger file a stdio notify server wrote (tests/local)",
    "src/servers/stdio/notify.ts": "local only: stdio entry point of the notify server",
  };
  const READ_CALL = /\b(readFileSync|readFile|readdirSync|readdir|createReadStream|openSync)\s*\(|\bfs\.promises\b|from "node:fs\/promises"/;

  function sourceFiles(): string[] {
    return ["src", "app", "components"].flatMap((d) => walk(join(ROOT, d))).filter((f) => /\.(ts|tsx|mjs|js)$/.test(f));
  }

  it("AC-24: the finder sees the known readers (so an empty result cannot pass)", () => {
    const hits = sourceFiles()
      .filter((f) => READ_CALL.test(readFileSync(f, "utf8")))
      .map((f) => relative(ROOT, f).split(sep).join("/"));
    for (const k of Object.keys(KNOWN)) expect(hits, k).toContain(k);
  });

  it("no other file in src/, app/ or components/ reads files", () => {
    const hits = sourceFiles()
      .filter((f) => READ_CALL.test(readFileSync(f, "utf8")))
      .map((f) => relative(ROOT, f).split(sep).join("/"))
      .filter((f) => !(f in KNOWN));
    expect(hits, "a new file reads from disk: decide whether the host needs it and extend this test").toEqual([]);
  });
});
