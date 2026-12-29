import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRepo, type FixtureRepo } from "./fixtures/builders.js";
import { AgentContextObserver, type ContextAdapter } from "../src/server/observers/agentContext.js";
import { CompanionEngine, type CompanionEngineOptions } from "../src/server/engine.js";
import { startSideviewServer } from "../src/server/server.js";
import { runDoctorCommand } from "../src/server/commands/doctor.js";
import { PlainEnglishTranslator } from "../src/server/brain/plainEnglish.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (cleanups.length) await cleanups.pop()!();
});

const FILE = "src/catalog.ts";
const SOURCE = "export function catalog() { return 'synthetic implementation'; }";
const TASK = "Filter the synthetic catalog by availability";
const HIDDEN = [".claude", ".opencode", ".cursor", ".codex", ".local/share/opencode", ".t3"];
function fixture() {
  const repo = createRepo("privacy", { [FILE]: SOURCE, "package.json": '{"name":"example-shop"}' });
  cleanups.push(repo.cleanup);
  return repo;
}
function makeEngine(repo: FixtureRepo, options: Partial<CompanionEngineOptions> = {}) {
  const engine = new CompanionEngine({ port: 0, rootDir: repo.rootDir, ...options });
  cleanups.push(() => engine.stop());
  return engine;
}

describe("project-only startup", () => {
  it.each([undefined, false])("never touches session storage, even during polling, goals or edits (enabled=%s)", async (enabled) => {
    const home = fixture();
    const repo = fixture();
    for (const dir of HIDDEN) {
      repo.write(dir + "/benchmarks/search.json", '{"name":"Hidden","value":123}');
      repo.write(dir + "/plan.md", TASK);
      home.write(dir + "/sessions/recent.jsonl", JSON.stringify({ prompt: TASK }));
    }
    const homeLookup = vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    const reads = [vi.spyOn(fs, "openSync"), vi.spyOn(fs, "readFileSync"), vi.spyOn(fs, "existsSync"),
      vi.spyOn(fs, "readdirSync"), vi.spyOn(fs, "lstatSync"), vi.spyOn(fs, "statSync")];
    const outbound = vi.fn().mockRejectedValue(new Error("No service should run"));
    vi.stubGlobal("fetch", outbound);
    vi.stubEnv("SIDEVIEW_AI_API_KEY", "synthetic-only");
    vi.stubEnv("SIDEVIEW_OLLAMA_MODEL", "example");
    const engine = makeEngine(repo, { enableAgentContext: enabled });
    await engine.start();
    const disconnect = engine.subscribe(() => {});
    await engine.applyControl({ action: "set_goal", goal: "Name the catalog" });
    expect(engine.getState().agentContext.source).toBe("manual");
    await engine.applyControl({ action: "set_goal", goal: null });
    await engine.handleFileBatch([repo.write(FILE, SOURCE + "\n"), repo.write(".cursor/plan.md", TASK)]);
    await engine["refreshObservers"](true);
    disconnect();
    expect(engine.getState()).toMatchObject({
      agentContextEnabled: false, agentContext: { source: "none", prompt: null, focusFiles: [] },
      gitEnabled: false, tracesEnabled: false, preview: { available: false, baseUrl: null },
      translator: { mode: "rules", hasApiKey: false },
    });
    expect(engine.readNodeSnippet(".cursor/plan.md")).toBeNull();
    expect(homeLookup).not.toHaveBeenCalled();
    const touched = reads.flatMap((spy) => spy.mock.calls.map(([file]) => String(file).replace(/\\/g, "/")));
    const privateDirs = [home, repo].flatMap(({ rootDir }) =>
      HIDDEN.map((dir) => path.join(rootDir, dir).replace(/\\/g, "/")));
    expect(touched.filter((name) => privateDirs.some((dir) => name === dir || name.startsWith(dir + "/")))).toEqual([]);
    expect(JSON.stringify(engine.getState())).not.toContain(TASK);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("does not call an injected adapter by default, even with a manual goal", () => {
    const read = vi.fn();
    const observer = new AgentContextObserver({ rootDir: fixture().rootDir, adapters: [{ name: "codex", read }] });
    observer.read(true);
    observer.setManualGoal("Test product search");
    observer.read(true);
    expect(read).not.toHaveBeenCalled();
  });

  it("can read a synthetic session only after opt-in and drops its goal, paths and replay on disable", async () => {
    const repo = fixture();
    const home = fixture();
    vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    home.write(".codex/sessions/2026/12/01/example.jsonl", [
      { type: "session_meta", payload: { cwd: repo.rootDir } },
      { type: "response_item", payload: { role: "user", content: TASK } },
      { type: "response_item", payload: { arguments: JSON.stringify({ path: FILE }) } },
    ].map((item) => JSON.stringify(item)).join("\n"));
    const engine = makeEngine(repo, { enableAgentContext: true });
    await engine.start();
    await engine.handleFileBatch([repo.write(FILE, SOURCE + "\n")]);
    expect(engine.getState()).toMatchObject({
      agentContextEnabled: true, agentContext: { source: "codex", prompt: TASK, focusFiles: [FILE] },
    });
    expect(engine.getState().moments.length).toBeGreaterThan(0);
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    const send = async (action: string) => (await fetch(server.url + "/api/control", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }),
    })).json();
    const read = vi.spyOn(fs, "openSync");
    expect(await send("disable_agent_context")).toMatchObject({
      agentContextEnabled: false, agentContext: { source: "none", prompt: null, focusFiles: [] }, moments: [],
    });
    await send("enable_agent_context");
    await engine["refreshObservers"](true);
    expect(engine.getState().agentContextEnabled).toBe(false);
    expect(JSON.stringify(engine.getState())).not.toContain(TASK);
    expect(read.mock.calls.filter(([file]) => String(file).includes(".jsonl"))).toEqual([]);
  });

  it("matches the session's project directory, even when the tail omits the header", () => {
    const home = fixture();
    const repo = fixture();
    vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    const observer = new AgentContextObserver({ rootDir: repo.rootDir, enabled: true });
    const file = ".codex/sessions/2026/12/01/session.jsonl";
    const write = (cwd: string, pad = "") => home.write(file, [
      { type: "session_meta", payload: { cwd } },
      { type: "reference", path: repo.rootDir, pad },
      { type: "response_item", payload: { role: "user", content: TASK } },
    ].map((item) => JSON.stringify(item)).join("\n"));
    write(repo.rootDir + "-other");
    home.write(".local/share/opencode/storage/session/another.json", JSON.stringify({
      directory: repo.rootDir + "-other", title: TASK, related: repo.rootDir,
    }));
    expect(observer.read().source).toBe("none");
    write(repo.rootDir, "x".repeat(72 * 1024));
    expect(observer.read(true)).toMatchObject({ source: "codex", prompt: TASK });
  });

  it("does not follow linked session directories even when opted in", () => {
    const home = fixture();
    const repo = fixture();
    const other = fixture();
    vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    other.write("plan.md", TASK);
    other.write("sessions/example.jsonl", [
      { type: "session_meta", payload: { cwd: repo.rootDir } },
      { type: "response_item", payload: { role: "user", content: TASK } },
    ].map((item) => JSON.stringify(item)).join("\n"));
    fs.symlinkSync(other.rootDir, path.join(home.rootDir, ".codex"), "junction");
    fs.symlinkSync(other.rootDir, path.join(repo.rootDir, ".cursor"), "junction");
    const observer = new AgentContextObserver({ rootDir: repo.rootDir, enabled: true });
    expect(observer.read().source).toBe("none");
  });

  it("rejects trace batches unless explicitly enabled", async () => {
    const engine = makeEngine(fixture());
    await engine.start();
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    const ingest = vi.spyOn(engine, "ingestOtlpTraces");
    const result = await fetch(server.url + "/v1/traces", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"resourceSpans":[]}',
    });
    expect(result.status).toBe(403);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("doctor skips service probes without --probe", async () => {
    const repo = fixture();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const outbound = vi.fn();
    vi.stubGlobal("fetch", outbound);
    const report = await runDoctorCommand({ targetDir: repo.rootDir });
    expect(report.ok).toBe(true);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("does not expose arbitrary files, accept cross-origin requests or cache state", async () => {
    const repo = fixture();
    for (const file of [".env", ".git/config", ".cursor/secret.ts", "notes.txt", "tests/private.ts"]) repo.write(file, TASK);
    const engine = makeEngine(repo);
    const server = await startSideviewServer({ engine, port: 0 });
    cleanups.push(() => server.close());
    for (const file of [".env", ".git/config", ".cursor/secret.ts", "notes.txt", "package.json",
      "tests/private.ts", "../other.ts", path.join(repo.rootDir, FILE)]) {
      const res = await fetch(server.url + "/api/node-snippet?file=" + encodeURIComponent(file));
      expect(res.status, file).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }
    expect(engine.readNodeSnippet(FILE)?.code).toContain("synthetic implementation");
    const response = await fetch(server.url + "/api/state");
    expect(JSON.stringify(await response.json())).not.toContain(JSON.stringify(repo.rootDir).slice(1, -1));
    expect((await fetch(server.url + "/api/state", { headers: { Origin: "http://localhost:3000" } })).status).toBe(403);
  });

  it("refuses linked folders for snippets, fresh indexing, workspace discovery, benchmarks and cache", async () => {
    const outside = fixture();
    const repo = fixture();
    const engine = makeEngine(repo);
    outside.write(FILE, "export function outside() { return 'never-read'; }");
    outside.write("benchmarks/search.json", '{"name":"Synthetic","before":100,"after":60,"unit":"ms"}');
    outside.write("snapshots/after.png", "fake image");
    const junction = (dir: string, destination: string) =>
      fs.symlinkSync(destination, path.join(repo.rootDir, dir), process.platform === "win32" ? "junction" : "dir");
    fs.renameSync(path.join(repo.rootDir, "src"), path.join(repo.rootDir, "previous"));
    junction("src", path.join(outside.rootDir, "src"));
    junction(".sideview-cache", outside.rootDir);
    junction("benchmarks", path.join(outside.rootDir, "benchmarks"));
    repo.write("package.json", '{"workspaces":["src","../*",".cursor/*"]}');
    repo.write("tsconfig.json", '{"references":[{"path":"../not-the-project"},{"path":"src"}]}');
    const read = vi.spyOn(fs, "readFileSync");
    expect(engine.readNodeSnippet(FILE)).toBeNull();
    const fresh = makeEngine(repo);
    expect(fresh.getSnapshotFilePath("after")).toBeNull();
    expect(fresh.readNodeSnippet(FILE)).toBeNull();
    await fresh.handleFileBatch([repo.write("local.bench.json", '{"name":"Example","value":12,"unit":"ms"}')]);
    expect(fs.existsSync(path.join(outside.rootDir, "benchmarks-history.json"))).toBe(false);
    expect(read.mock.calls.some(([file]) => /[\\/](src|benchmarks|\.sideview-cache)[\\/]/.test(String(file)))).toBe(false);
  });

  it("still reads the legacy benchmark without reading other hidden files", async () => {
    const repo = fixture();
    const file = ".sideview/benchmarks.json";
    const run = '{"name":"Example","before":100,"after":60,"unit":"ms","samples":50}';
    repo.write(file, run);
    repo.write(".sideview/private.bench.json", run);
    const read = vi.spyOn(fs, "readFileSync");
    const engine = makeEngine(repo, { cache: false });
    expect(engine.getState().speed.latest?.sourceFile).toBe(file);
    await engine.handleFileBatch([repo.write(file, run.replace("60", "40"))]);
    expect(engine.getState().speed.latest?.afterValue).toBe(40);
    expect(read.mock.calls.some(([name]) => String(name).endsWith("private.bench.json"))).toBe(false);
  });

  it("keeps benchmark results only in memory and rejects snapshots with --no-cache", async () => {
    const repo = fixture();
    const engine = makeEngine(repo, { cache: false });
    await engine.handleFileBatch([repo.write("benchmarks/test.json", '{"name":"Example","before":100,"after":60,"unit":"ms","samples":50}')]);
    expect(engine.getState().speed.available).toBe(true);
    expect((await engine.capturePreviewSnapshot()).ok).toBe(false);
    expect(fs.existsSync(path.join(repo.rootDir, ".sideview-cache"))).toBe(false);
  });
});

describe("Live preview status", () => {
  it("only reports a search while automatic detection is enabled", async () => {
    const request = vi.fn().mockRejectedValue(new Error("No running app"));
    vi.stubGlobal("fetch", request);
    const engine = makeEngine(fixture(), { autoPreview: true });
    await engine.start();
    const searching = await engine.applyControl({ action: "set_mode", mode: "preview" });
    expect(searching).toMatchObject({
      preview: { available: false, autoDetect: true },
      caption: "Looking for a running app.",
    });
    expect(request).toHaveBeenCalled();
    request.mockClear();
    const stopped = await engine.applyControl({ action: "set_preview_url", previewUrl: null });
    expect(stopped.caption).toBe("Live preview is off.");
    await engine["refreshObservers"](true);
    expect(request).not.toHaveBeenCalled();
  });

  it("distinguishes no connection, an unreachable app, sign-in and blocked embedding", async () => {
    const repo = fixture();
    const engine = makeEngine(repo);
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    const live = await engine.applyControl({ action: "set_mode", mode: "preview" });
    expect(live).toMatchObject({ activeMode: "preview", caption: "Live preview is off.", tone: "idle" });
    const saved = await engine.handleFileBatch([repo.write(FILE, SOURCE + "\n")]);
    expect(saved.caption).toBe("Live preview is off.");
    expect(request).not.toHaveBeenCalled();

    const connect = () => engine.applyControl({ action: "set_preview_url", previewUrl: "http://localhost:5000" });
    request.mockRejectedValueOnce(new Error("offline"));
    expect((await connect()).caption).toBe("Waiting for the app to respond.");
    request.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await connect()).caption).toBe("This page requires sign-in.");
    request.mockResolvedValueOnce(new Response(null, { headers: { "X-Frame-Options": "DENY" } }));
    expect((await connect()).caption).toBe("This page can’t be shown inside Sideview.");
    request.mockResolvedValueOnce(new Response("Ready"));
    expect((await connect()).tone).toBe("preview");
    const disconnected = await engine.applyControl({ action: "set_preview_url", previewUrl: null });
    expect(disconnected.caption).toBe("Live preview is off.");
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe("translator data boundary", () => {
  it("does not send session text, source, manual goals or full paths to a configured model", async () => {
    const repo = fixture();
    const adapter: ContextAdapter = { name: "cursor", read: () => ({ prompt: TASK, focusFiles: [FILE], updatedAt: Date.now() }) };
    const engine = makeEngine(repo, { enableAgentContext: true, contextAdapters: [adapter] });
    const outbound = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", outbound);
    engine.updateTranslatorConfig({ mode: "openai", apiKey: "synthetic-key" });
    await engine.applyControl({ action: "set_goal", goal: "My private manual goal" });
    expect(outbound).toHaveBeenCalledTimes(1);
    const request = outbound.mock.calls[0][1] as RequestInit;
    expect(request.body).toContain("src/catalog.ts");
    for (const value of [TASK, "synthetic implementation", "My private manual goal", "synthetic-key", path.basename(repo.rootDir)]) {
      expect(request.body).not.toContain(value);
      expect(JSON.stringify(engine.getState().translator)).not.toContain(value);
    }
    engine.updateTranslatorConfig({ mode: "rules" });
    expect(request.signal?.aborted).toBe(true);
    expect(engine.getState().translator).toMatchObject({ mode: "rules", hasApiKey: false });
  });

  it("never reuses an existing key on a new endpoint", () => {
    const translator = new PlainEnglishTranslator({ SIDEVIEW_AI_API_KEY: "synthetic", SIDEVIEW_AI_PROVIDER: "openai" });
    translator.configure({ mode: "openai", apiBaseUrl: "https://example.invalid/v1" });
    expect(translator.getStatus()).toMatchObject({ mode: "rules", hasApiKey: false });
    expect(() => translator.configure({ mode: "openai", apiBaseUrl: "https://user:pass@example.invalid" })).toThrow();
    expect(() => translator.configure({ mode: "ollama", ollamaHost: "https://example.invalid" })).toThrow();
  });

  it("locks the demo to synthetic context even with explicit provider and session options", async () => {
    const repo = fixture();
    vi.stubEnv("SIDEVIEW_AI_PROVIDER", "openai");
    vi.stubEnv("SIDEVIEW_AI_API_KEY", "synthetic");
    const outbound = vi.fn();
    vi.stubGlobal("fetch", outbound);
    const read = vi.fn();
    const engine = makeEngine(repo, {
      demoMode: true, enableAgentContext: true, autoPreview: true, enableGit: true,
      contextAdapters: [{ name: "cursor", read }],
    });
    await engine.start();
    expect(engine.getState()).toMatchObject({ agentContextEnabled: false, gitEnabled: false, translator: { mode: "rules" } });
    expect(() => engine.updateTranslatorConfig({ mode: "ollama", ollamaModel: "synthetic" })).toThrow();
    await expect(engine.applyControl({ action: "set_preview_url", previewUrl: "https://example.invalid" })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
  });
});
