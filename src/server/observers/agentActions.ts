import type { AgentActivity, AgentTask } from "../../shared/types.js";

type RecordValue = Record<string, unknown>;
function record(value: unknown): RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordValue : {};
}

function commandTask(input: unknown): AgentTask {
  let params = input;
  if (typeof input === "string") {
    try { params = JSON.parse(input); } catch { return "run"; }
  }
  const { cmd, command } = record(params);
  const raw = cmd ?? command;
  // Match the executable at the start of an argument list. Only recognized
  // shells take a separate command string, e.g. ["bash", "-lc", "npm test"].
  let text = raw;
  if (Array.isArray(raw)) {
    if (!raw.length || raw.length > 64 || raw.some((part) => typeof part !== "string")) return "run";
    const shell = /^(?:.*[\\/])?(?:ba|z|da)?sh$|^(?:.*[\\/])?(?:powershell|pwsh|cmd)(?:\.exe)?$/i.test(raw[0]);
    text = shell && /^(?:-lc|-c|-command|\/c)$/i.test(raw.at(-2)) ? raw.at(-1) : raw.join(" ");
  }
  if (typeof text !== "string" || text.length > 512) return "run";
  const commandLine = text.trim().toLowerCase().replace(/^cd\s+[^;&|\n]*?&&\s*/, "");
  // A pipeline or chain can succeed even if its first check failed. A plain shell
  // "test" evaluates a condition, while "npm test" invokes the project's checks.
  if (/[;&|\r\n]/.test(commandLine) || /^test\b/.test(commandLine)) return "run";
  const line = commandLine
    .replace(/^(?:npx|bunx|pnpm exec)\s+/, "")
    .replace(/^(?:npm(?:\.cmd)?|yarn|bun|pnpm)\s+(?:run\s+)?/, "");
  if (/^(?:test|check|lint|typecheck|tsc|jest|vitest|pytest|playwright test|go test|cargo test|swift test|dotnet test|python3? -m (?:pytest|unittest)|\.\/gradlew test)\b/.test(line)) return "check";
  if (/^(?:build|compile|vite build|cargo build|go build|swift build|dotnet build|\.\/gradlew build|make)\b/.test(line)) return "build";
  if (/^(?:ci|install|add|pip3? install|python3? -m pip install)\b/.test(line)) return "setup";
  if (/^git\s+(?:diff|show|log|status)\b/.test(line)) return "review";
  if (/^(?:rg|grep|find|fd|ls|dir|tree|get-childitem|select-string|git grep|git ls-files)\b/.test(line)) return "explore";
  if (/^(?:cat|head|tail|less|more|type|get-content|sed)\b/.test(line)) return "inspect";
  if (/^(?:apply_patch|patch)\b/.test(line)) return "edit";
  return "run";
}

function toolTask(name: unknown, args: unknown): AgentTask | undefined {
  if (typeof name !== "string") return;
  const tool = name.toLowerCase().replace(/^functions\./, "").split("__").pop()!;
  // Some Codex clients wrap tool calls in a small JavaScript function. Match
  // literal call names only. Never run session code or evaluate expressions.
  if (tool === "exec" && typeof args === "string") {
    const call = args.slice(0, 2048).match(/\btools\.(\w+)\s*\(/);
    if (!call || call[1] === "exec") return "run";
    if (call[1] === "exec_command") {
      const match = call.input?.slice(call.index).match(/\bcmd\s*:\s*(["'`])([^"'\n`]{1,512})\1\s*[,}]/);
      return match ? commandTask({ cmd: match[2] }) : "run";
    }
    if (call[1] === "web__run") return "research";
    return toolTask(call[1], undefined) ?? "run";
  }
  if (["bash", "shell", "exec_command", "shell_command", "powershell"].includes(tool)) return commandTask(args);
  if (["read", "read_file", "view_image", "notebookread"].includes(tool)) return "inspect";
  if (["glob", "grep", "ls", "list_files", "search_files", "find_files"].includes(tool)) return "explore";
  if (["write", "edit", "multiedit", "notebookedit", "apply_patch", "write_file"].includes(tool)) return "edit";
  if (["websearch", "webfetch", "web_search", "web_search_call", "web_fetch"].includes(tool)) return "research";
  if (["todowrite", "update_plan", "enterplanmode", "exitplanmode"].includes(tool)) return "plan";
  if (["task", "agent", "spawn_agent", "delegate_task"].includes(tool)) return "delegate";
  if (/^(?:browser|preview)_(?:navigate|click|snapshot|take_screenshot|open|act|screenshot)$/.test(tool)) return "preview";
  return;
}

const WINDOW = 30 * 60_000;

/** The caller first validates the project and supplies a bounded JSONL tail.
 * IDs only pair requests with structured results within this one file.
 * No prompt, tool name, parameter, output or session ID leaves this function.
 */
export function sessionActions(source: AgentActivity["source"], records: RecordValue[], now = Date.now()): AgentActivity[] {
  const events: AgentActivity[] = [];
  const calls = new Map<string, AgentActivity>();
  for (const item of records) {
    const timestamp = typeof item.timestamp === "string" ? Date.parse(item.timestamp) : NaN;
    if (!Number.isFinite(timestamp) || timestamp > now + 5_000 || timestamp < now - WINDOW) continue;
    const start = (id: unknown, name: unknown, args: unknown) => {
      const task = toolTask(name, args);
      if (!task) return;
      const event: AgentActivity = { source, task, timestamp, result: "requested" };
      if (typeof id === "string") calls.set(id, event);
      events.push(event);
    };
    const finish = (id: unknown, error: boolean) => {
      const event = typeof id === "string" ? calls.get(id) : undefined;
      if (!event || event.timestamp > timestamp) return;
      event.result = error ? "error" : "ok";
      event.timestamp = timestamp;
    };
    if (source === "claude-code") {
      const message = record(item.message);
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        const part = record(block);
        if (item.type === "assistant" && part.type === "tool_use") start(part.id, part.name, part.input);
        if (item.type === "user" && part.type === "tool_result" && typeof part.is_error === "boolean") {
          finish(part.tool_use_id, part.is_error);
        }
      }
    } else {
      const payload = record(item.payload);
      if (item.type === "response_item") {
        if (payload.type === "function_call" || payload.type === "custom_tool_call") {
          start(payload.call_id, payload.name, payload.arguments ?? payload.input);
        } else if (payload.type === "web_search_call") {
          start(payload.id, payload.type, null);
        }
      } else if (item.type === "event_msg" && payload.type === "exec_command_end" && Number.isInteger(payload.exit_code)) {
        finish(payload.call_id, payload.exit_code !== 0);
      }
    }
  }
  return recentActions(events);
}

/** Collapse repetitive requests from the same provider with the same outcome. */
export function recentActions(actions: AgentActivity[]): AgentActivity[] {
  const output: AgentActivity[] = [];
  for (const entry of [...actions].sort((a, b) => b.timestamp - a.timestamp)) {
    const prior = output.at(-1);
    if (prior?.source === entry.source && prior.task === entry.task && prior.result === entry.result &&
      prior.timestamp - entry.timestamp < 60_000) continue;
    output.push(entry);
    if (output.length >= 12) break;
  }
  return output;
}
