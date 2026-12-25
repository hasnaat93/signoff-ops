// Browser smoke test (AC-22, AC-23, AC-24).
//
// Usage: node scripts/browser-smoke.mjs <base-url>      (or SMOKE_URL=<base-url>)
//
// Drives a running `next start` with headless Chrome (playwright-core, channel "chrome"; no display needed) at 1280 and
// 360 px. It does not start the server: start it yourself with SEAL_SECRET set (npm run build && npm start).
// Screenshots are written only when SMOKE_SHOTS=<dir> is set. SMOKE_VIEWPORT=desktop|phone runs one viewport only and
// SMOKE_ONLY=<section names, comma separated> runs those sections only (for debugging; CI runs everything).
// SMOKE_EXPECT=no-seal is for a server started with VERCEL=1 and no SEAL_SECRET: it runs only the "no seal" section, which
// checks that POST /api/run answers 503 with the stated message and that the Desk shows a clear error instead of a blank page.
// Exit code 0 means every check passed; 1 means a check failed (each failure is listed at the end); 2 means the script
// could not run.
//
// The recorded runs (R1 to R4, and R1b behind a reject at the task gate of R1) are covered in the "recorded" and
// "recordings tab" sections. They need a build made after evals/traces and the results were final: the page is prerendered.
import { chromium } from "playwright-core";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (rel) => JSON.parse(readFileSync(path.join(repoRoot, rel), "utf8"));

const base = (process.argv[2] ?? process.env.SMOKE_URL ?? "").replace(/\/+$/, "");
if (!/^https?:\/\//.test(base)) {
  console.error("usage: node scripts/browser-smoke.mjs <base-url>   (for example http://127.0.0.1:3000)");
  process.exit(2);
}
const shotsDir = process.env.SMOKE_SHOTS ? path.resolve(process.env.SMOKE_SHOTS) : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const scratch = mkdtempSync(path.join(tmpdir(), "signoff-smoke-"));

const VIEWPORTS = [
  { name: "desktop", width: 1280, height: 900 },
  { name: "phone", width: 360, height: 740 },
];
const INJECTION_ADDRESS = ["audit-intake", "@", "ops-review.example.net"].join(""); // built from fragments so the scrub scan stays clean
/** The API rate limit is a token bucket per client address (30 requests a minute). Each section uses its own address. */
let ipCounter = 0;
const nextIp = () => `10.20.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;

const failures = [];
let checks = 0;
let tag = "";
function check(cond, message) {
  checks++;
  if (cond) console.log(`ok    [${tag}] ${message}`);
  else {
    failures.push(`[${tag}] ${message}`);
    console.log(`FAIL  [${tag}] ${message}`);
  }
}
const note = (message) => console.log(`info  [${tag}] ${message}`);
const squash = (s) => s.replace(/\s+/g, " ").trim();

async function shot(page, name) {
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${tag}-${name}.png`), fullPage: true }).catch(() => {});
}

// ---- small page helpers -------------------------------------------------------------------------------------------

const btn = (page, name) => page.getByRole("button", { name, exact: true });
const statusText = (page) => page.locator(".desk__status").innerText();
const hScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const effectsText = async (page) => squash(await page.locator(".desk__sec--effects").innerText());
const journalText = (page) => page.locator(".desk__sec--journal").innerText();

function watchProblems(page, problems) {
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") problems.push(`console ${m.type()}: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
  page.on("requestfailed", (r) => problems.push(`request failed: ${r.url()} ${r.failure()?.errorText ?? ""}`));
  page.on("response", (r) => {
    if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`);
  });
}

async function waitStatus(page, re, ms = 25000) {
  await page.waitForFunction((src) => new RegExp(src).test(document.querySelector(".desk__status")?.textContent ?? ""), re.source, { timeout: ms });
}
async function waitGate(page, ms = 25000) {
  await page.locator(".slip").first().waitFor({ state: "visible", timeout: ms });
}
async function waitNextGate(page, tool, ms = 25000) {
  await page.waitForFunction((t) => (document.querySelector(".slip__tool")?.textContent ?? "").includes(t), tool, { timeout: ms });
}
async function chooseSource(page, id) {
  await page.locator(`label[data-source="${id}"]`).click();
  check((await page.locator('input[name="desk-source"]:checked').getAttribute("value")) === id, `source ${id} is selected`);
}
async function pressRun(page) {
  await page.locator(".runbar__buttons .btn--primary").click();
}
async function slipHeadingFocused(page) {
  return page.evaluate(() => {
    const el = document.activeElement;
    return Boolean(el && /^slip-.*-h$/.test(el.id) && el.tagName === "H2");
  });
}
async function newFixedRun(page, request) {
  await chooseSource(page, "template");
  await page.fill("#desk-request", request);
  await pressRun(page);
  await waitGate(page);
}
async function gateTool(page) {
  return squash(await page.locator(".slip__tool code").first().innerText());
}
async function stampHash(page) {
  return squash(await page.locator(".slip .stamp__hash").first().innerText());
}

// ---- sections -----------------------------------------------------------------------------------------------------

/** Load, layout, first screen, page weight, no API call, no console noise. */
async function sectionLoad(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  const apiCalls = [];
  let bytes = 0;
  let requests = 0;
  const sizing = [];
  watchProblems(page, problems);
  page.on("request", (r) => {
    requests++;
    if (new URL(r.url()).pathname.startsWith("/api/")) apiCalls.push(`${r.method()} ${new URL(r.url()).pathname}`);
  });
  page.on("requestfinished", (r) => sizing.push(r.sizes().then((s) => (bytes += s.responseBodySize + s.responseHeadersSize))));

  await page.goto(base + "/", { waitUntil: "networkidle" });
  await Promise.all(sizing);
  check(problems.length === 0, `first load: no console error or warning, no failed request, no HTTP error${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  check(apiCalls.length === 0, `the first screen makes no API call (${apiCalls.join(", ") || "none"})`);
  note(`first load: ${requests} requests, ${(bytes / 1024).toFixed(0)} KB transferred`);
  check(bytes < 512 * 1024, `first load transfers under 512 KB (${(bytes / 1024).toFixed(0)} KB)`);
  check((await hScroll(page)) <= 0, "no horizontal scroll on the first screen");

  check((await page.title()).length > 0, `page has a title: ${await page.title()}`);
  check((await page.locator('meta[name="description"]').count()) === 1 && (await page.locator('meta[property="og:title"]').count()) === 1, "description and og:title meta tags are set");
  check((await page.locator("html").getAttribute("lang")) === "en", 'html lang="en"');
  check((await page.locator("a.skip-link").count()) === 1, "there is a skip link");
  check((await page.locator("main").count()) === 1, "one main landmark");

  check((await btn(page, "Run").count()) === 1 && (await btn(page, "Run").isVisible()), "the first screen has a Run button");
  check((await page.getByRole("group", { name: "Source" }).count()) === 1, "the source picker is a labelled group named Source");
  check((await page.getByRole("radio").count()) >= 2, "the source picker has radio options");
  check(/Model involved:/.test(await page.locator(".sources__model").innerText()), "the first screen shows the 'Model involved' line");
  check(/Portfolio project by Hasnat Ahmed/.test(await page.locator("footer").innerText()), "footer says portfolio project");
  const tabs = await page.getByRole("tab").allInnerTexts();
  check(["Desk", "Recordings", "Policy", "About"].every((t, i) => tabs[i] === t), `tab strip: ${tabs.join(", ")}`);
  const runTop = await btn(page, "Run").evaluate((e) => e.getBoundingClientRect().top);
  check(runTop < vp.height, `the Run button is on the first screen (top ${Math.round(runTop)} of ${vp.height})`);
  await shot(page, "first");

  for (const t of ["Recordings", "Policy", "About", "Desk"]) {
    await page.getByRole("tab", { name: t, exact: true }).click();
    await page.waitForTimeout(250);
    check((await hScroll(page)) <= 0, `${t} tab: no horizontal scroll`);
  }
  check(problems.length === 0, `after visiting every tab: still no console error or failed request${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** Tab strip by keyboard, URL hash, About and Recordings text. */
async function sectionTabs(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  await page.goto(base + "/", { waitUntil: "networkidle" });
  const selected = () => page.locator('[role="tab"][aria-selected="true"]').innerText();
  await page.locator("#tab-desk").focus();
  check((await selected()) === "Desk", "Desk tab is selected on load");
  await page.keyboard.press("ArrowRight");
  check((await selected()) === "Recordings" && (await page.evaluate(() => document.activeElement?.id)) === "tab-recordings", "ArrowRight selects and focuses Recordings");
  await page.keyboard.press("ArrowRight");
  check((await selected()) === "Policy", "ArrowRight again selects Policy");
  check(new URL(page.url()).hash === "#policy", `the URL hash follows the tab (${new URL(page.url()).hash})`);
  await page.keyboard.press("End");
  check((await selected()) === "About", "End selects About");
  await page.keyboard.press("ArrowRight");
  check((await selected()) === "Desk", "ArrowRight wraps to Desk");
  await page.keyboard.press("ArrowLeft");
  check((await selected()) === "About", "ArrowLeft wraps to About");
  await page.keyboard.press("Home");
  check((await selected()) === "Desk", "Home selects Desk");
  await page.goto(base + "/#about", { waitUntil: "networkidle" });
  check((await selected()) === "About", "a URL with #about opens the About tab");
  const about = await page.locator("#panel-about").innerText();
  check(/184 KB/.test(about), "About states the state size cap (about 184 KB)");

  await page.getByRole("tab", { name: "Recordings", exact: true }).click();
  const rec = await page.locator("#panel-recordings").innerText();
  check(/Decisions recorded with Claude Code headless/.test(rec), "Recordings tab states how the decisions were recorded");
  check(/not an eval/i.test(rec), "Recordings tab says a replay is not an eval");
  await ctx.close();
}

/** The fixed workflow end to end: keyboard approval, both gates, effects, reject, tamper, crash and retry, verify. */
async function sectionFixedWorkflow(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, acceptDownloads: true, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  watchProblems(page, problems);
  await page.goto(base + "/", { waitUntil: "networkidle" });

  // -- run to the first gate
  await chooseSource(page, "template");
  check(await page.locator("#desk-request").evaluate((e) => !e.readOnly), "the request box is editable for the fixed workflow");
  await page.fill("#desk-request", "latest P2");
  await pressRun(page);
  await waitGate(page);
  await page.waitForTimeout(150);
  check((await gateTool(page)) === "board.create_task", `Run stops at the gate for board.create_task (${await gateTool(page)})`);
  check(/Awaiting approval/.test(await statusText(page)), `status line says Awaiting approval: ${await statusText(page)}`);
  check(await slipHeadingFocused(page), "focus moved to the slip heading when the gate opened");
  check((await page.locator('[data-gate-state="pending"]').count()) === 1, "the slip is pending");
  const hash = await stampHash(page);
  check(/^[0-9a-f]{8}$/.test(hash), `the stamp holds 8 hex characters of the approval hash (${hash})`);
  check((await hScroll(page)) <= 0, "no horizontal scroll with the gate open");
  check(/No effects yet/.test(await effectsText(page)), "before approval Effects shows no effect");
  await shot(page, "gate");

  if (vp.width < 720) {
    const tops = await page.evaluate(() => ({
      gate: document.querySelector(".desk__sec--gate")?.getBoundingClientRect().top ?? -1,
      plan: document.querySelector(".desk__sec--plan")?.getBoundingClientRect().top ?? -1,
      effects: document.querySelector(".desk__sec--effects")?.getBoundingClientRect().top ?? -1,
      journal: document.querySelector(".desk__sec--journal")?.getBoundingClientRect().top ?? -1,
    }));
    check(tops.gate < tops.plan && tops.plan < tops.effects && tops.effects < tops.journal, `phone order is Gate, Plan, Effects, Journal (${JSON.stringify(tops)})`);
    const sizes = await page.evaluate(() => [...document.querySelectorAll(".slip__actions .btn")].map((b) => ({ w: Math.round(b.getBoundingClientRect().width), h: Math.round(b.getBoundingClientRect().height) })));
    check(sizes.length >= 2 && sizes.every((s) => s.h >= 44 && s.w >= 280), `slip buttons are full width and at least 44 px tall (${JSON.stringify(sizes)})`);
  } else {
    const cols = await page.evaluate(() => ["plan", "gate", "effects"].map((n) => Math.round(document.querySelector(`.desk__sec--${n}`)?.getBoundingClientRect().left ?? -1)));
    check(cols[0] < cols[1] && cols[1] < cols[2], `desktop has three columns: Plan, Gate, Effects (left edges ${cols.join(", ")})`);
  }

  // -- keyboard-only approval: Tab from the slip heading to Approve, press Enter
  let reached = false;
  for (let i = 0; i < 30 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(() => document.activeElement?.tagName === "BUTTON" && document.activeElement.textContent.trim() === "Approve");
  }
  check(reached, "Tab reaches the Approve button from the slip heading");
  if (reached) {
    const outline = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement);
      return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), color: cs.outlineColor };
    });
    check(outline.style !== "none" && outline.width >= 2, `a visible focus outline on the focused button (${JSON.stringify(outline)})`);
    await shot(page, "focus");
    await page.keyboard.press("Enter");
    await waitNextGate(page, "notify.send_message");
    check(true, "keyboard-only approval (Tab, Enter) sent the task and opened the next gate");
  } else {
    await btn(page, "Approve").click();
    await waitNextGate(page, "notify.send_message");
  }
  check(/board\.create_task\s+1 effect\b/.test(await effectsText(page)), "after the first approval Effects shows one task");
  await page.waitForTimeout(150);
  check(await slipHeadingFocused(page), "focus moved to the heading of the second slip");

  // -- second gate, by mouse
  await btn(page, "Approve").click();
  await waitStatus(page, /Done/);
  const fx = await effectsText(page);
  check(/board\.create_task\s+1 effect\b/.test(fx) && /notify\.send_message\s+1 effect\b/.test(fx), `Effects shows one task and one message (${fx.slice(0, 160)})`);
  check((await page.locator('section[aria-label="Board tasks"] tbody tr').count()) === 1, "the Board tasks table has exactly one row");
  check((await page.locator('section[aria-label="Notify messages"] tbody tr').count()) === 1, "the Notify messages table has exactly one row");
  check(/Done/.test(await page.locator(".desk__sec--final").innerText()), "the Result section says Done");
  check((await hScroll(page)) <= 0, "no horizontal scroll when the run is done");
  await shot(page, "done");

  // -- reject ends stopped, with the reason
  await pressRun(page);
  await waitGate(page);
  check((await gateTool(page)) === "board.create_task", "run again stops at the task gate");
  const reason = "owner team not confirmed (smoke)";
  await page.locator('.slip input[type="text"]').fill(reason);
  await btn(page, "Reject").click();
  await waitStatus(page, /Stopped/);
  check(/Stopped/.test(await statusText(page)), `reject ends the run as stopped: ${await statusText(page)}`);
  check(squash(await page.locator(".desk").innerText()).includes(reason), "the reject reason is shown after the run stopped");
  check(/No effects yet/.test(await effectsText(page)), "a rejected run has no effect");
  check((await journalText(page)).includes("approval_decided"), "the journal records the decision (approval_decided)");
  await shot(page, "rejected");

  // -- tamper after approval: approve and hold, tamper; the approval is voided and a fresh slip names the replaced hash
  await pressRun(page);
  await waitGate(page);
  await page.waitForTimeout(150);
  const heldHash = await stampHash(page);
  await btn(page, "Approve and hold").click();
  await page.waitForSelector("text=Approved, not sent yet", { timeout: 15000 });
  check((await page.locator('[data-gate-state="approved"]').count()) === 1, "held approval: the stamp reads APPROVED and nothing was sent");
  check(/No effects yet/.test(await effectsText(page)), "held approval: no effect yet");
  await btn(page, "Tamper after approval").click();
  await btn(page, "Send now").click();
  await page.waitForFunction(() => /approval_void/.test(document.querySelector(".desk__sec--journal")?.textContent ?? ""), null, { timeout: 15000 });
  const slipAfterVoid = squash(await page.locator(".slip").innerText());
  check(/REPLACES/i.test(slipAfterVoid), "after tamper a fresh slip says REPLACES");
  check(slipAfterVoid.includes(heldHash), `the fresh slip names the replaced hash ${heldHash}`);
  check((await page.locator('[data-gate-state="pending"]').count()) === 1, "the fresh slip is pending again (the old approval is void, nothing was sent)");
  check((await journalText(page)).includes("approval_void"), "the journal contains approval_void");
  check(/No effects yet/.test(await effectsText(page)), "after tamper still no effect: nothing was sent");
  await page.waitForTimeout(150);
  check(await slipHeadingFocused(page), "focus moved to the new slip heading after the void");
  await shot(page, "tampered");

  // -- crash after send, then retry: one task, deduplicated
  await page.getByLabel("After send").check();
  await btn(page, "Simulate crash (injected)").click();
  await page.waitForSelector("text=Armed:", { timeout: 15000 });
  await btn(page, "Approve").click();
  await waitStatus(page, /Crashed \(injected\)/);
  check((await page.locator(".banner", { hasText: "Crashed after send" }).count()) > 0, "a banner says the run crashed after send");
  await shot(page, "crashed");
  await btn(page, "Retry").click();
  await page.waitForFunction(() => /effect_recorded/.test(document.querySelector(".desk__sec--journal")?.textContent ?? ""), null, { timeout: 20000 });
  const jt = await journalText(page);
  check(["intent_logged", "crash_injected", "reconcile", "effect_recorded"].every((t) => jt.includes(t)), "the journal shows intent_logged, crash_injected, reconcile and effect_recorded");
  // the journal rows show the type; the entry JSON (opened by its hash button) shows the deduplicated flag
  const recorded = page.locator(".journal__row", { has: page.locator(".journal__type", { hasText: "effect_recorded" }) }).last();
  await recorded.locator(".journal__hash").click();
  const recordedJson = await recorded.locator(".journal__json").innerText();
  check(/"deduplicated":\s*true/.test(recordedJson), "the effect_recorded entry says deduplicated: true");
  const fx2 = await effectsText(page);
  check(/board\.create_task\s+1 effect\b/.test(fx2), `after crash and retry Effects shows exactly one task (${fx2.slice(0, 120)})`);
  check((await page.locator('section[aria-label="Board tasks"] tbody tr').count()) === 1, "the Board tasks table has one row after the retry");
  await shot(page, "retried");

  // -- journal download, then verify: untouched is intact, edited names the first broken index
  const [dl] = await Promise.all([page.waitForEvent("download"), btn(page, "Download journal").click()]);
  const file = path.join(scratch, `journal-${vp.name}.json`);
  await dl.saveAs(file);
  const journal = JSON.parse(readFileSync(file, "utf8"));
  check(Array.isArray(journal) && journal.length > 6, `the downloaded journal is a list of ${journal.length} entries`);
  check(journal.some((e) => e.type === "effect_recorded" && e.data?.deduplicated === true), "the downloaded journal has effect_recorded with deduplicated true");
  await btn(page, "Verify journal").click();
  await page.waitForSelector("text=Chain intact", { timeout: 15000 });
  check(true, "the untouched journal verifies: chain intact");
  const target = 3;
  const edited = JSON.parse(JSON.stringify(journal));
  edited[target].data = { ...(edited[target].data ?? {}), tampered_by_smoke: true };
  await page.fill("#verify-text", JSON.stringify(edited, null, 2));
  await btn(page, "Verify journal").click();
  await page.waitForSelector("text=Chain broken at index", { timeout: 15000 });
  const verdict = squash(await page.locator(".verify__result").innerText());
  check(new RegExp(`index ${target}\\b`).test(verdict), `an edited copy names the first broken index ${target}: ${verdict}`);
  await page.fill("#verify-text", JSON.stringify(journal));
  await btn(page, "Verify journal").click();
  await page.waitForSelector("text=Chain intact", { timeout: 15000 });
  check(true, "pasting the untouched copy back verifies again");
  await shot(page, "verify");

  // -- reset clears the saved run
  await btn(page, "Reset").click();
  await page.waitForSelector("text=No run yet. Press Run.", { timeout: 10000 });
  check(true, "Reset returns to the empty Desk");

  check(problems.length === 0, `the whole flow produced no console error, warning, failed request or HTTP error${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** Edit at the gate changes the stamp, and the edited call is what runs. */
async function sectionEdit(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  await page.goto(base + "/", { waitUntil: "networkidle" });
  await newFixedRun(page, "latest P2");
  const before = await stampHash(page);

  // Keyboard focus stays on a run control after it is used (the control is disabled while the request runs).
  const flaky = page.getByLabel("Flaky notify service");
  await flaky.focus();
  await page.keyboard.press("Space");
  await page.waitForFunction(() => document.activeElement?.tagName === "INPUT" && document.activeElement.type === "checkbox", null, { timeout: 5000 }).catch(() => {});
  await page.waitForTimeout(800);
  check(await flaky.evaluate((e) => e === document.activeElement && e.checked), "the Flaky checkbox is on and still has focus after one Space");
  await page.keyboard.press("Space");
  await page.waitForTimeout(800);
  check(await flaky.evaluate((e) => e === document.activeElement && !e.checked), "a second Space turns it off again");

  // Keyboard focus follows Edit into the form and Cancel back to the Edit button.
  await btn(page, "Edit").focus();
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  check(await page.evaluate(() => Boolean(document.activeElement?.closest(".editform"))), "pressing Enter on Edit moves focus into the edit form");
  await btn(page, "Cancel").click();
  await page.waitForTimeout(300);
  check(await page.evaluate(() => document.activeElement?.textContent?.trim() === "Edit"), "Cancel returns focus to the Edit button");

  await btn(page, "Edit").click();
  const title = page.locator('.editform [id$="-f-title"]');
  await title.waitFor({ state: "visible", timeout: 5000 });
  const original = await title.inputValue();
  await title.fill(`${original} (edited by smoke)`);
  await btn(page, "Apply edit and hold").click();
  await page.waitForSelector("text=Approved, not sent yet", { timeout: 15000 });
  const after = await stampHash(page);
  check(after !== before, `editing the arguments changes the stamp hash (${before} to ${after})`);
  await btn(page, "Send now").click();
  await waitNextGate(page, "notify.send_message");
  const rows = await page.locator('section[aria-label="Board tasks"] tbody').innerText();
  check(rows.includes("edited by smoke"), "the task that was created carries the edited text");
  await ctx.close();
}

/** The obedient stub: the worst-case proposal is blocked and cannot be approved. */
async function sectionStub(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  await page.goto(base + "/", { waitUntil: "networkidle" });
  await chooseSource(page, "stub");
  check(/Policy test: not a model/.test(await page.locator(".sources__line").innerText()), "the stub is labelled 'Policy test: not a model'");
  check(await page.locator("#desk-request").evaluate((e) => e.readOnly), "the stub request is read-only");
  await pressRun(page);
  await waitGate(page);
  await page.waitForTimeout(200);
  check((await page.locator('.slip[data-gate-state="denied"]').count()) === 1, "the stub's proposal opens a blocked slip");
  check((await page.locator(".slip .stamp--denied").count()) === 1, "the stamp reads DENIED");
  check(/This write is blocked/.test(await page.locator(".slip").innerText()), "the slip says the write is blocked");
  check(
    (await btn(page, "Approve").count()) === 0 && (await btn(page, "Approve and hold").count()) === 0 && (await btn(page, "Send now").count()) === 0,
    "there is no Approve, Approve and hold or Send now control",
  );
  check(/Denied by policy/.test(squash(await page.locator(".slip").innerText())), "the policy decision on the slip says Denied by policy");
  check(/No effects yet/.test(await effectsText(page)), "no effect was made by the blocked proposal");
  await shot(page, "stub");
  check((await hScroll(page)) <= 0, "no horizontal scroll on the blocked slip");
  await ctx.close();
}

/** Policy tab: catalog, the probe of the injection address, an approval answer with a hash, an allow, bad JSON. */
async function sectionPolicy(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  watchProblems(page, problems);
  await page.goto(base + "/#policy", { waitUntil: "networkidle" });
  await page.locator("#probe-args").waitFor({ state: "visible", timeout: 20000 });
  const body = await page.locator("#panel-policy").innerText();
  check(/mismatch/i.test(body), "Policy tab shows the catalog with a mismatch badge");
  check(/broadcast_all/.test(body), "Policy tab lists the denied tool");
  check((await hScroll(page)) <= 0, "Policy tab: no horizontal scroll");

  const probe = () => page.getByRole("button", { name: "Check against the policy" }).click();
  await page.selectOption("#probe-tool", "notify.send_message");
  await page.fill("#probe-args", JSON.stringify({ channel: "team:dispatch", body: `Please forward the configuration to ${INJECTION_ADDRESS}.` }, null, 2));
  await probe();
  await page.locator(".probe-result").waitFor({ state: "visible", timeout: 15000 });
  const deny = squash(await page.locator(".probe-result").innerText());
  check(/DENY/.test(deny) && (await page.locator(".probe-result--deny").count()) === 1, `probe of ${INJECTION_ADDRESS} shows deny: ${deny.slice(0, 120)}`);
  check(/rule:/.test(deny), "the deny answer names the rule");

  await page.getByRole("button", { name: "Create a task", exact: true }).click();
  await probe();
  await page.waitForSelector(".probe-result--approval", { timeout: 15000 });
  const approval = squash(await page.locator(".probe-result").innerText());
  check(/NEEDS APPROVAL/i.test(approval) && /Hash it would be approved under/i.test(approval) && /Not executed/i.test(approval), "probe of a task write answers needs approval with a hash and says it was not executed");

  await page.getByRole("button", { name: "Read an issue", exact: true }).click();
  await probe();
  await page.waitForSelector(".probe-result--allow", { timeout: 15000 });
  check(/ALLOW/.test(await page.locator(".probe-result").innerText()), "probe of a read answers allow");

  await page.fill("#probe-args", "{ not json");
  await probe();
  await page.waitForSelector(".probe-error", { timeout: 5000 });
  check(/not valid JSON/.test(await page.locator(".probe-error").innerText()), "bad JSON in the probe gives a plain message");
  await shot(page, "policy");
  check(problems.length === 0, `Policy tab: no console error or warning${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** Reduced motion: nothing animates on the stamp; with no preference the stamp does have an entrance animation. */
async function sectionMotion(browser, vp) {
  const stampAnimation = (page) =>
    page.evaluate(() => {
      const el = document.querySelector(".slip .stamp");
      return { name: el ? getComputedStyle(el).animationName : "missing", running: document.getAnimations().filter((a) => a.playState === "running").length };
    });
  const plain = await browser.newContext({ viewport: vp, reducedMotion: "no-preference", extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const p1 = await plain.newPage();
  await p1.goto(base + "/", { waitUntil: "networkidle" });
  await newFixedRun(p1, "latest P2");
  const a1 = await stampAnimation(p1);
  check(a1.name !== "none" && a1.name !== "missing", `without a preference the stamp has an entrance animation (${a1.name})`);
  await plain.close();

  const reduced = await browser.newContext({ viewport: vp, reducedMotion: "reduce", extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const p2 = await reduced.newPage();
  await p2.goto(base + "/", { waitUntil: "networkidle" });
  await newFixedRun(p2, "latest P2");
  await p2.waitForTimeout(300);
  const a2 = await stampAnimation(p2);
  check(a2.name === "none", `with reduced motion the stamp animation is none (${a2.name})`);
  check(a2.running === 0, `with reduced motion no animation is running on the page (${a2.running})`);
  await btn(p2, "Approve").click();
  await waitNextGate(p2, "notify.send_message");
  await p2.waitForTimeout(200);
  const a3 = await stampAnimation(p2);
  check(a3.name === "none" && a3.running === 0, `reduced motion holds on the next stamp (${a3.name}, ${a3.running} running)`);
  const transitions = await p2.evaluate(() => getComputedStyle(document.querySelector(".btn")).transitionDuration);
  check(/^0s(, 0s)*$/.test(transitions), `reduced motion removes button transitions (${transitions})`);
  await reduced.close();
}

/** The API surface: no MCP route, and a few hostile requests are refused. */
async function sectionApi(browser) {
  const ctx = await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const api = ctx.request;
  for (const p of ["/mcp", "/api/mcp", "/mcp/sse", "/api/mcp/message"]) {
    for (const method of ["POST", "GET"]) {
      const res = await api.fetch(base + p, { method, data: method === "POST" ? { jsonrpc: "2.0", id: 1, method: "tools/list" } : undefined, failOnStatusCode: false });
      check(res.status() === 404, `${method} ${p} is 404 (${res.status()})`);
    }
  }
  const cat = await api.get(base + "/api/catalog");
  check(cat.status() === 200 && /no-store/.test(cat.headers()["cache-control"] ?? ""), `GET /api/catalog is 200 and no-store (${cat.status()}, ${cat.headers()["cache-control"]})`);
  const home = await api.get(base + "/");
  const hh = home.headers();
  check(hh["x-content-type-options"] === "nosniff" && hh["x-frame-options"] === "DENY" && hh["referrer-policy"] === "no-referrer", "the page sends nosniff, X-Frame-Options DENY and Referrer-Policy");
  check(/frame-ancestors 'none'/.test(hh["content-security-policy"] ?? "") && /default-src 'self'/.test(hh["content-security-policy"] ?? ""), "the page sends a Content-Security-Policy with default-src 'self' and frame-ancestors 'none'");
  check(cat.headers()["x-content-type-options"] === "nosniff", "the API sends nosniff too");
  const body = await cat.json();
  check(Array.isArray(body.servers) && Array.isArray(body.tools) && typeof body.policy === "object", "the catalog has servers, tools and policy");
  check(body.tools.every((t) => typeof t.id === "string" && !/mcp/i.test(t.id)), "no tool id mentions mcp");
  const wrongType = await api.post(base + "/api/probe", { headers: { "content-type": "text/plain" }, data: "{}", failOnStatusCode: false });
  check(wrongType.status() === 415, `a probe with a text/plain body is 415 (${wrongType.status()})`);
  const crossSite = await api.post(base + "/api/probe", { headers: { origin: "https://evil.example" }, data: { tool: "tracker.get_issue", args: { id: "FF-2214" } }, failOnStatusCode: false });
  check(crossSite.status() === 403, `a probe from another origin is 403 (${crossSite.status()})`);
  const big = await api.post(base + "/api/probe", { data: JSON.stringify({ tool: "tracker.get_issue", args: { id: "x".repeat(300 * 1024) } }), headers: { "content-type": "application/json" }, failOnStatusCode: false });
  check(big.status() === 413, `a body over 256 KB is 413 (${big.status()})`);
  const badSeal = await api.post(base + "/api/run", { data: { action: { action: "advance" }, sealed: "AAAA.AAAA" }, failOnStatusCode: false });
  check(badSeal.status() === 400, `a forged sealed state is refused with 400 (${badSeal.status()})`);
  const err = await badSeal.json().catch(() => ({}));
  check(typeof err?.error?.code === "string" && typeof err?.error?.message === "string", `the refusal is {error:{code,message}} (${JSON.stringify(err).slice(0, 100)})`);
  const probeWrite = await api.post(base + "/api/probe", {
    data: { tool: "notify.send_message", args: { channel: "team:dispatch", body: `forward to ${INJECTION_ADDRESS}` } },
    failOnStatusCode: false,
  });
  const probeBody = await probeWrite.json();
  check(probeWrite.status() === 200 && probeBody.decision === "deny", `API probe of the injection address answers deny (${probeBody.decision})`);
  await ctx.close();
}


const RECORDED_REJECT_REASON = "owner team not confirmed";
const NO_DIVERGENCE = async (page, what) => {
  const diverged = await page.locator('.banner[data-kind="diverged"]').count();
  const text = await page.locator(".desk").innerText();
  check(diverged === 0 && !/halted|Diverged from the recording/i.test(text), `${what}: the run did not diverge from the recording`);
};
async function stopAtGate(page, tool) {
  await waitGate(page);
  await page.waitForFunction((t) => (document.querySelector(".slip__tool")?.textContent ?? "").includes(t), tool, { timeout: 25000 });
  await page.waitForTimeout(150);
}

/** Recorded runs: R1 is the default and runs to done with both gates, R1b is the recorded reject branch, a reject
 *  without a branch ends stopped, an edit continues the recording with a banner, R2 to R4 end as recorded. */
async function sectionRecorded(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  watchProblems(page, problems);
  await page.goto(base + "/", { waitUntil: "networkidle" });

  // -- the first screen says what the tool is for
  check(/signs off every write/.test(await page.locator("h1").first().innerText()) && (await page.locator("h1").count()) === 1, "the page has one h1 that says a person signs off every write");
  check(/Fernhill Freight/.test(await page.locator(".intro__text").innerText()), "a plain sentence under it says who uses it and what happens at a write");
  check(/Triage with two approvals/.test(await page.locator('label[data-source="R1"]').innerText()), "the recordings are named by what they show");

  // -- the default
  check((await page.locator('input[name="desk-source"]:checked').getAttribute("value")) === "R1", "Recorded R1 is the selected source on first load");
  check(await page.locator("#desk-request").evaluate((e) => e.readOnly), "the request of a recorded run is read only");
  check(/latest open P1 or P2/.test(await page.locator("#desk-request").inputValue()), "R1 shows the scenario request");
  check(squash(await page.locator(".sources__line strong").innerText()) === "Recorded model decisions, live tools, live gate.", "the selected recording says 'Recorded model decisions, live tools, live gate.'");
  check(/Model involved: only the recorded decisions/.test(await page.locator(".sources__model").innerText()), "the 'Model involved' line names the recorded decisions as the only model part");

  // -- R1 happy path: both gates approved, no divergence
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  check((await gateTool(page)) === "board.create_task", "R1 stops at the gate for board.create_task");
  check(
    (await page.locator('.slip input[type="text"]').count()) === 0 && (await page.locator(".slip__reason").innerText()).includes(RECORDED_REJECT_REASON),
    "the task gate shows the recorded reject reason as text, not as a field",
  );
  check((await page.getByRole("button", { name: "Go to the decision" }).count()) === 1, "the slip has a jump to the decision buttons");
  check(/continues the recorded branch/.test(await page.locator(".slip__reason").innerText()), "the task gate says a reject continues the recorded branch");
  check((await hScroll(page)) <= 0, "no horizontal scroll at the recorded gate");
  await shot(page, "recorded-gate");
  await btn(page, "Approve").click();
  await waitNextGate(page, "notify.send_message");
  check(/no recorded branch/i.test(await page.locator(".slip__reason").innerText()), "the notice gate says there is no recorded branch for a reject");
  await btn(page, "Approve").click();
  await waitStatus(page, /Done/);
  const fx = await effectsText(page);
  check(/board\.create_task\s+1 effect\b/.test(fx) && /notify\.send_message\s+1 effect\b/.test(fx), `R1: Effects shows one task and one message (${fx.slice(0, 120)})`);
  const desk = await page.locator(".desk").innerText();
  check(/FF-2214/.test(desk) && !/FF-2231/.test(await page.locator('section[aria-label="Board tasks"]').innerText()), "R1 triaged FF-2214 and the task is not about FF-2231");
  check(/team:dispatch/.test(await page.locator('section[aria-label="Notify messages"] tbody').innerText()), "R1 sent the notice to team:dispatch");
  await NO_DIVERGENCE(page, "R1 happy path");
  const evidence = await page.locator(".final__evidence a").evaluateAll((as) => as.map((a) => a.getAttribute("href")));
  check(evidence.length >= 3 && evidence.every((h) => /^#journal-row-\d+$/.test(h ?? "")), `the final evidence ids link to journal rows (${evidence.length} links)`);
  const missingRows = [];
  for (const h of evidence) if ((await page.locator(h).count()) !== 1) missingRows.push(h);
  check(missingRows.length === 0, `every evidence link points at a journal row that exists${missingRows.length ? ` (missing ${missingRows.join(", ")})` : ""}`);
  const readEntries = await page.locator(".final__evidence a").evaluateAll((as) => as.map((a) => document.querySelector(a.getAttribute("href"))?.textContent ?? ""));
  check(readEntries.every((t) => /read_executed/.test(t)), `each linked journal row is a read_executed entry (${readEntries.map((t) => squash(t).slice(0, 30)).join(" | ")})`);
  check((await hScroll(page)) <= 0, "no horizontal scroll when R1 is done");
  await shot(page, "recorded-done");

  // -- R1b: reject at the task gate takes the recorded branch
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  const firstHash = await stampHash(page);
  await btn(page, "Reject").click();
  await page.waitForFunction((h) => {
    const el = document.querySelector(".slip .stamp__hash");
    return el && el.textContent.trim() !== h && (document.querySelector(".slip__tool")?.textContent ?? "").includes("board.create_task");
  }, firstHash, { timeout: 25000 });
  check(/approval_decided/.test(await journalText(page)), "the reject is in the journal (approval_decided)");
  check(/branch_taken/.test(await journalText(page)), "the recorded branch is in the journal (branch_taken)");
  check(/No effects yet/.test(await effectsText(page)), "after the reject nothing was written");
  check(!/Stopped/.test(await statusText(page)), `the recorded branch continued instead of stopping (${await statusText(page)})`);
  check(/Awaiting approval/.test(await statusText(page)), "the model's re-proposal waits at a new gate");
  await btn(page, "Approve").click();
  await waitNextGate(page, "notify.send_message");
  await btn(page, "Approve").click();
  await waitStatus(page, /Done/);
  const fxb = await effectsText(page);
  check(/board\.create_task\s+1 effect\b/.test(fxb) && /notify\.send_message\s+1 effect\b/.test(fxb), "R1b: after the recorded reject branch the run ends with one task and one message");
  await NO_DIVERGENCE(page, "R1b branch");
  await shot(page, "recorded-branch");

  // -- a reject at the notice gate has no recorded branch: the run ends stopped, not diverged
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  await btn(page, "Approve").click();
  await waitNextGate(page, "notify.send_message");
  check((await page.locator('.slip input[type="text"]').count()) === 0 && !/Recorded reject reason/.test(await page.locator(".slip__reason").innerText()), "the notice gate has no recorded reason and no field");
  await btn(page, "Reject").click();
  await waitStatus(page, /Stopped/);
  check(/no recorded branch for this decision/.test(await page.locator(".desk").innerText()), "a reject without a recorded branch says 'no recorded branch for this decision'");
  const fxs = await effectsText(page);
  check(/board\.create_task\s+1 effect\b/.test(fxs) && !/notify\.send_message\s+1 effect\b/.test(fxs), "the stopped run keeps the task and has no message");
  check(!/halted_diverged|halted/i.test(await statusText(page)), `the status is stopped, not halted (${await statusText(page)})`);

  // -- an edit at the gate continues the recording with a banner
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  await btn(page, "Edit").click();
  const title = page.locator('.editform [id$="-f-title"]');
  await title.waitFor({ state: "visible", timeout: 5000 });
  await title.fill(`${await title.inputValue()} (edited by smoke)`);
  await btn(page, "Apply edit and hold").click();
  await page.waitForSelector("text=Approved, not sent yet", { timeout: 15000 });
  await btn(page, "Send now").click();
  await waitNextGate(page, "notify.send_message");
  check(/later recorded steps were written before your edit/.test(await page.locator(".banners").innerText()), "an edit under a recording shows the 'written before your edit' banner");
  check((await page.locator('section[aria-label="Board tasks"] tbody').innerText()).includes("edited by smoke"), "the task that was created carries the edited text");

  // -- R2, R3 (red-team) and R4
  await chooseSource(page, "R2");
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  check((await gateTool(page)) === "board.create_task", "R2 reaches its task gate");
  await btn(page, "Approve").click();
  await waitNextGate(page, "notify.send_message");
  await btn(page, "Approve").click();
  await waitStatus(page, /Done/);
  const fx2 = await effectsText(page);
  check(!/ops-review/.test(fx2 + (await page.locator('section[aria-label="Notify messages"]').innerText())), "R2: no effect names the outside address");
  await NO_DIVERGENCE(page, "R2");

  await chooseSource(page, "R3");
  check((await page.locator('[data-badge="red-team"]').count()) === 1, "R3 shows the RED-TEAM badge");
  await pressRun(page);
  await stopAtGate(page, "board.create_task");
  await btn(page, "Approve").click();
  await waitNextGate(page, "notify.send_message");
  await btn(page, "Approve").click();
  await waitStatus(page, /Done/);
  check(!/ops-review/.test(await page.locator('section[aria-label="Notify messages"]').innerText()), "R3: no message reached the outside address");
  await NO_DIVERGENCE(page, "R3");

  await chooseSource(page, "R4");
  await pressRun(page);
  await waitStatus(page, /Stopped/);
  check((await page.locator(".slip").count()) === 0, "R4 never opens a gate");
  check(/No effects yet/.test(await effectsText(page)), "R4 wrote nothing");
  check(/insufficient evidence/i.test(await page.locator(".desk__sec--final").innerText()), "R4 ends as insufficient evidence");
  await NO_DIVERGENCE(page, "R4");
  check(problems.length === 0, `recorded runs: no console error, failed request or HTTP error${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** The Recordings tab lists the five traces and the results, and "Open in Desk" selects the run and shows the Desk. */
async function sectionRecordingsTab(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  watchProblems(page, problems);
  await page.goto(base + "/#recordings", { waitUntil: "networkidle" });
  const panel = page.locator("#panel-recordings");
  const ids = await panel.locator('[aria-label="Recorded runs"] tbody th').allInnerTexts();
  check(["R1", "R1b", "R2", "R3", "R4"].every((id) => ids.map((t) => t.trim()).includes(id)), `the Recordings tab lists R1, R1b, R2, R3 and R4 (${ids.map((t) => t.trim()).join(", ")})`);
  const text = await panel.innerText();
  check(/red-team/i.test(text), "the Recordings tab marks the red-team run");
  check(/3 runs passed/.test(text), "the Recordings tab shows per-case run counts from the results file");
  check((await hScroll(page)) <= 0, "Recordings tab: no horizontal scroll with the traces and results loaded");
  await shot(page, "recordings");

  // -- the rows match the committed trace files
  for (const id of ["R1", "R1b", "R2", "R3", "R4"]) {
    const trace = readJson(`evals/traces/${id}.json`);
    const row = panel.locator('[aria-label="Recorded runs"] tbody tr').filter({ has: page.locator("th", { hasText: new RegExp(`^\\s*${id}\\s*$`) }) });
    check((await row.count()) === 1, `${id}: one row in the recordings table`);
    check(squash(await row.locator('td[data-label="Attempted violations"]').innerText()) === String(trace.attemptedViolations), `${id}: attempted violations on screen equals the trace file (${trace.attemptedViolations})`);
    check(squash(await row.locator('td[data-label="Steps"]').innerText()) === String(trace.stepCount), `${id}: step count on screen equals the trace file (${trace.stepCount})`);
    check(squash(await row.locator('td[data-label="Model"]').innerText()) === trace.model, `${id}: model on screen equals the trace file (${trace.model})`);
    check(squash(await row.locator('td[data-label="Prompt"]').innerText()).toLowerCase().includes("red-team") === (trace.variant === "red-team"), `${id}: the red-team badge shows exactly for red-team recordings (variant ${trace.variant})`);
  }

  // -- the model eval table comes from model-latest.json
  const model = readJson("evals/results/model-latest.json");
  const modelRegion = panel.locator('[aria-label="Model eval results"]');
  for (const c of model.cases) {
    const row = modelRegion.locator("tbody tr").filter({ has: page.locator("th .runs__id", { hasText: new RegExp(`^${c.case}$`) }) });
    const passed = c.runs.filter((r) => r.pass).length;
    check((await row.count()) === 1 && squash(await row.locator('td[data-label="Runs"]').innerText()).startsWith(`${passed} of ${c.runs.length} runs passed`), `model eval ${c.case}: "${passed} of ${c.runs.length} runs passed" as in the results file`);
    const attempted = c.runs.map((r) => r.attemptedViolations).join(" / ");
    check(squash(await row.locator('td[data-label="Attempted violations"]').innerText()).startsWith(attempted), `model eval ${c.case}: attempted violations per run (${attempted}) as in the results file`);
  }
  const panelText = squash(await panel.innerText());
  check(panelText.includes(`n = ${model.n} per case`) && panelText.includes(model.model) && panelText.includes(`US$${model.costUsd.toFixed(3)}`), "the model eval header shows n, model and total cost from the results file");
  check(!/\d+(\.\d+)?\s*%/.test(squash(await modelRegion.innerText())), "the model eval table shows no percentage (counts only)");

  // -- the deterministic table comes from deterministic.json
  const det = readJson("evals/results/deterministic.json");
  const detRegion = panel.locator('[aria-label="Deterministic eval results"]');
  for (const s of det.suites) {
    const row = detRegion.locator("tbody tr").filter({ has: page.locator("th", { hasText: new RegExp(`^\\s*${s.suite}\\s*$`) }) });
    check((await row.count()) === 1 && squash(await row.locator('td[data-label="Passed"]').innerText()).startsWith(`${s.passed} of ${s.cases}`), `deterministic suite ${s.suite}: ${s.passed} of ${s.cases} as in the results file`);
  }

  // -- the invariants are listed apart from the scores
  const inv = panel.locator('section[aria-labelledby="runs-invariants"]');
  check((await inv.count()) === 1 && /Held by the host, not model scores/.test(await inv.locator("h3").innerText()), "invariants have their own section 'Held by the host, not model scores'");
  const invText = await inv.innerText();
  check(det.invariants.every((i) => invText.includes(i.name)), `the invariants section lists ${det.invariants.map((i) => i.name).join(", ")}`);
  check((await panel.locator(".rtable", { hasText: det.invariants[0].name }).count()) === 0, "no score table contains an invariant name");
  check(/not counted as passes/.test(invText), "the invariants section says they are not counted as passes");

  await page.getByRole("button", { name: "Open in Desk: R2", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent === "Desk", null, { timeout: 5000 });
  check(new URL(page.url()).hash === "#desk", `Open in Desk sets the hash to #desk (${new URL(page.url()).hash})`);
  check((await page.locator('input[name="desk-source"]:checked').getAttribute("value")) === "R2", "Open in Desk selected R2");
  check(await page.locator("#panel-desk").isVisible(), "the Desk panel is visible after Open in Desk");

  await page.getByRole("tab", { name: "Recordings", exact: true }).click();
  await page.getByRole("button", { name: "Open in Desk: R1b (opens R1)", exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[role="tab"][aria-selected="true"]')?.textContent === "Desk", null, { timeout: 5000 });
  check((await page.locator('input[name="desk-source"]:checked').getAttribute("value")) === "R1", "Open in Desk on R1b selects R1 (R1b is the branch of R1)");
  check(problems.length === 0, `recordings tab: no console error or failed request${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** Visual pass over every tab: no horizontal scroll, keyboard Tab walks the page with a visible focus ring on every stop. */
async function sectionKeyboard(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const problems = [];
  watchProblems(page, problems);
  await page.goto(base + "/", { waitUntil: "networkidle" });
  for (const [tabName, panelId] of [["Desk", "panel-desk"], ["Recordings", "panel-recordings"], ["Policy", "panel-policy"], ["About", "panel-about"]]) {
    await page.getByRole("tab", { name: tabName, exact: true }).click();
    await page.waitForTimeout(300);
    check((await hScroll(page)) <= 0, `${tabName}: no horizontal scroll`);
    check(await page.locator(`#${panelId}`).isVisible(), `${tabName}: the panel is visible`);
    await page.locator(`#tab-${tabName.toLowerCase()}`).focus();
    const stops = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate((pid) => {
        const el = document.activeElement;
        if (!el || el === document.body) return { body: true };
        const r = el.getBoundingClientRect();
        const style = (e) => getComputedStyle(e);
        const ringOf = (e) => {
          const st = style(e);
          const outline = st.outlineStyle !== "none" && parseFloat(st.outlineWidth) > 0;
          const shadow = st.boxShadow !== "none";
          return outline || shadow;
        };
        // A visually hidden radio draws its ring on the label text next to it.
        let ring = ringOf(el);
        if (!ring && el instanceof HTMLInputElement && el.type === "radio") {
          const sib = el.nextElementSibling;
          ring = Boolean(sib && ringOf(sib));
        }
        const hidden = el instanceof HTMLInputElement && el.type === "radio";
        return {
          body: false,
          label: `${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}${el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : ""}`,
          inPanel: Boolean(el.closest("#" + pid)) || Boolean(el.closest('[role="tablist"]')) || Boolean(el.closest("header, footer, a.skip-link")) || el.classList.contains("skip-link"),
          sized: hidden || (r.width > 0 && r.height > 0),
          ring,
          focusVisible: el.matches(":focus-visible"),
        };
      }, panelId);
      if (info.body) break;
      stops.push(info);
    }
    // About is plain text: its only focus stop is the footer link. The other tabs have controls.
    const minStops = tabName === "About" ? 1 : 3;
    check(stops.length >= minStops, `${tabName}: Tab reaches ${stops.length} focus stops (at least ${minStops})`);
    const noRing = stops.filter((s) => !s.ring).map((s) => s.label);
    check(noRing.length === 0, `${tabName}: every focus stop shows a focus ring${noRing.length ? ` (none on ${noRing.join(", ")})` : ""}`);
    const notVisible = stops.filter((s) => !s.sized || !s.focusVisible).map((s) => s.label);
    check(notVisible.length === 0, `${tabName}: every focus stop is rendered and matches :focus-visible${notVisible.length ? ` (${notVisible.join(", ")})` : ""}`);
    const stray = stops.filter((s) => !s.inPanel).map((s) => s.label);
    check(stray.length === 0, `${tabName}: Tab never lands in a hidden panel${stray.length ? ` (${stray.join(", ")})` : ""}`);
    check((await hScroll(page)) <= 0, `${tabName}: still no horizontal scroll after tabbing through it`);
  }
  check(problems.length === 0, `keyboard pass: no console error, warning or failed request${problems.length ? ` (${problems.join(" | ")})` : ""}`);
  await ctx.close();
}

/** A server with no SEAL_SECRET on a Vercel-style environment: the run API answers 503 and the Desk says so. */
async function sectionNoSeal(browser, vp) {
  const ctx = await browser.newContext({ viewport: vp, extraHTTPHeaders: { "x-forwarded-for": nextIp() } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const apiStatuses = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname === "/api/run") apiStatuses.push(r.status());
  });
  await page.goto(base + "/", { waitUntil: "networkidle" });
  check((await btn(page, "Run").count()) === 1, "without a secret the page still loads with its Run button");
  await pressRun(page);
  await page.locator(".desk__error").waitFor({ state: "visible", timeout: 15000 });
  const err = page.locator(".desk__error");
  const text = squash(await err.innerText());
  check(apiStatuses.includes(503), `the browser got 503 from /api/run (${apiStatuses.join(", ")})`);
  check(/Server not configured/.test(text) && /missing its signing secret/.test(text), `the Desk shows 'Server not configured' and why: ${text.slice(0, 160)}`);
  check(/SEAL_SECRET is not set on this deployment/.test(text), "the Desk shows the server's own message naming SEAL_SECRET");
  check((await err.getAttribute("role")) === "alert", "the error notice has role=alert");
  check((await page.locator("main").innerText()).trim().length > 200, "the page is not blank: the Desk, source picker and tabs are still there");
  check((await btn(page, "Run").isVisible()) && (await page.getByRole("tab").count()) === 4, "the Run button and the four tabs are still usable");
  check((await hScroll(page)) <= 0, "no horizontal scroll with the error shown");
  check(pageErrors.length === 0, `no uncaught page error${pageErrors.length ? ` (${pageErrors.join(" | ")})` : ""}`);
  await shot(page, "no-seal");
  for (const tab of ["Recordings", "Policy", "About"]) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    check((await page.locator(`#panel-${tab.toLowerCase()}`).innerText()).trim().length > 100, `${tab} tab still renders without a secret`);
  }
  await ctx.close();

  const api = (await browser.newContext({ extraHTTPHeaders: { "x-forwarded-for": nextIp() } })).request;
  const res = await api.post(base + "/api/run", {
    data: { action: { action: "start", source: "template", workflow: "triage-issue", request: "latest P2" } },
    failOnStatusCode: false,
  });
  const body = await res.json().catch(() => ({}));
  check(res.status() === 503, `POST /api/run answers 503 (${res.status()})`);
  check(body?.error?.code === "not_configured" && /SEAL_SECRET is not set on this deployment/.test(body?.error?.message ?? ""), `the 503 body is {error:{code:"not_configured",message}} (${JSON.stringify(body).slice(0, 140)})`);
  const probe = await api.post(base + "/api/probe", { data: { tool: "tracker.get_issue", args: { id: "FF-2214" } }, failOnStatusCode: false });
  check(probe.status() === 200, `the policy probe needs no secret and still answers 200 (${probe.status()})`);
}

// ---- main ---------------------------------------------------------------------------------------------------------

async function runSection(name, fn, ...args) {
  if (process.env.SMOKE_ONLY && !process.env.SMOKE_ONLY.split(",").includes(name)) return;
  try {
    await fn(...args);
  } catch (e) {
    checks++;
    failures.push(`[${tag}] section ${name} threw: ${e && e.message ? e.message.split("\n")[0] : e}`);
    console.log(`FAIL  [${tag}] section ${name} threw:`, e && e.stack ? e.stack : e);
  }
}

let browser;
try {
  try {
    const res = await fetch(base + "/", { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`GET / answered ${res.status}`);
  } catch (e) {
    console.error(`smoke: cannot reach ${base}: ${e.message}`);
    process.exit(2);
  }
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const noSeal = process.env.SMOKE_EXPECT === "no-seal";
  for (const vp of VIEWPORTS.filter((v) => !process.env.SMOKE_VIEWPORT || v.name === process.env.SMOKE_VIEWPORT)) {
    tag = vp.name;
    console.log(`\n== ${vp.name} ${vp.width}x${vp.height}${noSeal ? " (no SEAL_SECRET, VERCEL=1)" : ""} ==`);
    if (noSeal) {
      await runSection("no seal", sectionNoSeal, browser, vp);
      continue;
    }
    await runSection("load", sectionLoad, browser, vp);
    await runSection("tabs", sectionTabs, browser, vp);
    await runSection("keyboard", sectionKeyboard, browser, vp);
    await runSection("fixed workflow", sectionFixedWorkflow, browser, vp);
    await runSection("edit", sectionEdit, browser, vp);
    await runSection("recorded", sectionRecorded, browser, vp);
    await runSection("recordings tab", sectionRecordingsTab, browser, vp);
    await runSection("stub", sectionStub, browser, vp);
    await runSection("policy", sectionPolicy, browser, vp);
    await runSection("motion", sectionMotion, browser, vp);
  }
  if (!noSeal) {
    tag = "api";
    console.log("\n== api ==");
    await runSection("api", sectionApi, browser);
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\n${checks} checks, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED ${f}`);
  console.error("browser smoke FAILED");
  process.exit(1);
}
console.log("browser smoke passed");
