import fs from "node:fs";
import path from "node:path";
import { isSideviewBenchmark, projectPath } from "./projectPaths.js";

export type FileChangeKind = "create" | "update" | "delete";

export interface FileChangeEvent {
  relativePath: string;
  absolutePath: string;
  kind: FileChangeKind;
  timestamp: number;
}

export const IGNORED_DIR_NAMES = new Set([
  ".git",
  ".claude",
  ".codex",
  ".cursor",
  ".opencode",
  ".t3",
  ".local",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".sideview-cache",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "coverage",
  ".idea",
  ".vscode",
  ".gradle",
  ".expo",
  "Pods",
  "DerivedData",
]);

const IGNORED_FILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  ".DS_Store",
]);

export function shouldIgnoreRelativePath(relPath: string): boolean {
  if (isSideviewBenchmark(relPath)) return false;
  const parts = relPath.replace(/\\/g, "/").split("/");
  if (parts.some((part) => !part || part.startsWith(".") || IGNORED_DIR_NAMES.has(part))) return true;
  const base = parts[parts.length - 1];
  if (IGNORED_FILE_NAMES.has(base)) return true;
  if (base.endsWith(".tmp") || base.endsWith(".swp") || base.endsWith("~")) return true;
  if (base.startsWith(".#")) return true;
  return false;
}

export function scanProjectFiles(rootDir: string, maxFiles = 2500): string[] {
  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0 && results.length < maxFiles) {
    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (relPath === ".sideview" || !shouldIgnoreRelativePath(relPath)) {
          stack.push(fullPath);
        }
      } else if (entry.isFile()) {
        if (!shouldIgnoreRelativePath(relPath)) {
          results.push(relPath);
          if (results.length >= maxFiles) break;
        }
      }
    }
  }
  return results.sort();
}

export interface RepoWatcherOptions {
  rootDir: string;
  debounceMs?: number;
  onBatch: (events: FileChangeEvent[]) => void;
}

/**
 * The native watcher reports real paths. A project opened through a symlink (including every macOS
 * temp folder) would otherwise produce paths outside the project and index each file twice.
 */
function resolveRealPath(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export class RepoWatcher {
  private readonly rootDir: string;
  private readonly debounceMs: number;
  private readonly onBatch: (events: FileChangeEvent[]) => void;
  private pending = new Map<string, FileChangeEvent>();
  private timer: NodeJS.Timeout | null = null;
  private subscription: { unsubscribe(): Promise<void> } | null = null;
  private fallbackWatcher: fs.FSWatcher | null = null;
  private paused = false;

  constructor(options: RepoWatcherOptions) {
    this.rootDir = resolveRealPath(path.resolve(options.rootDir));
    this.debounceMs = options.debounceMs ?? 320;
    this.onBatch = options.onBatch;
  }

  async start(): Promise<void> {
    try {
      const parcelWatcher = await import("@parcel/watcher");
      this.subscription = await parcelWatcher.subscribe(
        this.rootDir,
        (err, events) => {
          if (err || !events) return;
          for (const ev of events) {
            const rel = path.relative(this.rootDir, ev.path).replace(/\\/g, "/");
            if (shouldIgnoreRelativePath(rel)) continue;
            this.enqueue({
              relativePath: rel,
              absolutePath: ev.path,
              kind: ev.type,
              timestamp: Date.now(),
            });
          }
        },
        {
          ignore: Array.from(IGNORED_DIR_NAMES),
        }
      );
      return;
    } catch {
      // Fallback to native recursive fs.watch (supported on macOS/Windows/Node 20+)
    }

    this.fallbackWatcher = fs.watch(
      this.rootDir,
      { recursive: true },
      (_eventType, filename) => {
        if (!filename) return;
        const rel = filename.toString().replace(/\\/g, "/");
        if (shouldIgnoreRelativePath(rel)) return;
        const abs = projectPath(this.rootDir, rel, { internal: isSideviewBenchmark(rel), allowMissing: true });
        if (!abs) return;
        const exists = fs.existsSync(abs);
        this.enqueue({
          relativePath: rel,
          absolutePath: abs,
          kind: exists ? "update" : "delete",
          timestamp: Date.now(),
        });
      }
    );
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    if (!paused && this.pending.size > 0) {
      this.scheduleFlush();
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.subscription) {
      await this.subscription.unsubscribe();
      this.subscription = null;
    }
    if (this.fallbackWatcher) {
      this.fallbackWatcher.close();
      this.fallbackWatcher = null;
    }
  }

  private enqueue(event: FileChangeEvent): void {
    const existing = this.pending.get(event.relativePath);
    if (existing && existing.kind === "create" && event.kind === "update") {
      event.kind = "create";
    }
    this.pending.set(event.relativePath, event);
    if (!this.paused) {
      this.scheduleFlush();
    }
  }

  private scheduleFlush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.paused || this.pending.size === 0) return;
      const batch = Array.from(this.pending.values());
      this.pending.clear();
      this.onBatch(batch);
    }, this.debounceMs);
  }
}
