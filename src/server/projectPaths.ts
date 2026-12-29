import fs from "node:fs";
import path from "node:path";

/** The legacy project benchmark is the only dot-folder artifact accepted from a file event. */
export function isSideviewBenchmark(relative: string): boolean {
  return /^\.sideview[\\/]bench(?:marks?)?\.json$/i.test(relative);
}

/**
 * Resolve paths relative to the selected root, which may itself be a symlink.
 * Reject missing parents, links/junctions at any level, device paths, streams
 * and hidden files. Cache and T3 callers name their own fixed hidden paths.
 */
export function projectPath(
  rootDir: string,
  relative: string,
  options: { internal?: boolean; allowMissing?: boolean } = {}
): string | null {
  const parts = relative.split(/[\\/]/);
  if (parts.some((part) =>
    !part || part === "." || part === ".." || part.includes(":") || part.includes("\0") ||
    (!options.internal && part.startsWith(".")) ||
    (process.platform === "win32" && /[. ]$/.test(part))
  )) return null;

  let current = path.resolve(rootDir);
  for (const part of parts) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    } catch (error) {
      if (!options.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return current;
}

/** Fixed names within a private directory. Never follow a planted link on reads or writes. */
export function internalPath(rootDir: string, relative: string): string {
  const safe = projectPath(rootDir, relative, { internal: true, allowMissing: true });
  if (!safe) throw new Error("Sideview cannot use a linked or inaccessible project path.");
  return safe;
}
