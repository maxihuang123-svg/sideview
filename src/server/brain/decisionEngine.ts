import type {
  ControlState,
  DataModelState,
  PreviewState,
  SpeedState,
  ViewMode,
  VisualizationCandidate,
} from "../../shared/types.js";
import type { RepoGraphSnapshot } from "../analyzer/index.js";

export interface DecisionInput {
  snapshot: RepoGraphSnapshot;
  preview: PreviewState;
  dataModel?: DataModelState;
  speed: SpeedState;
  control: ControlState;
  recentBatchFiles: string[];
  now?: number;
}

export interface DecisionOutput {
  activeMode: ViewMode;
  recommendedMode: ViewMode;
  reason: string;
  availableModes: ViewMode[];
  candidates: VisualizationCandidate[];
}

function classifyFileDomain(filePath: string): "ui" | "backend" | "schema" | "benchmark" | "other" {
  const lower = filePath.replace(/\\/g, "/").toLowerCase();
  if (lower.includes("bench") && lower.endsWith(".json")) return "benchmark";
  if (
    lower.endsWith(".prisma") ||
    lower.endsWith(".sql") ||
    (lower.includes("schema") && (lower.endsWith(".ts") || lower.endsWith(".js")))
  ) {
    return "schema";
  }
  if (
    lower.endsWith(".css") ||
    lower.endsWith(".scss") ||
    lower.endsWith(".sass") ||
    lower.endsWith(".html") ||
    lower.endsWith(".tsx") ||
    lower.endsWith(".jsx") ||
    lower.includes("/components/") ||
    lower.includes("/pages/") ||
    lower.includes("/screens/") ||
    lower.includes("/styles/")
  ) {
    return "ui";
  }
  if (
    lower.includes("/api/") ||
    lower.includes("/routes/") ||
    lower.includes("/server/") ||
    lower.includes("/services/") ||
    lower.includes("/db/") ||
    lower.endsWith(".ts") ||
    lower.endsWith(".py") ||
    lower.endsWith(".go") ||
    lower.endsWith(".rs")
  ) {
    return "backend";
  }
  return "other";
}

/**
 * Deterministic view selector with anti-flicker hysteresis.
 * Ensures the sidebar switches smoothly only on meaningful shifts, never oscillates rapidly,
 * and strictly honors Pin and Manual mode controls.
 */
export class DecisionEngine {
  private currentMode: ViewMode = "blueprint";
  private lastSwitchAt = 0;
  private readonly cooldownMs: number;
  private readonly switchMargin: number;

  constructor(options: { cooldownMs?: number; switchMargin?: number } = {}) {
    this.cooldownMs = options.cooldownMs ?? 3500;
    this.switchMargin = options.switchMargin ?? 15;
  }

  decide(input: DecisionInput): DecisionOutput {
    const now = input.now ?? Date.now();
    const dataAvailable = Boolean(input.dataModel?.available && input.dataModel.entities.length > 0);
    const availableModes: ViewMode[] = ["blueprint"];
    if (input.preview.available || input.preview.detectedSource === "manual") {
      availableModes.push("preview");
    }
    if (dataAvailable) {
      availableModes.push("data");
    }
    if (input.speed.available && input.speed.latest) {
      availableModes.push("speed");
    }

    const recentDomains = input.recentBatchFiles.map(classifyFileDomain);
    const uiCount = recentDomains.filter((d) => d === "ui").length;
    const backendCount = recentDomains.filter((d) => d === "backend").length;
    const schemaCount = recentDomains.filter((d) => d === "schema").length;
    const benchCount = recentDomains.filter((d) => d === "benchmark").length;

    const blueprintScore =
      50 +
      backendCount * 24 +
      (input.snapshot.edges.length > 0 ? 12 : 0) +
      (uiCount > 0 && backendCount > 0 ? 18 : 0) +
      (schemaCount > 0 && backendCount > 0 ? 18 : 0) +
      (input.preview.available && !input.preview.embeddable ? 25 : 0);

    const previewAvailable = input.preview.available && input.preview.embeddable;
    const previewScore = previewAvailable
      ? 35 +
        uiCount * 30 -
        backendCount * 12 -
        schemaCount * 10 +
        (input.preview.buildStatus === "updating" ? -15 : 10)
      : 0;

    // Show Data Model automatically when schema files are the sole focus of an edit batch
    const dataScore = dataAvailable
      ? schemaCount > 0 && backendCount === 0 && uiCount === 0
        ? 82 + schemaCount * 12
        : 28
      : 0;

    const freshBench =
      input.speed.available &&
      input.speed.latest !== null &&
      now - input.speed.latest.measuredAt < 60_000;
    const speedScore = freshBench
      ? 88 + benchCount * 20 + (input.speed.latest?.noisy ? -10 : 10)
      : input.speed.available
        ? 30
        : 0;

    const candidates: VisualizationCandidate[] = [
      {
        mode: "blueprint",
        available: true,
        score: blueprintScore,
        reason:
          backendCount > 0 && uiCount > 0
            ? "Connecting frontend and backend pieces"
            : backendCount > 0
              ? "Backend architecture is evolving"
              : "Showing current system structure",
      },
      {
        mode: "preview",
        available: previewAvailable,
        score: previewScore,
        reason: previewAvailable
          ? `UI updated on ${input.preview.activeRoute}`
          : input.preview.embedBlockReason ?? "Live app preview not ready",
      },
      {
        mode: "data",
        available: dataAvailable,
        score: dataScore,
        reason: schemaCount > 0 ? "Data model updated" : "Database schema available",
      },
      {
        mode: "speed",
        available: input.speed.available,
        score: speedScore,
        reason: freshBench ? "Fresh measured performance comparison available" : "No fresh speed run",
      },
    ];

    const best =
      [...candidates]
        .filter((c) => c.available)
        .sort((a, b) => b.score - a.score)[0] ?? candidates[0];

    const previousMode = this.currentMode;
    const currentCandidate = candidates.find((c) => c.mode === previousMode) ?? candidates[0];

    let recommendedMode = previousMode;
    let reason = currentCandidate.reason;
    let shouldAutoSwitch = false;

    if (!currentCandidate.available) {
      recommendedMode = best.mode;
      reason = best.reason;
      shouldAutoSwitch = true;
    } else if (best.mode !== previousMode) {
      const cooldownElapsed = now - this.lastSwitchAt >= this.cooldownMs;
      const clearWin = best.score - currentCandidate.score >= this.switchMargin;
      if ((cooldownElapsed && clearWin) || best.score - currentCandidate.score >= 38) {
        recommendedMode = best.mode;
        reason = best.reason;
        shouldAutoSwitch = true;
      }
    }

    let activeMode = recommendedMode;
    if (input.control.pinned) {
      activeMode = previousMode;
      reason = "Pinned by user";
    } else if (!input.control.autoFollow && input.control.manualMode) {
      activeMode = input.control.manualMode;
      this.currentMode = activeMode;
      this.lastSwitchAt = now;
      reason = "Selected manually";
    } else if (shouldAutoSwitch) {
      this.currentMode = recommendedMode;
      this.lastSwitchAt = now;
    }

    return {
      activeMode,
      recommendedMode,
      reason,
      availableModes,
      candidates,
    };
  }
}
