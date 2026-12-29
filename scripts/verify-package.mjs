#!/usr/bin/env node
// npm run verify:package -- artifacts/sideview-<version>.tgz [public-download-url]
// Install in a disposable consumer, with an empty npm configuration and a synthetic home.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = readJson(path.join(root, "package.json"));
const archive = path.resolve(process.argv[2] ?? "artifacts/sideview-" + pkg.version + ".tgz");
const source = process.argv[3] ?? archive;
const bytes = fs.readFileSync(archive);
const integrity = "sha512-" + createHash("sha512").update(bytes).digest("base64");
const sha256 = createHash("sha256").update(bytes).digest("hex");
const npm = process.env.npm_execpath;
assert(npm, "Use npm run verify:package to supply the current npm CLI.");
const files = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/);
const required = ["package.json", "README.md", "LICENSE", "CHANGELOG.md", "docs/privacy.md", "docs/plugins.md",
  "t3.example.json", "dist/client/index.html", "dist/THIRD_PARTY_NOTICES.txt"];
const expected = new Set(required.map((file) => "package/" + file));
function expectedModules(dir) {
  for (const entry of fs.readdirSync(path.join(root, "src", dir), { withFileTypes: true })) {
    const file = dir + "/" + entry.name;
    if (entry.isDirectory()) expectedModules(file);
    if (entry.isFile() && file.endsWith(".ts") && !file.endsWith(".d.ts")) {
      expected.add("package/dist/" + file.replace(/\.ts$/, ".js"));
    }
  }
}
expectedModules("server");
expectedModules("shared");
for (const file of files) {
  if (/^package\/dist\/client\/assets\/[\w-]+\.(js|css)$/.test(file)) continue;
  assert(expected.delete(file), "Unexpected or duplicate entry " + file);
}
assert.deepEqual([...expected], [], "Files missing from the release");
const temp = fs.realpathSync(os.tmpdir());
const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(temp, "sideview-consumer-")));
const consumer = path.join(sandbox, "consumer");
const home = path.join(sandbox, "home");
const project = path.join(sandbox, "shop");
const isolatedTmp = path.join(sandbox, "tmp");
const installed = path.join(consumer, "node_modules", pkg.name);
const cli = path.join(installed, pkg.bin.sideview);
const log = path.join(sandbox, "guard.log");
const guard = path.join(sandbox, "guard.mjs");
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|PROCESSOR_ARCHITECTURE|LANG)$/i.test(key)));
Object.assign(env, {
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMPDIR: isolatedTmp, TMP: isolatedTmp, TEMP: isolatedTmp,
  npm_config_userconfig: path.join(home, "user.npmrc"), npm_config_globalconfig: path.join(home, "global.npmrc"),
  npm_config_registry: "https://registry.npmjs.org/", npm_config_update_notifier: "false",
  npm_config_logs_max: "0", npm_config_audit: "false", npm_config_fund: "false",
  SIDEVIEW_TEST_GUARD: log,
});
const options = { cwd: consumer, env, windowsHide: true, encoding: "utf8", timeout: 180_000 };
const runNpm = (...args) => execFileSync(process.execPath, [npm, ...args], options);
const runShim = (...args) => process.platform === "win32"
  ? execFileSync(env.ComSpec ?? "cmd.exe", ["/d", "/c", "node_modules\\.bin\\sideview.cmd", ...args], options)
  : execFileSync("./node_modules/.bin/sideview", args, options);

async function serve(args, check, activityOnly = false) {
  // All runs are in the synthetic home. Trap even metadata access whenever
  // sessions should be off, including both demos and conflicting flags.
  const preload = activityOnly ? [] : ["--import", pathToFileURL(guard).href];
  const proc = spawn(process.execPath, [...preload, cli, ...args, "--port", "0"], {
    cwd: project, env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(proc, "exit");
  let output = "";
  let timer;
  try {
    const url = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out waiting for the installed CLI")), 15_000);
      proc.stdout.on("data", (chunk) => {
        output += chunk;
        const match = output.match(/live at (http:\/\/localhost:\d+)/);
        if (match) resolve(match[1]);
      });
      proc.once("error", reject);
      proc.once("exit", () => reject(new Error("Installed CLI stopped before serving")));
    });
    const res = await fetch(url + "/api/state");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const state = await res.json();
    assert.equal(state.agentContextEnabled, activityOnly);
    assert.equal(state.activityOnly, activityOnly);
    assert.equal(state.gitEnabled, false);
    assert.equal(state.tracesEnabled, false);
    assert.equal(state.translator.mode, "rules");
    assert(!JSON.stringify(state).includes("Synthetic session marker"));
    assert(!output.includes("Synthetic session marker"));
    assert.equal((await fetch(url + "/api/state", { headers: { Origin: "https://example.invalid" } })).status, 403);
    await check(url, state);
    assert(!fs.existsSync(log), "Session storage was accessed");
  } finally {
    clearTimeout(timer);
    proc.kill();
    await exit;
  }
}

async function checkActivityDemo(url, state) {
  const offline = url.startsWith("file:");
  if (!offline) {
    assert.equal(state.demoMode, true);
    assert.equal(state.preview.baseUrl, null);
    assert.equal(state.activityDemo.step, 1);
  }
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true });
  try {
    const page = await browser.newPage({ offline, viewport: { width: offline ? 320 : 420, height: 820 } });
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    if (offline) page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await page.route("**/*", (request) => {
      const target = request.request().url();
      if (offline ? target === url : new URL(target).origin === url) return request.continue();
      errors.push("Unexpected external request");
      return request.abort();
    });
    await page.goto(url);
    const feed = page.getByRole("complementary", { name: "Activity overview" });
    const controls = page.getByRole("region", { name: "Demo controls" });
    await page.getByText("Simulated demo", { exact: true }).waitFor();
    await feed.getByRole("heading", { name: "Updated “Visitor guide”" }).waitFor();
    for (const title of ["Updated “Room capacity”", "Updated the availability check", "A check needs attention", "The check finished cleanly"]) {
      await controls.getByRole("button", { name: "Next update" }).click();
      await feed.getByRole("heading", { name: title }).waitFor();
      if (offline && title === "Updated the availability check") {
        await page.getByRole("button", { name: /Registration screen/ }).click();
        await page.getByRole("button", { name: "View code" }).click();
        await page.locator(".code-peek code", { hasText: "function Registration" }).waitFor();
        await page.getByRole("button", { name: "Close details" }).click();
        for (const name of ["Map", "Preview", "Overview"]) {
          const tab = page.getByRole("button", { name, exact: true });
          await tab.click();
          await page.getByRole("button", { name, exact: true, pressed: true }).waitFor();
        }
      }
    }
    await controls.getByRole("button", { name: "Start again" }).click();
    await feed.getByRole("heading", { name: "Updated “Visitor guide”" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

async function checkShop(url, state) {
  assert.equal(state.demoStep.index, 1);
  assert.equal(state.activeMode, "data");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(7500);
    const errors = [];
    const origins = new Set([url, state.preview.baseUrl]);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (request) => {
      const origin = new URL(request.request().url()).origin;
      if (origins.has(origin)) return request.continue();
      errors.push("Unexpected request to " + origin);
      return request.abort();
    });
    await page.goto(url);
    const button = (name) => page.getByRole("button", { name, exact: true }).click();
    const next = (step) => button("Next demo step: " + step);
    await page.getByText("Simulated demo", { exact: true }).waitFor();
    await next("Check stock");
    await next("Connect search");
    await page.getByText("Search results", { exact: true }).click();
    await button("View code");
    await page.locator(".code-peek code", { hasText: "rankProducts" }).waitFor();
    await button("Close details");
    await next("Try the shop");
    const shop = page.frameLocator(".preview-iframe");
    await shop.getByText("3 results").waitFor();
    await shop.getByLabel("Search audio gear").fill("studio");
    await shop.getByText("1 result").waitFor();
    await next("Add suggestions");
    await page.getByText("Suggestions", { exact: true }).first().waitFor();
    await next("Compare times");
    await page.locator(".speed-big", { hasText: "34 ms" }).waitFor();
    await button("Start again");
    await page.getByRole("heading", { name: "Find headphones in stock" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

try {
  for (const dir of [consumer, home, project, isolatedTmp]) fs.mkdirSync(dir);
  const write = (base, file, data) => {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), data);
  };
  write(consumer, "package.json", '{"name":"example-consumer","private":true,"type":"module"}');
  write(project, "package.json", '{"name":"example-shop","private":true}');
  write(project, "src/search.ts", "export function search() { return 'sample'; }");
  write(project, ".cursor/plan.md", "Synthetic session marker");
  write(home, ".codex/sessions/sample.jsonl", JSON.stringify({ type: "session_meta", payload: { cwd: project } }) +
    "\n" + JSON.stringify({ type: "response_item", payload: { role: "user", content: "Synthetic session marker" } }) +
    "\n" + JSON.stringify({ type: "response_item", timestamp: new Date().toISOString(), payload: {
      type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "npm test Synthetic session marker" }),
    } }));
  write(home, "user.npmrc", "");
  write(home, "global.npmrc", "");
  fs.writeFileSync(guard, String.raw`import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
for (const name of ["readFileSync", "openSync", "statSync", "lstatSync", "existsSync", "readdirSync"]) {
  const original = fs[name];
  fs[name] = function (file, ...rest) {
    if (/[\\/]\.(?:claude|codex|opencode|cursor|local)(?:[\\/]|$)/i.test(String(file))) {
      fs.appendFileSync(process.env.SIDEVIEW_TEST_GUARD, name + "\n");
      throw new Error("Session path touched during opt-out");
    }
    return original.call(this, file, ...rest);
  };
}
syncBuiltinESMExports();`);
  runNpm("install", "--prefer-offline", "--save-exact", source);
  const lock = readJson(path.join(consumer, "package-lock.json"));
  assert.equal(lock.packages["node_modules/" + pkg.name].integrity, integrity);
  assert.equal(readJson(path.join(installed, "package.json")).version, pkg.version);
  const license = (dir) => fs.readFileSync(path.join(dir, "LICENSE"), "utf8").replace(/\r\n/g, "\n");
  assert.equal(license(installed), license(root));
  if (process.platform !== "win32") {
    const mode = execFileSync("tar", ["-tvzf", archive, "package/" + pkg.bin.sideview], options);
    assert.match(mode, /^-rwx/, "Release bin must be executable in the tarball");
  }
  assert(fs.readFileSync(cli, "utf8").startsWith("#!/usr/bin/env node\n"));
  assert.equal(runShim("--version").trim(), pkg.version);
  assert.match(runShim("--help"), /--no-agent-context/);
  assert.equal(JSON.parse(runShim("doctor", "--json")).ok, true);
  assert.match(runShim("init", "--dry-run"), /--strict-port/);
  assert(!fs.existsSync(path.join(consumer, ".t3")));
  console.log("Verified", pkg.name + "@" + pkg.version, files.length, "entries, SHA-256", sha256);
  await serve([], async (url, state) => {
    assert.equal(state.preview.baseUrl, null);
    assert.equal(state.preview.autoDetect, undefined);
    assert.equal(state.agentContext.source, "none");
    const edited = "export function search() { return 'updated'; }";
    write(project, "src/search.ts", edited);
    for (let attempt = 0; attempt < 50; attempt++) {
      const next = await (await fetch(url + "/api/state")).json();
      if (next.moments.length > state.moments.length) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail("A real save did not update the drawing");
  });
  await serve(["--no-agent-context", "--agent-context", "--agent-activity", "--no-cache"], async (_, state) => {
    assert.equal(state.cacheEnabled, false);
  });
  await serve(["--agent-activity", "--agent-context"], async (url, state) => {
    assert.equal(state.agentContext.prompt, null);
    assert.deepEqual(state.agentContext.focusFiles, []);
    assert.equal(state.agentContext.activity[0].task, "check");
    assert(!JSON.stringify(state).includes("npm test"));
    const response = await fetch(url + "/api/control", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "disable_agent_context" }),
    });
    const after = await response.json();
    assert.equal(after.agentContextEnabled, false);
    assert(!after.agentContext.activity);
  }, true);
  await serve(["--demo", "--agent-activity", "--git", "--traces", "--auto-preview"], checkActivityDemo);
  await serve(["--demo", "activity"], async (_url, state) => assert.equal(state.activityDemo.step, 1));
  await serve(["--demo", "shop", "--agent-context", "--git", "--traces", "--auto-preview"], checkShop);

  // Exercise the source-only exporter against the actual installed bundle.
  fs.cpSync(path.join(installed, "dist"), path.join(consumer, "dist"), { recursive: true });
  fs.copyFileSync(path.join(installed, "LICENSE"), path.join(consumer, "LICENSE"));
  for (const script of ["export-demo.mjs", "demo-playback.js"]) {
    write(consumer, "scripts/" + script, fs.readFileSync(path.join(root, "scripts", script)));
  }
  const offline = path.join(consumer, "artifacts", "sideview-open-day.html");
  function exportDemo() {
    execFileSync(process.execPath, ["--import", pathToFileURL(guard).href, "scripts/export-demo.mjs"], options);
    assert(!fs.existsSync(log), "Session storage was accessed during export");
    const html = fs.readFileSync(offline, "utf8");
    assert(!html.includes("Synthetic session marker"));
    assert(html.includes("connect-src 'none'") && html.includes("Sideview browser dependencies"));
    return html;
  }
  assert(exportDemo() === exportDemo(), "The same build should produce the same offline demo");
  await checkActivityDemo(pathToFileURL(offline).href);
  console.log("Passed CLI, doctor, init dry run, file watching, session controls, both demos and the offline HTML export.");
} finally {
  if (path.dirname(sandbox) === temp && path.basename(sandbox).startsWith("sideview-consumer-")) {
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 3 });
  }
}
