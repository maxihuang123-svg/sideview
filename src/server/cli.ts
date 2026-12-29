#!/usr/bin/env node
import path from "node:path";
import { createRequire } from "node:module";
import fs from "node:fs";
import { createActivityDemo } from "./activityDemo.js";

// The heavier modules load on demand, so `sideview doctor` can still report a broken install

interface CliArgs {
  targetDir: string;
  port: number;
  strictPort: boolean;
  dryRun: boolean;
  json: boolean;
  previewUrl: string | null;
  enableAgentContext: boolean;
  activityOnly: boolean;
  activityDemo: boolean;
  autoPreview: boolean;
  enableGit: boolean;
  enableTraces: boolean;
  cache: boolean;
  probe: boolean;
  demo: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let targetDir = process.cwd();
  let port = Number(process.env.SIDEVIEW_PORT || 4310);
  let previewUrl: string | null = process.env.SIDEVIEW_PREVIEW_URL || null;
  let enableAgentContext = false;
  let autoPreview = false;
  let enableGit = false;
  let enableTraces = false;
  let cache = true;
  let probe = false;
  let demo = false;
  let activityDemo = true;
  let activityOnly = false;
  let help = false;
  let strictPort = false;
  let dryRun = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--demo") {
      demo = true;
      if (argv[i + 1] === "activity" || argv[i + 1] === "shop") activityDemo = argv[++i] === "activity";
    } else if (arg === "--port" || arg === "-p") {
      const next = Number(argv[++i]);
      if (!Number.isInteger(next) || next < 0 || next > 65535) throw new Error("Expected a port from 0 to 65535.");
      port = next;
    } else if (arg === "--strict-port") {
      strictPort = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--preview-url") {
      previewUrl = argv[++i] ?? null;
      if (!previewUrl || previewUrl.startsWith("-")) throw new Error("Expected a URL after --preview-url.");
    } else if (arg === "--auto-preview") {
      autoPreview = true;
    } else if (arg === "--probe") {
      probe = true;
    } else if (arg === "--git") {
      enableGit = true;
    } else if (arg === "--traces") {
      enableTraces = true;
    } else if (arg === "--no-cache") {
      cache = false;
    } else if (arg === "--agent-activity") {
      enableAgentContext = true;
      activityOnly = true;
    } else if (arg === "--agent-context") {
      enableAgentContext = true;
    } else if (arg === "--no-agent-context") {
      enableAgentContext = false;
    } else if (!arg.startsWith("-")) {
      targetDir = path.resolve(arg);
    } else {
      throw new Error("Unknown option. Run sideview --help for usage.");
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Expected a port from 0 to 65535.");
  if (argv.includes("--no-agent-context")) enableAgentContext = false;
  return { targetDir, port, strictPort, dryRun, json, previewUrl, enableAgentContext, demo, help,
    autoPreview, enableGit, enableTraces, cache, probe, activityOnly, activityDemo };
}

function printHelp(): void {
  console.log(`
sideview — see what your agents are working on in plain language

Usage:
  sideview [directory] [options]                 Watch this project (default: current folder)
  sideview --demo                               Follow two simulated agents organizing an open day
  sideview --demo shop                          Step through a simulated shop, offline
  sideview init [directory] [--port 4310] [--dry-run]   Add the .t3/t3.json action
  sideview doctor [directory] [--json] [--probe]       Check setup, optionally probe local services

Options:
  -p, --port <number>       Serve on loopback (default: 4310, 0 picks a free port)
  --strict-port             Fail if the selected port is busy
  --agent-activity          Read recent local Codex and Claude Code session logs to summarize
                            actions. Hides prompts and commands. Overrides --agent-context.
  --agent-context           Include actions plus Claude Code, Codex, OpenCode and Cursor
                            hints and Git goals. May show prompt text in this browser.
  --no-agent-context        Keep session access off (default, overrides both session flags)
  --git                     Include Git branch and working tree counts (off by default)
  --traces                  Accept local OpenTelemetry JSON on /v1/traces (off by default)
  --preview-url <url>       Connect to a local HTTP(S) or remote HTTPS app
  --auto-preview            Probe common local dev ports (off by default)
  --no-cache                Skip .sideview-cache reads and writes, disable screenshots
  --demo [activity|shop]    Use temporary synthetic data only. Defaults to activity.
  -v, --version             Print the package version
  -h, --help                Show this help

Project files and offline labels by default. No automatic port probing.
Use Privacy & settings to stop session access, switch to Rules or disconnect the preview.
SIDEVIEW_PORT and SIDEVIEW_PREVIEW_URL set the port and explicit preview.
Optional translator (also in Settings):
  SIDEVIEW_AI_PROVIDER      rules (default), ollama, openai, anthropic or gemini
  SIDEVIEW_AI_API_KEY       Key for the selected cloud provider, never activates one alone
  SIDEVIEW_AI_MODEL         Optional model name
  SIDEVIEW_AI_BASE_URL      Optional OpenAI-compatible HTTPS or loopback endpoint
  SIDEVIEW_OLLAMA_MODEL     Model for the ollama provider
  SIDEVIEW_OLLAMA_HOST      Local Ollama address (default: http://127.0.0.1:11434)
`.trim());
}

/** Returns the exit code, or null when the arguments ask for the normal server mode. */
async function runSubcommand(argv: string[]): Promise<number | null> {
  const [name, ...rest] = argv;
  if (name !== "init" && name !== "doctor") return null;
  const args = parseArgs(rest);
  if (args.help) {
    printHelp();
    return 0;
  }
  try {
    if (name === "init") {
      if (!args.port) throw new Error("Choose a fixed port from 1 to 65535 for the T3 action.");
      const { runInitCommand } = await import("./commands/init.js");
      await runInitCommand({ targetDir: args.targetDir, port: args.port, dryRun: args.dryRun });
      return 0;
    }
    const { runDoctorCommand } = await import("./commands/doctor.js");
    const report = await runDoctorCommand({ targetDir: args.targetDir, json: args.json, probe: args.probe });
    return report.ok ? 0 : 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(createRequire(import.meta.url)("../../package.json").version);
    return;
  }
  const exitCode = await runSubcommand(argv);
  if (exitCode !== null) {
    process.exitCode = exitCode;
    return;
  }

  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  const [{ createLiveDemoSession }, { CompanionEngine }, { startSideviewServer }] = await Promise.all([
    import("./demo.js"),
    import("./engine.js"),
    import("./server.js"),
  ]);

  if (!args.demo && !fs.statSync(args.targetDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("Project directory not found.");
  }
  const demoSession = !args.demo ? null : args.activityDemo ? createActivityDemo() : await createLiveDemoSession();

  const engine = new CompanionEngine({
    rootDir: demoSession ? demoSession.rootDir : args.targetDir,
    port: args.port,
    previewUrl: demoSession ? demoSession.previewUrl : args.previewUrl,
    enableAgentContext: demoSession ? false : args.enableAgentContext,
    activityOnly: args.activityOnly,
    enableGit: args.enableGit,
    enableTraces: args.enableTraces,
    autoPreview: args.autoPreview,
    cache: args.cache,
    decisionCooldownMs: demoSession ? 0 : 3500,
    demoMode: Boolean(demoSession),
  });

  await engine.start();
  if (demoSession) await demoSession.startLoop(engine);

  const httpServer = await startSideviewServer({
    engine,
    port: args.port,
    strictPort: args.strictPort,
    onDemoTrigger: demoSession
      ? async (action) => {
          if (action === "restart") await demoSession!.restart();
          else await demoSession!.advance();
        }
      : undefined,
  }).catch(async (err) => {
    await engine.stop();
    await demoSession?.stop();
    throw err;
  });

  const translator = engine.getState().translator;
  const translatorLabel =
    translator.mode === "rules"
      ? "Rules (zero-setup)"
      : `${translator.mode} (${translator.modelName})`;

  if (httpServer.fellBackFromPort !== undefined) {
    console.log(`\n  Port ${httpServer.fellBackFromPort} busy — running on ${httpServer.url}`);
  }
  console.log(`\n  sideview is live at ${httpServer.url}${demoSession ? "  [SIMULATED DEMO]" : ""}`);
  const state = engine.getState();
  console.log(`  Watching:   ${demoSession ? (args.activityDemo ? "Open day" : "SoundShop") + " · temporary files" : engine.rootDir}`);
  console.log(`  Sessions:   ${!state.agentContextEnabled ? "off" : state.activityOnly
    ? "ON · local action summaries only · stop in Settings" : "ON · actions, prompts and file hints · stop in Settings"}`);
  console.log(`  Git status: ${state.gitEnabled ? "on" : "off"}`);
  console.log(`  Traces:     ${state.tracesEnabled ? "on · POST /v1/traces" : "off"}`);
  console.log(`  Preview:    ${demoSession?.previewUrl ? "built-in shop" : state.preview.autoDetect ? "local discovery" : state.preview.baseUrl ? "configured URL" : "off"}`);
  console.log(`  Cache:      ${state.cacheEnabled ? demoSession ? "temporary" : ".sideview-cache (on use)" : "off"}`);
  console.log(`  Translator: ${translatorLabel}\n`);

  const shutdown = async () => {
    await httpServer.close();
    await engine.stop();
    if (demoSession) await demoSession.stop();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err: NodeJS.ErrnoException) => {
  if (err?.code === "EADDRINUSE") {
    console.error("That port is already in use. Pick another with --port, or drop --strict-port.");
    process.exit(1);
  }
  console.error("Sideview failed to start:", err.code || (err instanceof TypeError ? "Invalid configuration" : err.message));
  process.exit(1);
});
