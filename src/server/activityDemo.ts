import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DemoSession } from "./demo.js";
import type { CompanionEngine } from "./engine.js";
import type { AgentActivity } from "../shared/types.js";
import { recentActions, sessionActions } from "./observers/agentActions.js";
import { internalPath } from "./projectPaths.js";

const availability = "src/server/checkAvailability.ts";
const guide = "docs/visitor-guide.md";
const capacity = "plans/room-capacity.csv";
const original: Record<string, string> = {
  "package.json": JSON.stringify({ name: "open-day", description: "Help visitors reserve a place at an open day" }),
  "src/pages/Registration.tsx": `export function Registration() {
  async function check() {
    const response = await fetch("/api/places");
    return response.json();
  }
  return <button onClick={check}>Reserve a place</button>;
}`,
  "src/server/places.ts": `import { checkAvailability } from "./checkAvailability";

export function register(app: App) {
  app.get("/api/places", (_request, response) => {
    response.json({ available: checkAvailability(18, 30) });
  });
}`,
  [availability]: "export function checkAvailability(guests: number, seats: number) {\n  return true;\n}",
  [guide]: "# Visitor guide\nCheck in at the welcome desk.",
  [capacity]: "Room,Places\nStudio,24",
};
const TOTAL = 5;

type ActivitySession = Pick<DemoSession, "rootDir" | "startLoop" | "advance" | "restart" | "stop"> & { previewUrl: null };

/** A second, non-shop example. Tool records are fabricated in memory and go
 * through the same category and outcome filters as opt-in session activity.
 */
export function createActivityDemo(): ActivitySession {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-demo-activity-"));
  function write(relativePath: string, text: string) {
    const absolutePath = internalPath(rootDir, relativePath);
    fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
    fs.writeFileSync(absolutePath, text, "utf8");
    return { relativePath, absolutePath, timestamp: Date.now(), kind: "update" as const };
  }
  function reset() {
    for (const [file, text] of Object.entries(original)) write(file, text);
  }
  try {
    reset();
  } catch (error) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw error;
  }

  let engine: CompanionEngine;
  let step = 0;
  let actions: AgentActivity[] = [];
  let queue = Promise.resolve();
  let stopped = false;

  function checks(success: boolean, timestamp: string) {
    return sessionActions("codex", [
      { type: "response_item", timestamp, payload: { type: "function_call", call_id: "checks", name: "exec_command",
        arguments: JSON.stringify({ cmd: "npm test" }) } },
      { type: "event_msg", timestamp, payload: { type: "exec_command_end", call_id: "checks", exit_code: success ? 0 : 1 } },
    ]);
  }

  async function apply(next: number) {
    if (stopped) return;
    const timestamp = new Date().toISOString();
    if (next === 1) {
      if (step) reset();
      actions = sessionActions("codex", [
        { type: "response_item", timestamp: new Date(Date.now() - 24_000).toISOString(),
          payload: { type: "function_call", name: "update_plan" } },
      ]);
      actions.push(...sessionActions("claude-code", [
        { type: "assistant", timestamp: new Date(Date.now() - 12_000).toISOString(),
          message: { content: [{ type: "tool_use", name: "Read", input: { file_path: guide } }] } },
      ]));
    }
    if (next === 3) {
      actions.push(...sessionActions("claude-code", [
        { type: "assistant", timestamp, message: { content: [{ type: "tool_use", name: "Edit" }] } },
      ]));
    }
    if (next === 4) actions.push(...checks(false, timestamp));
    if (next === 5) {
      await engine.handleFileBatch([write(availability, original[availability].replace("true", "guests < seats"))]);
      actions.push(...checks(true, new Date().toISOString()));
    }
    step = next;
    engine.showActivityDemo({ step, total: TOTAL, actions: recentActions(actions) });
    if (next === 1) await engine.handleFileBatch([write(guide, original[guide] + "\nReserve your place in advance.")]);
    if (next === 2) await engine.handleFileBatch([write(capacity, "Room,Places\nStudio,30")]);
    if (next === 3) await engine.handleFileBatch([write(availability, original[availability].replace("true", "guests <= seats"))]);
  }
  function advance(restart: boolean) {
    const job = queue.then(() => apply(restart || step === TOTAL ? 1 : step + 1));
    queue = job.catch(() => {});
    return job;
  }
  return {
    rootDir, previewUrl: null,
    advance: () => advance(false),
    restart: () => advance(true),
    async startLoop(instance) {
      if (!instance.demoMode || instance.rootDir !== rootDir) throw new Error("Expected a disposable demo project");
      engine = instance;
      await advance(true);
    },
    async stop() {
      stopped = true;
      await queue;
      fs.rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
