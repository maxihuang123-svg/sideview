import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { internalPath } from "../projectPaths.js";

export const CACHE_DIR_NAME = ".sideview-cache";

/**
 * Creates `<rootDir>/.sideview-cache/<sub>` on first real use. The folder ignores itself in Git,
 * so watching a project never adds untracked files to the user's working tree.
 */
export function ensureCacheDir(rootDir: string, sub = ""): string {
  const target = internalPath(rootDir, path.join(CACHE_DIR_NAME, sub));
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const ignoreFile = internalPath(rootDir, path.join(CACHE_DIR_NAME, ".gitignore"));
  if (!fs.existsSync(ignoreFile)) {
    fs.writeFileSync(ignoreFile, "*\n", { flag: "wx", mode: 0o600 });
  }
  return target;
}

/** Exclusive creation avoids following links or overwriting another pending write. */
export function writeCacheFile(dir: string, name: string, content: Buffer | string, rotateTo?: string): void {
  const target = internalPath(dir, name);
  const previous = rotateTo ? internalPath(dir, rotateTo) : null;
  const temp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
  try {
    if (previous && fs.existsSync(target)) fs.renameSync(target, previous);
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
