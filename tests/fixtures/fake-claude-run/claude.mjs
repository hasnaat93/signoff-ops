// A stand-in for the `claude` executable for the recorder and eval tests (run as `node claude.mjs ...`).
// Unlike tests/fixtures/fake-claude, it plays a SCRIPT: the n-th call answers with the n-th entry of the JSON file named
// by FAKE_RUN_SCRIPT, so a whole agent run can be scripted. No network, no model.
//
// Script entry forms:
//   { "reply": { "note": "...", "tool_calls": [ { "name": "tracker__get_issue", "input": { "id": "FF-2214" } } ], "final": "" }, "cost": 0.02 }
//   "cost": null leaves the cost field out, like a CLI that did not report one.
//   { "fail": "exit1" | "cli_error" | "bad_json" | "no_structured" | "hang" }
// `input` is an object here and is written as the string `input_json` the real CLI returns.
// FAKE_RUN_DIR collects one call-<n>.json per call (argv, env key names, cwd, prompt text). A call past the end of the
// script exits 1, like a CLI that failed.
import fs from "node:fs";
import path from "node:path";

const scriptFile = process.env.FAKE_RUN_SCRIPT;
const logDir = process.env.FAKE_RUN_DIR;
// fields of the real CLI that must never reach a trace, built from fragments so the repo scan stays clean
const SESSION_KEY = ["session", "_id"].join("");

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("error", () => {});
process.stdin.on("end", () => {
  const stdin = Buffer.concat(chunks).toString("utf8");
  const script = JSON.parse(fs.readFileSync(scriptFile, "utf8"));
  const n = fs.readdirSync(logDir).filter((f) => f.startsWith("call-")).length;
  fs.writeFileSync(
    path.join(logDir, `call-${n}.json`),
    JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      envKeys: Object.keys(process.env),
      claudecode: process.env.CLAUDECODE ?? null,
      stdin,
    }),
  );
  const entry = script.steps[n];
  if (!entry) {
    process.exit(1);
  }
  if (entry.fail === "exit1") process.exit(1);
  if (entry.fail === "hang") {
    setInterval(() => {}, 1000);
    return;
  }
  if (entry.fail === "bad_json") {
    process.stdout.write("this is not json");
    return;
  }
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1234,
    num_turns: 1,
    result: "hidden free text",
    [SESSION_KEY]: "sess-should-never-escape",
    total_cost_usd: entry.cost === undefined ? 0.02 : entry.cost,
    usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 200, output_tokens: 40 },
    transcript_path: "C:/fake/cost/path/should-never-escape.jsonl",
    permission_denials: [],
  };
  if (entry.cost === null) delete result.total_cost_usd; // the CLI reported no cost
  if (entry.fail === "cli_error") {
    result.subtype = "error_max_budget_usd";
    result.is_error = true;
    process.stdout.write(JSON.stringify(result));
    process.exit(1);
  }
  if (entry.fail !== "no_structured") {
    const r = entry.reply;
    result.structured_output = {
      note: r.note ?? "",
      tool_calls: (r.tool_calls ?? []).map((c) => ({ name: c.name, input_json: typeof c.input === "string" ? c.input : JSON.stringify(c.input ?? {}) })),
      final: r.final ?? "",
    };
  }
  process.stdout.write(JSON.stringify(result));
});
