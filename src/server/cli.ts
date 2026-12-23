#!/usr/bin/env node
import path from "node:path";
import type { DemoSession } from "./demo.js";

// The heavier modules load on demand, so `sideview doctor` can still report a broken install

interface CliArgs {
  targetDir: string;
  port: number;
  strictPort: boolean;
  dryRun: boolean;
  json: boolean;
  previewUrl: string | null;
  enableAgentContext: boolean;
  demo: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let targetDir = process.cwd();
  let port = Number(process.env.SIDEVIEW_PORT || 4310);
  let previewUrl: string | null = process.env.SIDEVIEW_PREVIEW_URL || null;
  let enableAgentContext = true;
  let demo = false;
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
    } else if (arg === "--port" || arg === "-p") {
      const next = Number(argv[++i]);
      if (Number.isInteger(next) && next >= 0 && next <= 65535) port = next;
    } else if (arg === "--strict-port") {
      strictPort = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--preview-url") {
      previewUrl = argv[++i] ?? null;
    } else if (arg === "--no-agent-context") {
      enableAgentContext = false;
    } else if (!arg.startsWith("-")) {
      targetDir = path.resolve(arg);
    }
  }

  return { targetDir, port, strictPort, dryRun, json, previewUrl, enableAgentContext, demo, help };
}

function printHelp(): void {
  console.log(`
sideview — real-time visual companion for AI coding agents

Usage:
  sideview [directory] [options]
  sideview init [directory] [--port 4310] [--dry-run]    Add the one-click action to .t3/t3.json
  sideview doctor [directory] [--json]                   Check that everything Sideview uses is ready

Options:
  -p, --port <number>       Local port to serve Sideview on (default: 4310, or the next free one)
  --strict-port             Stop instead of choosing another port when the port is busy
  --preview-url <url>       Explicit frontend dev server URL (auto-detected if omitted)
  --demo                    Run a live end-to-end simulated full-stack agent session
  --no-agent-context        Watch repository files only (disable passive local prompt reading)
  -h, --help                Show this help

Optional independent AI translator (0 coding-agent tokens — also configurable in-app):
  SIDEVIEW_AI_PROVIDER      rules, ollama, openai, anthropic or gemini
  SIDEVIEW_AI_API_KEY       API key for the chosen cloud provider (default provider: openai)
  SIDEVIEW_AI_MODEL         Model name (each provider has a small, fast default)
  SIDEVIEW_AI_BASE_URL      Custom address for OpenAI-compatible APIs (default: https://api.openai.com/v1)
  SIDEVIEW_OLLAMA_MODEL     Use a local Ollama model (e.g. qwen2.5:3b)
  SIDEVIEW_OLLAMA_HOST      Custom Ollama address (default: http://127.0.0.1:11434)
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
      const { runInitCommand } = await import("./commands/init.js");
      await runInitCommand({ targetDir: args.targetDir, port: args.port, dryRun: args.dryRun });
      return 0;
    }
    const { runDoctorCommand } = await import("./commands/doctor.js");
    const report = await runDoctorCommand({ targetDir: args.targetDir, json: args.json });
    return report.ok ? 0 : 1;
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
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

  let demoSession: DemoSession | null = null;
  if (args.demo) {
    demoSession = await createLiveDemoSession();
  }

  const engine = new CompanionEngine({
    rootDir: demoSession ? demoSession.rootDir : args.targetDir,
    port: args.port,
    previewUrl: demoSession ? demoSession.previewUrl : args.previewUrl,
    enableAgentContext: demoSession ? false : args.enableAgentContext,
    decisionCooldownMs: demoSession ? 800 : 3500,
    demoMode: Boolean(demoSession),
  });

  await engine.start();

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
  });

  if (demoSession) {
    demoSession.startLoop(engine);
  }

  const translator = engine.getState().translator;
  const translatorLabel =
    translator.mode === "rules"
      ? "Rules (zero-setup)"
      : `${translator.mode} (${translator.modelName})`;

  if (httpServer.fellBackFromPort !== undefined) {
    console.log(`\n  Port ${httpServer.fellBackFromPort} busy — running on ${httpServer.url}`);
  }
  console.log(`\n  sideview is live at ${httpServer.url}${demoSession ? "  [LIVE DEMO]" : ""}`);
  console.log(`  Watching:   ${engine.rootDir}`);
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
  console.error("Sideview failed to start:", err);
  process.exit(1);
});
