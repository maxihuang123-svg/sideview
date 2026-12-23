import fs from "node:fs";
import path from "node:path";

export const CACHE_DIR_NAME = ".sideview-cache";

/**
 * Creates `<rootDir>/.sideview-cache/<sub>` on first real use. The folder ignores itself in Git,
 * so watching a project never adds untracked files to the user's working tree.
 */
export function ensureCacheDir(rootDir: string, sub = ""): string {
  const base = path.join(rootDir, CACHE_DIR_NAME);
  const target = path.join(base, sub);
  fs.mkdirSync(target, { recursive: true });
  const ignoreFile = path.join(base, ".gitignore");
  if (!fs.existsSync(ignoreFile)) {
    fs.writeFileSync(ignoreFile, "*\n", "utf8");
  }
  return target;
}
