import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { CACHE_DIR_NAME, ensureCacheDir } from "./cacheDir.js";

export type SnapshotSlot = "before" | "after";

export interface SnapshotCaptureResult {
  ok: boolean;
  available: boolean;
  reason?: string;
}

export interface SnapshotStatus {
  snapshotAvailable: boolean;
  beforeSnapshotUrl: string | null;
  afterSnapshotUrl: string | null;
  snapshotUpdatedAt?: number;
}

/** The small part of the optional `playwright-core` API used here (it is not a hard dependency). */
interface PlaywrightCoreLike {
  chromium: {
    launch(options: { executablePath: string; headless: boolean; timeout: number; args: string[] }): Promise<{
      newPage(options: { viewport: { width: number; height: number } }): Promise<{
        goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
        waitForTimeout(ms: number): Promise<void>;
        screenshot(options: { type: "png"; timeout: number }): Promise<Buffer>;
      }>;
      close(): Promise<void>;
    }>;
  };
}

// Kept in a variable so TypeScript and bundlers treat the package as truly optional
const PLAYWRIGHT_MODULE: string = "playwright-core";
const MAC_CHROME_PATH = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const HEADLESS_SHELL_NAMES = new Set(["chrome-headless-shell", "chrome"]);
const AVAILABILITY_TTL_MS = 60_000;

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findExecutableInside(dir: string, depth = 0): string | null {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (HEADLESS_SHELL_NAMES.has(entry.name) && isExecutableFile(full)) return full;
  }
  if (depth >= 2) return null;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const hit = findExecutableInside(path.join(dir, entry.name), depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** Read-only lookup of a Chromium that already exists on this machine. Never downloads anything. */
export function findLocalChromiumPath(): string | null {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  if (isExecutableFile(MAC_CHROME_PATH)) return MAC_CHROME_PATH;

  const cacheRoot = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  let builds: Array<{ dir: string; revision: number }>;
  try {
    builds = fs
      .readdirSync(cacheRoot)
      .map((name) => ({ name, match: name.match(/^chromium_headless_shell-(\d+)/) }))
      .filter((e) => e.match !== null)
      .map((e) => ({ dir: path.join(cacheRoot, e.name), revision: Number(e.match![1]) }))
      .sort((a, b) => b.revision - a.revision);
  } catch {
    return null;
  }
  for (const build of builds) {
    const hit = findExecutableInside(build.dir);
    if (hit) return hit;
  }
  return null;
}

export function isPlaywrightCoreInstalled(): boolean {
  try {
    createRequire(import.meta.url).resolve(PLAYWRIGHT_MODULE);
    return true;
  } catch {
    return false;
  }
}

function firstLine(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.split(/\r?\n/)[0].trim().slice(0, 160) || "Unknown error";
}

/**
 * Optional before/after screenshots of the running app, taken only when the user asks.
 * Opens the app as an ordinary top-level page, so its security headers are left untouched.
 */
export class VisualSnapshotter {
  private readonly rootDir: string;
  private readonly snapshotDir: string;
  private inflight: Promise<SnapshotCaptureResult> | null = null;
  private availability: { value: boolean; checkedAt: number } | null = null;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
    this.snapshotDir = path.join(this.rootDir, CACHE_DIR_NAME, "snapshots");
  }

  /** `snapshotAvailable` means "this machine can take a snapshot"; the URLs say which images exist. */
  getSnapshotStatus(): SnapshotStatus {
    const before = this.getSnapshotPath("before");
    const after = this.getSnapshotPath("after");
    let updatedAt: number | undefined;
    if (after) {
      try {
        updatedAt = Math.round(fs.statSync(after).mtimeMs);
      } catch {
        updatedAt = undefined;
      }
    }
    return {
      snapshotAvailable: this.canCapture(),
      beforeSnapshotUrl: before ? "/api/preview/snapshot/before" : null,
      afterSnapshotUrl: after ? "/api/preview/snapshot/after" : null,
      snapshotUpdatedAt: updatedAt,
    };
  }

  getSnapshotPath(slot: SnapshotSlot): string | null {
    if (slot !== "before" && slot !== "after") return null;
    const candidate = path.join(this.snapshotDir, `${slot}.png`);
    try {
      // lstat, so a planted symlink can never make Sideview serve a file from elsewhere
      return fs.lstatSync(candidate).isFile() ? candidate : null;
    } catch {
      return null;
    }
  }

  async captureSnapshot(url: string): Promise<SnapshotCaptureResult> {
    if (this.inflight) return this.inflight;
    this.inflight = this.capture(url).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private canCapture(): boolean {
    const now = Date.now();
    if (!this.availability || now - this.availability.checkedAt > AVAILABILITY_TTL_MS) {
      this.availability = {
        value: isPlaywrightCoreInstalled() && findLocalChromiumPath() !== null,
        checkedAt: now,
      };
    }
    return this.availability.value;
  }

  private async capture(url: string): Promise<SnapshotCaptureResult> {
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, available: this.canCapture(), reason: "No live app address to capture yet" };
    }

    let playwright: PlaywrightCoreLike;
    try {
      const mod = (await import(PLAYWRIGHT_MODULE)) as PlaywrightCoreLike & { default?: PlaywrightCoreLike };
      playwright = mod.chromium ? mod : mod.default!;
      if (!playwright?.chromium) throw new Error("chromium launcher missing");
    } catch {
      return {
        ok: false,
        available: false,
        reason: "Snapshots need the optional playwright-core package (npm install playwright-core)",
      };
    }

    const executablePath = findLocalChromiumPath();
    if (!executablePath) {
      return { ok: false, available: false, reason: "No local Chrome or Chromium found for snapshots" };
    }

    let png: Buffer;
    let browser: Awaited<ReturnType<PlaywrightCoreLike["chromium"]["launch"]>> | null = null;
    try {
      browser = await playwright.chromium.launch({
        executablePath,
        headless: true,
        timeout: 15_000,
        // Without this, an installed desktop Chrome can hang on its first page load on some Macs
        args: ["--disable-gpu"],
      });
      const page = await browser.newPage({ viewport: { width: 1024, height: 720 } });
      await page.goto(url, { waitUntil: "load", timeout: 10_000 });
      await page.waitForTimeout(250);
      png = await page.screenshot({ type: "png", timeout: 10_000 });
    } catch (err) {
      return { ok: false, available: true, reason: `Could not capture the app: ${firstLine(err)}` };
    } finally {
      try {
        await browser?.close();
      } catch {
        // The browser may already be gone
      }
    }

    try {
      const dir = ensureCacheDir(this.rootDir, "snapshots");
      const afterPath = path.join(dir, "after.png");
      const pendingPath = path.join(dir, "after.png.tmp");
      // Write first, rotate second: a full disk must not cost the user the existing "after" image
      fs.writeFileSync(pendingPath, png);
      if (fs.existsSync(afterPath)) {
        fs.renameSync(afterPath, path.join(dir, "before.png"));
      }
      fs.renameSync(pendingPath, afterPath);
      return { ok: true, available: true };
    } catch (err) {
      return { ok: false, available: true, reason: `Could not save the snapshot: ${firstLine(err)}` };
    }
  }
}
