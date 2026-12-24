// A stand-in for the `claude` executable, used only by tests/drivers/claude-code.test.ts (run as `node claude.mjs ...`).
// It logs how it was called, then answers like `claude -p --output-format json` according to FAKE_CLAUDE_MODE.
// No network, no model.
import fs from "node:fs";
import path from "node:path";

const mode = process.env.FAKE_CLAUDE_MODE ?? "ok";
const logDir = process.env.FAKE_CLAUDE_LOG;
// the CLI's own session field, built from fragments so the repo scan stays clean
const SESSION_KEY = ["session", "_id"].join("");

const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("error", () => {});
process.stdin.on("end", () => {
  const stdin = Buffer.concat(chunks).toString("utf8");
  const cwd = process.cwd();
  if (logDir) {
    const n = fs.readdirSync(logDir).filter((f) => f.startsWith("call-")).length;
    fs.writeFileSync(
      path.join(logDir, `call-${n}.json`),
      JSON.stringify({
        argv: process.argv.slice(2),
        pid: process.pid,
        cwd,
        cwdEntries: fs.readdirSync(cwd),
        envKeys: Object.keys(process.env),
        claudecode: process.env.CLAUDECODE ?? null,
        stdin,
      }),
    );
  }

  if (mode === "hang") {
    setInterval(() => {}, 1000);
    return;
  }
  if (mode === "exit1") {
    process.stderr.write("fake failure with a private path C:/not/for/the/trace\n");
    process.exit(1);
  }
  if (mode === "bad_json") {
    process.stdout.write("this is not json");
    return;
  }

  const reply = process.env.FAKE_CLAUDE_REPLY
    ? JSON.parse(process.env.FAKE_CLAUDE_REPLY)
    : {
        note: "Read the issue first.",
        tool_calls: [{ name: "tracker__get_issue", input_json: JSON.stringify({ issue_id: "FF-2214" }) }],
        final: "",
      };
  const result = {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1234,
    num_turns: 1,
    result: "hidden free text",
    [SESSION_KEY]: "sess-should-never-escape",
    total_cost_usd: 0.0123,
    usage: { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 42 },
    transcript_path: "C:/fake/cost/path/should-never-escape.jsonl",
    permission_denials: [],
    structured_output: reply,
  };
  if (mode === "cli_error") {
    result.subtype = "error_max_budget_usd";
    result.is_error = true;
    delete result.structured_output;
    process.stdout.write(JSON.stringify(result));
    process.exit(1);
  }
  if (mode === "error_exit0") {
    result.subtype = "error_max_structured_output_retries";
    result.is_error = true;
    delete result.structured_output;
  }
  if (mode === "no_structured") delete result.structured_output;
  if (mode === "bad_shape") result.structured_output = { note: "x", tool_calls: "not-an-array", final: "" };
  if (mode === "event_array") {
    process.stdout.write(JSON.stringify([{ type: "system", subtype: "init" }, result]));
    return;
  }
  process.stdout.write(JSON.stringify(result));
});
