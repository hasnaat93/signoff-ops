// Starts `next start` on a free local port with a throwaway SEAL_SECRET, runs scripts/browser-smoke.mjs against it, and
// stops the server it started (by its own process id, with its children). Run `npm run build` first.
//
// Usage: node scripts/smoke-run.mjs        (SMOKE_VIEWPORT and SMOKE_SHOTS are passed through to the smoke script)
// Exit code: the smoke script's, or 2 when the server did not come up.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function stop(child) {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}

const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const nextBin = path.join(root, "node_modules", "next", "dist", "bin", "next");
// A throwaway secret for this one server: not stored anywhere, not reused.
const env = { ...process.env, SEAL_SECRET: randomBytes(24).toString("hex"), NEXT_TELEMETRY_DISABLED: "1" };
const server = spawn(process.execPath, [nextBin, "start", "-p", String(port), "-H", "127.0.0.1"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
const cleanup = () => stop(server);
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => process.exit(130));

let up = false;
for (let i = 0; i < 120 && server.exitCode === null; i++) {
  try {
    const res = await fetch(url + "/");
    if (res.ok) {
      up = true;
      break;
    }
  } catch {
    /* not listening yet */
  }
  await new Promise((r) => setTimeout(r, 500));
}
if (!up) {
  console.error(`next start did not answer on ${url}\n${log}`);
  cleanup();
  process.exit(2);
}

const smoke = spawn(process.execPath, [path.join(root, "scripts", "browser-smoke.mjs"), url], { cwd: root, env: process.env, stdio: "inherit" });
const code = await new Promise((resolve) => smoke.on("exit", (c) => resolve(c ?? 1)));
cleanup();
process.exit(code);
