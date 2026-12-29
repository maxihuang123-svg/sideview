import fs from "node:fs";
import path from "node:path";
import { serviceUrl } from "../serviceUrl.js";
import { internalPath } from "../projectPaths.js";
import { findLocalChromiumPath, isPlaywrightCoreInstalled } from "../observers/visualSnapshot.js";

export interface DoctorCommandOptions {
  targetDir: string;
  json?: boolean;
  probe?: boolean;
}

export interface DoctorCheck {
  id: string;
  label: string;
  /** "optional" means a nice-to-have is missing; only "problem" stops Sideview from working. */
  status: "ok" | "optional" | "problem";
  detail: string;
  data?: Record<string, unknown>;
}

export interface DoctorReport {
  ok: boolean;
  projectRoot: string;
  checks: DoctorCheck[];
}

const MIN_NODE_MAJOR = 20;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function checkNode(): DoctorCheck {
  const supported = Number(process.versions.node.split(".")[0]) >= MIN_NODE_MAJOR;
  return {
    id: "node",
    label: "Node.js",
    status: supported ? "ok" : "problem",
    detail: supported
      ? `Version ${process.versions.node}`
      : `Version ${process.versions.node} is too old. Sideview needs ${MIN_NODE_MAJOR} or newer`,
  };
}

async function checkWatcher(): Promise<DoctorCheck> {
  const base = { id: "watcher", label: "File watching" };
  try {
    await import("@parcel/watcher");
    return { ...base, status: "ok", detail: "Fast native watcher", data: { backend: "@parcel/watcher" } };
  } catch {
    return {
      ...base,
      status: "optional",
      detail: "Using Node's built-in watcher (@parcel/watcher is not available here)",
      data: { backend: "fs.watch" },
    };
  }
}

async function checkParser(): Promise<DoctorCheck> {
  const base = { id: "parser", label: "Code reading" };
  try {
    const { parseSync } = await import("oxc-parser");
    parseSync("check.ts", "export const ready: boolean = true;");
    return { ...base, status: "ok", detail: "oxc-parser works" };
  } catch {
    return { ...base, status: "problem", detail: "oxc-parser could not start. Try reinstalling Sideview" };
  }
}

/** Loaded on demand, because a broken parser install would otherwise stop the doctor itself. */
async function checkProject(rootDir: string, probe: boolean): Promise<DoctorCheck[]> {
  try {
    const [{ RepoAnalyzer }, { DevServerObserver }] = await Promise.all([
      import("../analyzer/index.js"),
      import("../observers/devServerDetector.js"),
    ]);
    const snapshot = new RepoAnalyzer(rootDir).indexAll();
    const counts = {
      nodes: snapshot.nodes.size,
      routes: snapshot.discoveredRoutes.length,
      entities: snapshot.entities.length,
    };
    const preview = await new DevServerObserver({
      rootDir,
      selfPort: 0,
      autoDetect: probe,
    }).refresh(snapshot, true);

    return [
      {
        id: "project",
        label: "Project",
        status: counts.nodes > 0 ? "ok" : "optional",
        detail:
          counts.nodes > 0
            ? `Found ${plural(counts.nodes, "building block")}, ${plural(counts.routes, "screen")}, ${plural(counts.entities, "data model")}`
            : "No code recognized yet. Sideview fills in as files appear",
        data: counts,
      },
      {
        id: "dev-server",
        label: "Live app",
        status: preview.available && preview.embeddable ? "ok" : "optional",
        detail: !probe ? "Not probed. Use doctor --probe to check common local ports" : !preview.available
          ? "No running dev server found. Start your app to unlock the live preview"
          : preview.embeddable
            ? `Running at ${preview.baseUrl} and can be shown in the sidebar`
            : `Running at ${preview.baseUrl}, but it cannot be shown in the sidebar: ${preview.embedBlockReason}`,
        data: {
          reachable: preview.available,
          embeddable: preview.embeddable,
          authBlocked: preview.authBlocked ?? false,
          url: preview.baseUrl,
        },
      },
    ];
  } catch {
    return [{ id: "project", label: "Project", status: "problem", detail: "The project could not be analyzed" }];
  }
}

function checkT3Action(rootDir: string): DoctorCheck {
  const base = { id: "t3-action", label: "T3 Code button" };
  const missing: DoctorCheck = { ...base, status: "optional", detail: "Not set up. Run: sideview init" };
  let raw: string;
  try {
    raw = fs.readFileSync(internalPath(rootDir, ".t3/t3.json"), "utf8");
  } catch {
    return missing;
  }
  try {
    const { scripts } = JSON.parse(raw) as { scripts?: Array<{ id?: string } | null> };
    const present = Array.isArray(scripts) && scripts.some((s) => s?.id === "sideview");
    return present ? { ...base, status: "ok", detail: "Set up in .t3/t3.json" } : missing;
  } catch {
    return { ...base, status: "optional", detail: ".t3/t3.json is not valid JSON" };
  }
}

async function checkOllama(probe: boolean): Promise<DoctorCheck> {
  if (!probe) return {
    id: "ollama", label: "Local AI (Ollama)", status: "optional",
    detail: "Not probed. Use doctor --probe to check local Ollama",
  };
  const { listLocalOllamaModels } = await import("../server.js");
  const host = serviceUrl(process.env.SIDEVIEW_OLLAMA_HOST?.trim() || "http://127.0.0.1:11434", true);
  const { reachable, models } = await listLocalOllamaModels(host);
  return {
    id: "ollama",
    label: "Local AI (Ollama)",
    status: reachable && models.length > 0 ? "ok" : "optional",
    detail: !reachable
      ? "Not running. The built-in rules work without it"
      : models.length > 0
        ? `Running with ${plural(models.length, "model")}: ${models.slice(0, 4).join(", ")}${models.length > 4 ? ", …" : ""}`
        : "Running, but no models are installed",
    data: { reachable, host, models },
  };
}

function checkSnapshots(): DoctorCheck {
  const chromiumPath = findLocalChromiumPath();
  const playwrightCore = isPlaywrightCoreInstalled();
  return {
    id: "snapshots",
    label: "Before/after images",
    status: chromiumPath && playwrightCore ? "ok" : "optional",
    detail: !playwrightCore
      ? `Needs the optional playwright-core package${chromiumPath ? " (Chrome was found)" : " and Chrome"}`
      : chromiumPath
        ? "Ready"
        : "playwright-core is installed, but no Chrome or Chromium was found",
    data: { chromiumPath, playwrightCore },
  };
}

function formatReport(report: DoctorReport): string {
  const symbols: Record<DoctorCheck["status"], string> = { ok: "✓", optional: "○", problem: "✗" };
  const width = Math.max(...report.checks.map((c) => c.label.length));
  const rows = report.checks.map((c) => `  ${symbols[c.status]} ${c.label.padEnd(width)}  ${c.detail}`);
  const summary = report.ok
    ? "Sideview is ready to use. Items marked ○ are optional."
    : "Sideview cannot run properly until the items marked ✗ are fixed.";
  return `\n  Sideview checkup for ${report.projectRoot}\n\n${rows.join("\n")}\n\n  ${summary}\n`;
}

/** Read-only checkup: looks at this machine and project, changes nothing, contacts only local addresses. */
export async function runDoctorCommand(options: DoctorCommandOptions): Promise<DoctorReport> {
  const projectRoot = path.resolve(options.targetDir);
  if (!fs.existsSync(projectRoot) || !fs.statSync(projectRoot).isDirectory()) {
    throw new Error(`Folder not found: ${projectRoot}`);
  }

  const parser = await checkParser();
  const checks: DoctorCheck[] = [
    checkNode(),
    await checkWatcher(),
    parser,
    ...(parser.status === "ok" ? await checkProject(projectRoot, options.probe === true) : []),
    checkT3Action(projectRoot),
    await checkOllama(options.probe === true),
    checkSnapshots(),
  ];
  const report: DoctorReport = {
    ok: checks.every((c) => c.status !== "problem"),
    projectRoot,
    checks,
  };
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return report;
}
