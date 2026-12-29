#!/usr/bin/env node
// Run after a build, in a dedicated Node process. Only the built-in simulation
// can be recorded. There is deliberately no project or input file argument.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createActivityDemo } from "../dist/server/activityDemo.js";
import { CompanionEngine } from "../dist/server/engine.js";

async function record() {
  const demo = createActivityDemo();
  const clock = Date;
  // Give each step a stable place on the timeline even on a fast build host.
  let now = Date.UTC(2026, 0, 1, 12);
  let engine;
  try {
    globalThis.Date = class extends clock {
      static now() { return now; }
      constructor(...args) { super(...(args.length ? args : [now])); }
    };
    engine = new CompanionEngine({
      rootDir: demo.rootDir, port: 0, demoMode: true, cache: false, decisionCooldownMs: 0,
    });
    await engine.start();
    await demo.startLoop(engine);
    const frames = [];
    const { total } = engine.getState().activityDemo;
    for (let step = 1; step <= total; step++) {
      if (step > 1) {
        now += 9000;
        await demo.advance();
      }
      const state = structuredClone(engine.getState());
      assert.equal(state.activityDemo.step, step);
      assert(state.demoMode && !state.agentContextEnabled && !state.gitEnabled && !state.tracesEnabled);
      assert.equal(state.translator.mode, "rules");
      assert.equal(state.preview.baseUrl, null);
      const snippets = {};
      for (const node of state.blueprint.nodes) {
        for (const file of node.memberFiles ?? [node.filePath]) {
          const snippet = engine.readNodeSnippet(file);
          if (snippet) snippets[file] = snippet;
        }
      }
      const modes = { auto: state };
      for (const mode of new Set(["blueprint", "preview", ...state.availableModes])) {
        modes[mode] = structuredClone(await engine.applyControl({ action: "set_mode", mode }));
      }
      await engine.applyControl({ action: "set_auto" });
      frames.push({ at: now, modes, snippets });
    }
    // Files that already existed when the demo began carry the host filesystem's
    // modification time. Put only those files before the first simulated edit.
    const data = JSON.stringify(frames, function (key, value) {
      return key === "lastChangedAt" && this.changeCount === 0 ? frames[0].at - 60_000 : value;
    });
    assert(!data.includes(path.basename(demo.rootDir)), "Found a temporary path in the demo");
    assert(!/(?:\b[A-Za-z]:[\\\/]|\/Users\/|\/home\/|\/var\/tmp\/)/.test(data), "Found an absolute path in the demo");
    return data.replaceAll("<", "\\u003c");
  } finally {
    globalThis.Date = clock;
    try { await engine?.stop(); } finally { await demo.stop(); }
  }
}

const read = (file) => fs.readFileSync(new URL(file, import.meta.url), "utf8");
const index = read("../dist/client/index.html");
function asset(ext) {
  const files = [...index.matchAll(/(?:src|href)="\/(assets\/[\w-]+\.(js|css))"/g)].filter((m) => m[2] === ext);
  assert.equal(files.length, 1, "The offline demo needs one bundled " + ext + " file");
  return read("../dist/client/" + files[0][1]);
}
const escapeEnd = (script) => script.replace(/<\/script/gi, "<\\/script");
const notices = read("../LICENSE") + "\n\n" + read("../dist/THIRD_PARTY_NOTICES.txt");
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src 'none'; img-src data:; font-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Sideview · Open Day · Interactive simulation</title>
  <style>${asset("css")}</style>
</head>
<body>
  <div id="root"></div>
  <noscript>Turn on JavaScript to step through the simulated project.</noscript>
  <script id="recorded-states" type="application/json">${await record()}</script>
  <script>${escapeEnd(read("demo-playback.js"))}</script>
  <script type="module">${escapeEnd(asset("js"))}</script>
  <script id="license-notices" type="text/plain">${escapeEnd(notices)}</script>
</body>
</html>
`;

const dir = path.resolve("artifacts");
fs.mkdirSync(dir, { recursive: true });
assert(fs.lstatSync(dir).isDirectory(), "Expected an ordinary artifacts directory");
const output = path.join(dir, "sideview-open-day.html");
const temporary = output + "." + process.pid + ".tmp";
fs.writeFileSync(temporary, html, { flag: "wx" });
try {
  fs.renameSync(temporary, output);
} finally {
  fs.rmSync(temporary, { force: true });
}
console.log("Open the offline simulation in a browser at", output);
