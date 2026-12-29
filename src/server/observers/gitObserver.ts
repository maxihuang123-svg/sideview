import { execFileSync } from "node:child_process";
import type { GitSummary } from "../../shared/types.js";

export interface GitFileDelta {
  filePath: string;
  status: "added" | "modified";
}

export interface GitSnapshot {
  summary: GitSummary;
  dirtyFiles: Map<string, "added" | "modified">;
}

/** Without this, even `git status` may rewrite the project's index file. Sideview only ever reads. */
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

/**
 * Lightweight, read-only Git working-tree observer.
 * Lets Sideview immediately highlight everything the coding agent has already created
 * or modified even if you launch Sideview halfway through a task.
 */
export class GitObserver {
  private readonly rootDir: string;
  private lastReadAt = 0;
  private cached: GitSnapshot = {
    summary: {
      isRepo: false,
      branch: null,
      changedFiles: 0,
      addedLines: 0,
      deletedLines: 0,
    },
    dirtyFiles: new Map(),
  };

  constructor(rootDir: string, private readonly enabled = true) {
    this.rootDir = rootDir;
  }

  read(force = false): GitSnapshot {
    if (!this.enabled) return this.cached;
    const now = Date.now();
    if (!force && now - this.lastReadAt < 2500) {
      return this.cached;
    }
    this.lastReadAt = now;

    try {
      const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: this.rootDir,
        encoding: "utf8",
        timeout: 450,
        stdio: ["ignore", "pipe", "ignore"],
        env: GIT_ENV,
      }).trim();

      const statusOut = execFileSync("git", ["-c", "core.fsmonitor=false", "status", "--porcelain", "-uall", "--ignore-submodules=all", "--", "."], {
        cwd: this.rootDir,
        encoding: "utf8",
        timeout: 600,
        stdio: ["ignore", "pipe", "ignore"],
        env: GIT_ENV,
      });

      const dirtyFiles = new Map<string, "added" | "modified">();
      for (const line of statusOut.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const code = line.slice(0, 2);
        let rel = line.slice(3).trim();
        // Handle renames ("old -> new")
        const arrowIdx = rel.indexOf(" -> ");
        if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4).trim();
        rel = rel.replace(/^"|"$/g, "").replace(/\\/g, "/");
        if (!rel) continue;
        if (code.includes("?") || code.includes("A")) {
          dirtyFiles.set(rel, "added");
        } else if (!code.includes("D")) {
          dirtyFiles.set(rel, "modified");
        }
      }

      let addedLines = 0;
      let deletedLines = 0;
      try {
        const diffOut = execFileSync("git", ["-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "--numstat", "--ignore-submodules=all", "--", "."], {
          cwd: this.rootDir,
          encoding: "utf8",
          timeout: 600,
          stdio: ["ignore", "pipe", "ignore"],
          env: GIT_ENV,
        });
        for (const line of diffOut.split(/\r?\n/)) {
          const parts = line.split("\t");
          if (parts.length >= 2) {
            const add = Number(parts[0]);
            const del = Number(parts[1]);
            if (Number.isFinite(add)) addedLines += add;
            if (Number.isFinite(del)) deletedLines += del;
          }
        }
      } catch {
        // Fresh repo without HEAD commit may not support git diff
      }

      this.cached = {
        summary: {
          isRepo: true,
          branch: branch || null,
          changedFiles: dirtyFiles.size,
          addedLines,
          deletedLines,
        },
        dirtyFiles,
      };
    } catch {
      this.cached = {
        summary: {
          isRepo: false,
          branch: null,
          changedFiles: 0,
          addedLines: 0,
          deletedLines: 0,
        },
        dirtyFiles: new Map(),
      };
    }

    return this.cached;
  }
}
