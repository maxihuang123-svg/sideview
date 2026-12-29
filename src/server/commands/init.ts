import fs from "node:fs";
import { internalPath } from "../projectPaths.js";
import path from "node:path";

export interface InitCommandOptions {
  targetDir: string;
  port: number;
  dryRun?: boolean;
}

export interface InitCommandResult {
  configPath: string;
  action: "created" | "updated" | "unchanged";
  dryRun: boolean;
  /** The full content of `.t3/t3.json` as written, or as it would be written in a dry run. */
  config: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readExistingConfig(configPath: string): { raw: string; config: Record<string, unknown> } | null {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (!raw.trim()) return { raw, config: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error(`${configPath} is not valid JSON, so it was left untouched. Fix it and run this again.`);
  }
  if (!isRecord(parsed) || (parsed.scripts !== undefined && !Array.isArray(parsed.scripts))) {
    throw new Error(`${configPath} has an unexpected layout, so it was left untouched.`);
  }
  return { raw, config: parsed };
}

/**
 * Adds the one-click Sideview action to a project's `.t3/t3.json`. Every other key and script is kept
 * as it is, and a file that cannot be understood is never overwritten.
 */
export async function runInitCommand(options: InitCommandOptions): Promise<InitCommandResult> {
  const targetDir = path.resolve(options.targetDir);
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new Error(`Folder not found: ${targetDir}`);
  }

  const configPath = internalPath(targetDir, ".t3/t3.json");
  const existing = readExistingConfig(configPath);
  const action = {
    id: "sideview",
    name: "Sideview Companion",
    command: `sideview . --port ${options.port} --strict-port`,
    previewUrl: `http://localhost:${options.port}`,
    autoOpenPreview: true,
  };

  const scripts = [...((existing?.config.scripts as unknown[] | undefined) ?? [])];
  const index = scripts.findIndex((s) => isRecord(s) && s.id === action.id);
  const current = scripts[index];
  if (isRecord(current)) scripts[index] = { ...current, ...action };
  else scripts.push(action);
  const config = { ...existing?.config, scripts };

  const alreadyCurrent = existing !== null && JSON.stringify(existing.config) === JSON.stringify(config);
  const result: InitCommandResult = {
    configPath,
    action: alreadyCurrent ? "unchanged" : existing ? "updated" : "created",
    dryRun: Boolean(options.dryRun),
    config,
  };

  const indent = existing?.raw.match(/^[{[]\s*?\n([ \t]+)/)?.[1] ?? 2;
  const content = JSON.stringify(config, null, indent) + "\n";

  if (options.dryRun) {
    console.log(`Dry run, nothing was written. Sideview action for ${configPath}\n\n${JSON.stringify(action, null, 2)}`);
    return result;
  }
  if (result.action === "unchanged") {
    console.log(`Sideview is already set up in ${configPath}`);
    return result;
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, content, "utf8");
  console.log(`${existing ? "Updated" : "Created"} ${configPath}\nOpen this project in T3 Code and run "Sideview Companion".`);
  return result;
}
