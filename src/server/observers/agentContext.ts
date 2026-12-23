import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { AgentContextState } from "../../shared/types.js";

/**
 * Strictly READ-ONLY passive observers that extract only the user's high-level prompt
 * and currently inspected file paths from local coding-agent session logs or Git metadata.
 *
 * Guarantees:
 * - Zero writes to agent files
 * - Zero additional coding-agent tokens
 * - Graceful degradation if agent format changes or no session exists
 */
export interface ContextAdapter {
  name: AgentContextState["source"];
  read(rootDir: string): { prompt: string | null; focusFiles: string[]; updatedAt: number } | null;
}

const RECENT_SESSION_MS = 12 * 60 * 60 * 1000;
const RECENT_COMMIT_MS = 2 * 60 * 60 * 1000;
const MAX_HINT_FILE_BYTES = 256 * 1024;

interface RecentFile {
  path: string;
  mtimeMs: number;
}

/** Newest-first list of small, recently touched files. Bounded, so huge agent folders stay cheap to check. */
function listRecentFiles(
  root: string,
  options: { extensions: string[]; maxDepth: number; limit: number; skipDirs?: ReadonlySet<string> }
): RecentFile[] {
  const cutoff = Date.now() - RECENT_SESSION_MS;
  const found: RecentFile[] = [];
  let visited = 0;
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++visited > 4000) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < options.maxDepth && !options.skipDirs?.has(entry.name)) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !options.extensions.includes(path.extname(entry.name).toLowerCase())) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs >= cutoff && stat.size > 0 && stat.size <= MAX_HINT_FILE_BYTES) {
          found.push({ path: full, mtimeMs: stat.mtimeMs });
        }
      } catch {
        // File vanished between listing and stat
      }
    }
  };
  walk(root, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, options.limit);
}

/** Reads a small text file, or null when it is unreadable or actually binary. */
function readTextFile(filePath: string): string | null {
  try {
    const raw = fs.readFileSync(filePath);
    return raw.subarray(0, 2048).includes(0) ? null : raw.toString("utf8");
  } catch {
    return null;
  }
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function mentionsProject(raw: string, rootDir: string): boolean {
  const normalized = raw.replace(/\\\\/g, "\\");
  // Require a boundary, so /code/shop does not match a session in /code/shop-admin
  return normalized.includes(`"${rootDir}"`) || normalized.includes(`${rootDir}${path.sep}`);
}

const PROMPT_KEYS = ["prompt", "userPrompt", "lastPrompt", "task", "goal"];
const FILE_KEYS = new Set(["filePath", "file_path", "path", "file"]);

/** Collects the latest user request and referenced project files from an agent's JSON of unknown layout. */
function extractHintsFromJson(rootDir: string, value: unknown): { prompt: string | null; focusFiles: string[] } {
  let explicit: string | null = null;
  let fromUserMessage: string | null = null;
  let title: string | null = null;
  const focus = new Set<string>();
  let visited = 0;

  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 8 || ++visited > 3000) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const key of PROMPT_KEYS) {
      const text = typeof obj[key] === "string" ? cleanPromptText(obj[key]) : null;
      if (text) explicit = text;
    }
    if (obj.role === "user") {
      const text = extractTextFromContent(obj.content ?? obj.parts ?? obj.text);
      const cleaned = text ? cleanPromptText(text) : null;
      if (cleaned) fromUserMessage = cleaned;
    }
    if (typeof obj.title === "string") title ??= cleanSessionTitle(obj.title);
    for (const [key, child] of Object.entries(obj)) {
      if (typeof child === "string") {
        const rel = FILE_KEYS.has(key) ? normalizeToProjectRelative(rootDir, child) : null;
        if (rel) focus.add(rel);
      } else {
        visit(child, depth + 1);
      }
    }
  };
  visit(value, 0);

  return { prompt: fromUserMessage ?? explicit ?? title, focusFiles: Array.from(focus).slice(-5) };
}

function cleanSessionTitle(raw: string): string | null {
  return /^(?:new|untitled|child) (?:session|chat)\b/i.test(raw.trim()) ? null : cleanPromptText(raw);
}

function readTailLines(filePath: string, maxBytes = 64 * 1024): string[] {
  try {
    const stat = fs.statSync(filePath);
    const start = Math.max(0, stat.size - maxBytes);
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8").split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeToProjectRelative(rootDir: string, candidatePath: string): string | null {
  if (!candidatePath || typeof candidatePath !== "string") return null;
  const resolvedRoot = path.resolve(rootDir);
  if (path.isAbsolute(candidatePath)) {
    const rel = path.relative(resolvedRoot, candidatePath).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..")) return rel;
    return null;
  }
  const clean = candidatePath.replace(/^\.\//, "").replace(/\\/g, "/");
  if (clean && !clean.startsWith("..") && fs.existsSync(path.join(resolvedRoot, clean))) {
    return clean;
  }
  return null;
}

function extractTextFromContent(content: unknown): string | null {
  if (typeof content === "string") return content.trim() || null;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === "string") parts.push(obj.text);
      }
    }
    return parts.join(" ").trim() || null;
  }
  return null;
}

function cleanPromptText(raw: string): string | null {
  const firstLine = raw.split(/\r?\n/)[0] ?? "";
  const cleaned = firstLine
    .replace(/^\/\w+\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
  // Ignore trivial acknowledgements, raw XML tags, or system/question-widget prompts
  if (cleaned.length < 8) return null;
  if (cleaned.startsWith("<") || cleaned.endsWith("?")) return null;
  if (/^(?:ok|okay|yes|no|sure|great|continue|go ahead|thanks|looks good)\b/i.test(cleaned)) {
    return null;
  }
  return cleaned.slice(0, 240);
}

/**
 * Passive adapter for Claude Code local JSONL transcripts (~/.claude/projects/<encoded-path>/*.jsonl)
 */
const claudeCodeAdapter: ContextAdapter = {
  name: "claude-code",
  read(rootDir: string) {
    const home = os.homedir();
    const encoded = path.resolve(rootDir).replace(/[^a-zA-Z0-9]/g, "-");
    const projectDir = path.join(home, ".claude", "projects", encoded);
    if (!fs.existsSync(projectDir)) return null;

    let newestFile: { path: string; mtimeMs: number } | null = null;
    try {
      for (const entry of fs.readdirSync(projectDir)) {
        if (!entry.endsWith(".jsonl")) continue;
        const full = path.join(projectDir, entry);
        const stat = fs.statSync(full);
        if (!newestFile || stat.mtimeMs > newestFile.mtimeMs) {
          newestFile = { path: full, mtimeMs: stat.mtimeMs };
        }
      }
    } catch {
      return null;
    }

    if (!newestFile || Date.now() - newestFile.mtimeMs > RECENT_SESSION_MS) {
      return null;
    }

    const lines = readTailLines(newestFile.path);
    let prompt: string | null = null;
    const focusSet = new Set<string>();

    for (const line of lines) {
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const msg = obj.message as Record<string, unknown> | undefined;
      if (obj.type === "user" && msg?.role === "user") {
        const text = extractTextFromContent(msg.content);
        if (text) {
          const cleaned = cleanPromptText(text);
          if (cleaned) prompt = cleaned;
        }
      }

      // Extract file paths mentioned in recent Read/Edit/Write tool inputs (only for glowing focus nodes, never displayed as logs)
      if (Array.isArray(msg?.content)) {
        for (const block of msg.content as Array<Record<string, unknown>>) {
          if (block.type === "tool_use" && block.input && typeof block.input === "object") {
            const input = block.input as Record<string, unknown>;
            const maybePath = (input.file_path ?? input.path) as string | undefined;
            if (maybePath) {
              const rel = normalizeToProjectRelative(rootDir, maybePath);
              if (rel) focusSet.add(rel);
            }
          }
        }
      }
    }

    if (!prompt && focusSet.size === 0) return null;
    return {
      prompt,
      focusFiles: Array.from(focusSet).slice(-5),
      updatedAt: newestFile.mtimeMs,
    };
  },
};

/**
 * Passive adapter for Codex CLI local session logs (~/.codex/sessions/YYYY/MM/DD/*.jsonl)
 */
const codexAdapter: ContextAdapter = {
  name: "codex",
  read(rootDir: string) {
    const sessionsRoot = path.join(os.homedir(), ".codex", "sessions");
    if (!fs.existsSync(sessionsRoot)) return null;

    const resolvedRoot = path.resolve(rootDir);
    const candidates: Array<{ path: string; mtimeMs: number }> = [];

    const walkRecent = (dir: string, depth: number) => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walkRecent(full, depth + 1);
        } else if (e.isFile() && e.name.endsWith(".jsonl")) {
          try {
            const st = fs.statSync(full);
            if (Date.now() - st.mtimeMs < RECENT_SESSION_MS) {
              candidates.push({ path: full, mtimeMs: st.mtimeMs });
            }
          } catch {
            // ignore
          }
        }
      }
    };

    walkRecent(sessionsRoot, 0);
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of candidates.slice(0, 8)) {
      const lines = readTailLines(file.path, 48 * 1024);
      const joined = lines.slice(0, 5).join("\n");
      if (!joined.includes(resolvedRoot)) continue;

      let prompt: string | null = null;
      const focusSet = new Set<string>();
      for (const line of lines) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const payload = (obj.payload ?? obj) as Record<string, unknown>;
        if (payload.role === "user" || obj.type === "user_message") {
          const txt = extractTextFromContent(payload.content ?? payload.message);
          if (txt) {
            const cleaned = cleanPromptText(txt);
            if (cleaned) prompt = cleaned;
          }
        }
        if (typeof payload.arguments === "string") {
          const pathMatch = payload.arguments.match(/"(?:file_path|path)"\s*:\s*"([^"]+)"/);
          if (pathMatch) {
            const rel = normalizeToProjectRelative(rootDir, pathMatch[1]);
            if (rel) focusSet.add(rel);
          }
        }
      }

      if (prompt || focusSet.size > 0) {
        return { prompt, focusFiles: Array.from(focusSet).slice(-5), updatedAt: file.mtimeMs };
      }
    }
    return null;
  },
};

// Agent definitions in here have a "prompt" field too, but that is configuration rather than a request
const OPENCODE_CONFIG_FILES = new Set(["opencode.json", "config.json", "package.json", "package-lock.json", "tsconfig.json"]);

/**
 * Passive adapter for OpenCode: project-local `.opencode/` JSON first, then the shared session storage
 * (~/.local/share/opencode/storage/{session,message,part}).
 */
const openCodeAdapter: ContextAdapter = {
  name: "opencode",
  read(rootDir: string) {
    const resolvedRoot = path.resolve(rootDir);

    const localFiles = listRecentFiles(path.join(resolvedRoot, ".opencode"), {
      extensions: [".json"],
      maxDepth: 4,
      limit: 12,
      skipDirs: new Set(["node_modules", "agent", "agents", "command", "commands", "plugin", "plugins", "skill", "skills"]),
    });
    for (const file of localFiles) {
      if (OPENCODE_CONFIG_FILES.has(path.basename(file.path))) continue;
      const hints = extractHintsFromJson(resolvedRoot, parseJson(readTextFile(file.path)));
      if (hints.prompt) return { ...hints, updatedAt: file.mtimeMs };
    }

    const storage = path.join(os.homedir(), ".local", "share", "opencode", "storage");
    const sessions = listRecentFiles(path.join(storage, "session"), {
      extensions: [".json"],
      maxDepth: 3,
      limit: 25,
    });
    for (const file of sessions) {
      const raw = readTextFile(file.path);
      if (!raw || !mentionsProject(raw, resolvedRoot)) continue;
      const session = parseJson(raw) as Record<string, unknown> | null;
      if (!session) continue;
      const messages =
        typeof session.id === "string" ? readOpenCodeMessages(resolvedRoot, storage, session.id) : null;
      const prompt =
        messages?.prompt ?? (typeof session.title === "string" ? cleanSessionTitle(session.title) : null);
      const focusFiles = messages?.focusFiles ?? [];
      if (prompt || focusFiles.length > 0) {
        return { prompt, focusFiles, updatedAt: Math.max(file.mtimeMs, messages?.updatedAt ?? 0) };
      }
    }
    return null;
  },
};

/** OpenCode stores each message's text and tool inputs as separate "part" files next to the message. */
function readOpenCodeMessages(
  rootDir: string,
  storage: string,
  sessionId: string
): { prompt: string | null; focusFiles: string[]; updatedAt: number } | null {
  if (!/^[\w-]+$/.test(sessionId)) return null;
  const messages = listRecentFiles(path.join(storage, "message", sessionId), {
    extensions: [".json"],
    maxDepth: 0,
    limit: 12,
  });
  if (messages.length === 0) return null;

  let prompt: string | null = null;
  const focus = new Set<string>();
  for (const file of messages) {
    const message = parseJson(readTextFile(file.path)) as Record<string, unknown> | null;
    if (!message || typeof message.id !== "string" || !/^[\w-]+$/.test(message.id)) continue;
    const parts = listRecentFiles(path.join(storage, "part", message.id), {
      extensions: [".json"],
      maxDepth: 0,
      limit: 8,
    }).map((part) => parseJson(readTextFile(part.path)) as Record<string, unknown> | null);

    if (message.role === "user") {
      if (!prompt) {
        const text = parts.find((p) => p?.type === "text" && p.synthetic !== true && typeof p.text === "string")?.text;
        prompt = typeof text === "string" ? cleanPromptText(text) : null;
      }
    } else {
      for (const part of parts) {
        if (part?.type !== "tool") continue;
        const input = (part.state as Record<string, unknown> | undefined)?.input;
        for (const rel of extractHintsFromJson(rootDir, input).focusFiles) focus.add(rel);
      }
    }
  }
  return { prompt, focusFiles: Array.from(focus).slice(0, 5), updatedAt: messages[0].mtimeMs };
}

// Standing instructions and configuration (which may hold credentials) are not tasks
const CURSOR_SKIP_DIRS = new Set(["rules", "commands", "agents", "skills", "hooks", "node_modules"]);
const CURSOR_SKIP_FILES = new Set(["mcp.json", "hooks.json", "environment.json", "settings.json", "cli.json", "readme.md"]);

/**
 * Passive adapter for Cursor: plans, tasks or prompts saved as small text files inside `<project>/.cursor/`.
 * Cursor's own chat history lives in a binary database and is deliberately left alone.
 */
const cursorAdapter: ContextAdapter = {
  name: "cursor",
  read(rootDir: string) {
    const resolvedRoot = path.resolve(rootDir);
    const files = listRecentFiles(path.join(resolvedRoot, ".cursor"), {
      extensions: [".md", ".txt", ".json", ".jsonl"],
      maxDepth: 3,
      limit: 12,
      skipDirs: CURSOR_SKIP_DIRS,
    });
    for (const file of files) {
      if (CURSOR_SKIP_FILES.has(path.basename(file.path).toLowerCase())) continue;
      const raw = readTextFile(file.path);
      if (!raw) continue;

      const ext = path.extname(file.path).toLowerCase();
      const hints =
        ext === ".json"
          ? extractHintsFromJson(resolvedRoot, parseJson(raw))
          : ext === ".jsonl"
            ? extractHintsFromJson(resolvedRoot, raw.split(/\r?\n/).slice(-200).map(parseJson))
            : { prompt: firstMeaningfulLine(raw), focusFiles: [] };
      if (hints.prompt) return { ...hints, updatedAt: file.mtimeMs };
    }
    return null;
  },
};

function firstMeaningfulLine(raw: string): string | null {
  const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  for (const line of body.split(/\r?\n/).slice(0, 20)) {
    const text = line.replace(/^[#>*\-\s]+/, "").replace(/^(?:task|prompt|goal|plan)\s*:\s*/i, "");
    const cleaned = cleanPromptText(text);
    if (cleaned) return cleaned;
  }
  return null;
}

function runGit(rootDir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    timeout: 400,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

const GENERIC_COMMIT_PATTERN =
  /^(?:merge\b|wip\b|initial\b|init\b|first commit|revert\b|bump\b|release\b|version\b|v?\d+\.\d+|fixup!|squash!)/i;

/** On a shared branch the name says nothing, so a fresh, descriptive commit is the next best hint. */
function readRecentCommit(rootDir: string): ReturnType<ContextAdapter["read"]> {
  const [seconds, subject = ""] = runGit(rootDir, ["log", "-1", "--format=%ct%x09%s"]).split(/\t(.*)/s);
  const committedAt = Number(seconds) * 1000;
  if (!Number.isFinite(committedAt) || Date.now() - committedAt > RECENT_COMMIT_MS) return null;

  const withoutType = subject.replace(/^\w+(?:\([^)]*\))?!?:\s*/, "");
  if (GENERIC_COMMIT_PATTERN.test(subject) || GENERIC_COMMIT_PATTERN.test(withoutType)) return null;
  const prompt = cleanPromptText(withoutType);
  if (!prompt || prompt.split(" ").length < 2) return null;
  return { prompt, focusFiles: [], updatedAt: committedAt };
}

/**
 * Fallback adapter when no agent session is present: the local Git branch name (e.g. feat/product-search),
 * or the latest commit message while working directly on main.
 */
const gitAdapter: ContextAdapter = {
  name: "git",
  read(rootDir: string) {
    try {
      const branch = runGit(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (!branch) return null;
      if (branch === "main" || branch === "master" || branch === "HEAD") {
        return readRecentCommit(rootDir);
      }
      const cleaned = branch
        // Coding agents put their own name in front of the branches they create
        .replace(/^(?:claude|codex|cursor|copilot|opencode)\//i, "")
        .replace(/^(?:feat|feature|fix|chore|refactor|wip)\//i, "")
        .replace(/[-_/]+/g, " ")
        .trim();
      if (!cleaned) return null;
      return {
        prompt: cleaned,
        focusFiles: [],
        updatedAt: Date.now(),
      };
    } catch {
      return null;
    }
  },
};

export class AgentContextObserver {
  private readonly rootDir: string;
  private readonly enabled: boolean;
  private readonly adapters: ContextAdapter[];
  private manualGoal: string | null = null;
  private lastReadAt = 0;
  private cached: AgentContextState = {
    source: "none",
    prompt: null,
    focusFiles: [],
    updatedAt: 0,
  };

  constructor(options: { rootDir: string; enabled?: boolean; adapters?: ContextAdapter[] }) {
    this.rootDir = path.resolve(options.rootDir);
    this.enabled = options.enabled ?? true;
    this.adapters = options.adapters ?? [
      claudeCodeAdapter,
      codexAdapter,
      openCodeAdapter,
      cursorAdapter,
      gitAdapter,
    ];
  }

  setManualGoal(goal: string | null): void {
    this.manualGoal = goal && goal.trim() ? goal.trim().slice(0, 160) : null;
    this.lastReadAt = 0;
  }

  read(force = false): AgentContextState {
    if (this.manualGoal) {
      // Still collect passive focusFiles if enabled, while honoring the user's explicit goal
      const passive = this.enabled ? this.readAdapters(force) : null;
      this.cached = {
        source: "manual",
        prompt: this.manualGoal,
        focusFiles: passive?.focusFiles ?? [],
        updatedAt: Date.now(),
      };
      return this.cached;
    }

    if (!this.enabled) {
      this.cached = { source: "none", prompt: null, focusFiles: [], updatedAt: 0 };
      return this.cached;
    }

    const now = Date.now();
    if (!force && now - this.lastReadAt < 2500) {
      return this.cached;
    }
    this.lastReadAt = now;

    const hit = this.readAdapters(true);
    if (hit) {
      this.cached = hit;
    } else {
      this.cached = { source: "none", prompt: null, focusFiles: [], updatedAt: 0 };
    }
    return this.cached;
  }

  private readAdapters(_force: boolean): AgentContextState | null {
    for (const adapter of this.adapters) {
      try {
        const res = adapter.read(this.rootDir);
        if (res && (res.prompt || res.focusFiles.length > 0)) {
          return {
            source: adapter.name,
            prompt: res.prompt,
            focusFiles: res.focusFiles,
            updatedAt: res.updatedAt,
          };
        }
      } catch {
        // Never allow passive observer failure to impact companion stability
      }
    }
    return null;
  }
}
