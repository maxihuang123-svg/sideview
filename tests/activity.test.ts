import fs from "node:fs";
import os from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { activityLines, agentRoster, changedFiles, openProblems } from "../src/client/utils/activity.js";
import { CompanionEngine } from "../src/server/engine.js";
import { AgentContextObserver } from "../src/server/observers/agentContext.js";
import { recentActions, sessionActions } from "../src/server/observers/agentActions.js";
import { createRepo } from "./fixtures/builders.js";

const cleanup: Array<() => void | Promise<void>> = [];
function project() {
  const repo = createRepo("activity");
  cleanup.push(repo.cleanup);
  return repo;
}
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

const now = Date.now();
const timestamp = new Date(now).toISOString();
const privateText = "SYNTHETIC_DO_NOT_DISPLAY";
const request = (cmd: string) => ({
  type: "response_item", timestamp,
  payload: { type: "function_call", call_id: "one", name: "exec_command", arguments: JSON.stringify({ cmd }) },
});
const result = (code: number, id = "one") => ({
  type: "event_msg", timestamp, payload: { type: "exec_command_end", call_id: id, exit_code: code, stdout: privateText },
});
const jsonLines = (...items: unknown[]) => items.map((item) => JSON.stringify(item)).join("\n");

describe("a broad project overview", () => {
  it.each([
    ["docs/visitor-guide.md", "writing", "Visitor guide"],
    ["finances/annual_budget.xlsx", "sheet", "Annual budget"],
    ["science/windStudy.ipynb", "analysis", "Wind study"],
    ["presentation/demo.pptx", "presentation", "Demo"],
    ["design/header.png", "graphics", "Header"],
    ["audio/voice.wav", "media", "Voice"],
    ["screens/Welcome.tsx", "screen", "Welcome"],
    ["styles/Theme.css", "appearance", "Theme"],
    ["tests/test_booking.py", "checks", "Booking"],
    ["store/attendees.sql", "data", "Attendees"],
    ["api/registration.ts", "requests", "Registration"],
    ["settings.toml", "settings", ""],
  ])("recognizes %s without forwarding its contents", async (file, task, subject) => {
    const repo = project();
    const engine = new CompanionEngine({ rootDir: repo.rootDir, port: 0 });
    cleanup.push(() => engine.stop());
    const edit = repo.write(file, file.endsWith(".tsx")
      ? "export function Welcome(){return <h1>Welcome</h1>}"
      : file.endsWith(".ts") ? "export function setup(app:App){ app.get('/api/registration', () => []); }"
        : privateText, "create");
    const opened = vi.spyOn(fs, "readFileSync");
    const state = await engine.handleFileBatch([edit]);
    expect(state.projectActivity).toMatchObject([{ task, subject, change: "added" }]);
    expect(JSON.stringify(state.projectActivity)).not.toContain(privateText);
    if (["sheet", "writing", "graphics", "media", "presentation", "analysis"].includes(task)) {
      expect(opened.mock.calls.some(([name]) => name === edit.absolutePath)).toBe(false);
    }
    expect(activityLines(state)[0].title).toContain("Added");
  });

  it("collapses repeat saves, describes nearby work, handles removals and bounds the history", async () => {
    const repo = project();
    const engine = new CompanionEngine({ rootDir: repo.rootDir, port: 0 });
    cleanup.push(() => engine.stop());
    await engine.handleFileBatch([repo.write("brief.md", "A", "create")]);
    await engine.handleFileBatch([repo.write("brief.md", "AB")]);
    const edit = repo.write("visits.csv", "3,4");
    const state = await engine.handleFileBatch([edit]);
    expect(state.projectActivity.map((item) => item.subject)).toEqual(["Visits", "Brief"]);
    expect(changedFiles(state.projectActivity)).toMatchObject([
      { name: "Visits", detail: "Spreadsheet, updated" }, { name: "Brief", detail: "Document, added" },
    ]);
    fs.unlinkSync(edit.absolutePath);
    await engine.handleFileBatch([{ ...edit, kind: "delete", timestamp: Date.now() }]);
    expect(activityLines(engine.getState())[0].title).toBe("Removed “Visits”");
    await engine.handleFileBatch(Array.from({ length: 20 }, (_, i) => repo.write("draft-" + i + ".md", "draft")));
    expect(engine.getState().projectActivity).toHaveLength(12);
    expect(activityLines(engine.getState())).toHaveLength(12);
  });

  it("keeps hidden, credential, generated and unrelated files out of the activity summary", async () => {
    const repo = project();
    const engine = new CompanionEngine({ rootDir: repo.rootDir, port: 0 });
    cleanup.push(() => engine.stop());
    await engine.handleFileBatch([".cursor/tasks.md", "credentials.json", "secrets.yaml", "app.min.js",
      "data.log", "dist/bundle.js", ".env", "private.key", "report.xlsx.tmp", "~$report.xlsx"].map((name) =>
      repo.write(name, privateText)));
    expect(engine.getState().projectActivity).toEqual([]);
  });
});

describe("tool categories from synthetic sessions", () => {
  it.each([
    ["rg -n sensitive", "explore"], ["Get-Content file", "inspect"], ["npm.cmd run typecheck", "check"],
    ["cd app && pnpm test", "check"], ["npm run build", "build"], ["git diff", "review"],
    ["python -m pip install thing", "setup"], ["echo 'npm test'", "run"],
    ["test -e file", "run"], ["npm test || true", "run"], ["pytest | tee results", "run"],
    ["npm test; echo done", "run"], ["npm run test" + " ".repeat(512) + "|| true", "run"],
  ])("classifies a request for %s without displaying the tool or its parameters", (cmd, task) => {
    const activities = sessionActions("codex", [request(cmd + " " + privateText)]);
    expect(activities).toEqual([{ source: "codex", timestamp: now, task, result: "requested" }]);
    expect(JSON.stringify(activities)).not.toContain(privateText);
  });

  it("summarizes several recent actions without assuming a request succeeded or linking agents to saves", () => {
    const read = { source: "claude-code", task: "inspect", timestamp: now - 20_000, result: "requested" } as const;
    const search = { ...read, task: "research", timestamp: now } as const;
    const check = { source: "codex", task: "check", timestamp: now + 1_000, result: "error" } as const;
    expect(agentRoster([read, search], now)).toMatchObject([{ name: "Claude Code", doing: "Looking up information", tone: "normal" }]);
    expect(agentRoster([check, search, read], now)).toMatchObject([
      { name: "Codex", doing: "Found a problem during a check", tone: "error" },
      { name: "Claude Code", doing: "Looking up information" },
    ]);
    expect(agentRoster([{ ...check, result: "ok" }, search], now)[0].doing).toBe("Checked the work without errors");
    // An old request says nothing about the present
    expect(agentRoster([search, read], now + 600_000)[0].doing).toBe("Last asked to look up information");
    const state = {
      projectActivity: [],
      agentContext: { source: "none" as const, prompt: null, focusFiles: [], updatedAt: now, activity: [search] },
    };
    expect(activityLines(state, now)[0].title).toBe("Looking up information");
    expect(activityLines(state, now + 600_000)[0].title).toBe("Last asked to look up information");
    expect(agentRoster([], now)).toEqual([]);
  });

  it("asks for a person only while a check or build has no clean run since", () => {
    const failed = { source: "codex", task: "check", timestamp: now, result: "error" } as const;
    expect(openProblems([failed])).toEqual([
      { title: "Codex’s check reported a problem", note: "No clean check has been reported since.", timestamp: now },
    ]);
    expect(openProblems([{ ...failed, result: "ok", timestamp: now + 1 }, failed])).toEqual([]);
    // Another kind of success, another agent or a new request does not settle it
    expect(openProblems([
      { ...failed, task: "edit", result: "ok", timestamp: now + 1 },
      { ...failed, source: "claude-code", result: "ok", timestamp: now + 2 },
      { ...failed, result: "requested", timestamp: now + 3 }, failed,
    ])).toHaveLength(1);
    expect(openProblems([{ ...failed, task: "inspect" }])).toEqual([]);
  });

  it("distinguishes shell wrappers and direct commands from arbitrary trailing arguments", () => {
    const classify = (command: string[]) => {
      const row = request("");
      row.payload.arguments = JSON.stringify({ command });
      return sessionActions("codex", [row])[0].task;
    };
    expect(classify(["/bin/bash", "-lc", "npm test"])).toBe("check");
    expect(classify(["pwsh.exe", "-NoProfile", "-Command", "Get-Content file"])).toBe("inspect");
    expect(classify(["pytest", "-q"])).toBe("check");
    expect(classify(["echo", "npm test"])).toBe("run");
    expect(classify(["echo", "-c", "npm test"])).toBe("run");
  });

  it("recognizes wrapped tools as text and never evaluates unknown session instructions", () => {
    const classify = (input: string) => sessionActions("codex", [{
      type: "response_item", timestamp, payload: { type: "custom_tool_call", name: "functions.exec", input },
    }])[0].task;
    expect(classify('await tools.exec_command({cmd:"npm test --label ' + privateText + '"})')).toBe("check");
    expect(classify('await tools.apply_patch("example")')).toBe("edit");
    expect(classify('await tools.web__run({})')).toBe("research");
    expect(classify('throw new Error("never reached")')).toBe("run");
  });

  it("keeps outcomes from simultaneous sessions separate even when their call IDs match", () => {
    const home = project();
    const repo = project();
    vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    const header = { type: "session_meta", payload: { cwd: repo.rootDir } };
    home.write(".codex/sessions/one.jsonl", jsonLines(header, request("npm test")));
    home.write(".codex/sessions/two.jsonl", jsonLines(header, result(0), request("npm run build"), result(1)));
    const observer = new AgentContextObserver({ rootDir: repo.rootDir, enabled: true, activityOnly: true });
    const recent = observer.read().activity;
    expect(recent).toHaveLength(2);
    expect(recent).toContainEqual({ source: "codex", task: "check", timestamp: now, result: "requested" });
    expect(recent).toContainEqual({ source: "codex", task: "build", timestamp: now, result: "error" });
  });

  it("only reports a result when a matching structured outcome is present", () => {
    const start = request("npm test");
    expect(sessionActions("codex", [start, result(0, "another")])[0].result).toBe("requested");
    expect(sessionActions("codex", [start, result(1)])[0].result).toBe("error");
    expect(sessionActions("codex", [start, result(0)])[0].result).toBe("ok");
    expect(sessionActions("codex", [{ ...start, timestamp: "not a date" }, result(0)])).toEqual([]);
    expect(sessionActions("codex", [start], now + 31 * 60_000)).toEqual([]);
    expect(sessionActions("codex", [start], now - 60_000)).toEqual([]);
    expect(recentActions([...sessionActions("codex", [start, start]), ...sessionActions("codex", [start, result(1)])]))
      .toHaveLength(2);
  });

  it("combines agent actions without leaking prompts, commands, results, IDs, paths or an unrelated project", async () => {
    const repo = project();
    const home = project();
    const rootDir = repo.rootDir;
    vi.spyOn(os, "homedir").mockReturnValue(home.rootDir);
    const encoded = rootDir.replace(/[^a-zA-Z0-9]/g, "-");
    home.write(".claude/projects/" + encoded + "/sample.jsonl", jsonLines(
      { type: "user", timestamp, cwd: rootDir, message: { role: "user", content: privateText } },
      { type: "assistant", timestamp, cwd: rootDir, message: { content: [
        { type: "tool_use", id: privateText, name: "Read", input: { file_path: privateText } },
      ] } },
      { type: "user", timestamp, cwd: rootDir, message: { content: [
        { type: "tool_result", tool_use_id: privateText, is_error: false, content: privateText },
      ] } },
      { type: "assistant", timestamp, cwd: rootDir + "-other", message: { content: [{ type: "tool_use", name: "Edit" }] } },
    ));
    const session = (cwd: string, cmd: string) => jsonLines(
      { type: "session_meta", payload: { cwd } },
      { type: "response_item", payload: { role: "user", content: privateText } },
      request(cmd + " " + privateText), result(1)
    );
    home.write(".codex/sessions/right.jsonl", session(rootDir, "npm test"));
    home.write(".codex/sessions/other.jsonl", session(rootDir + "-other", "npm run build"));
    const engine = new CompanionEngine({ rootDir, port: 0, enableAgentContext: true, activityOnly: true });
    cleanup.push(() => engine.stop());
    const state = engine.getState();
    expect(state.agentContext).toMatchObject({ prompt: null, focusFiles: [] });
    expect(state.agentContext.activity).toEqual([
      { source: "claude-code", task: "inspect", timestamp: now, result: "ok" },
      { source: "codex", task: "check", timestamp: now, result: "error" },
    ]);
    expect(JSON.stringify(state)).not.toContain(privateText);
    await engine.applyControl({ action: "set_goal", goal: "Prepare an open day" });
    expect(engine.getState().agentContext.activity).toHaveLength(2);
    const lookup = vi.spyOn(fs, "openSync");
    await engine.applyControl({ action: "disable_agent_context" });
    await engine["refreshObservers"](true);
    expect(engine.getState().agentContext).toMatchObject({ source: "manual", prompt: "Prepare an open day" });
    expect(engine.getState().agentContext.activity).toBeUndefined();
    expect(engine.getState().activityOnly).toBe(false);
    expect(lookup.mock.calls.some(([name]) => String(name).endsWith(".jsonl"))).toBe(false);
  });

  it("does not consult extra session sources, Git or prompt hints in actions-only mode", () => {
    const extra = vi.fn();
    const only = new AgentContextObserver({
      rootDir: project().rootDir, enabled: true, activityOnly: true, adapters: [
        { name: "codex", read: () => ({ prompt: privateText, focusFiles: ["example.ts"], updatedAt: now }) },
        { name: "git", read: extra }, { name: "opencode", read: extra }, { name: "cursor", read: extra },
      ],
    });
    expect(only.read()).toMatchObject({ source: "none", prompt: null, focusFiles: [] });
    expect(extra).not.toHaveBeenCalled();
  });
});
