import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DecisionEngine } from "../src/server/brain/decisionEngine.js";
import { BenchmarkCollector } from "../src/server/observers/benchmarkCollector.js";
import type { PreviewState, SpeedState } from "../src/shared/types.js";
import type { RepoGraphSnapshot } from "../src/server/analyzer/index.js";

const tempDirs: string[] = [];

function makeEmptySnapshot(): RepoGraphSnapshot {
  return {
    nodes: new Map(),
    edges: [],
    entities: [],
    discoveredRoutes: ["/"],
    parseErrorFiles: new Set(),
    recentChangedFiles: [],
  };
}

function makePreview(overrides: Partial<PreviewState> = {}): PreviewState {
  return {
    available: true,
    baseUrl: "http://127.0.0.1:5173",
    activeRoute: "/search",
    fullUrl: "http://127.0.0.1:5173/search",
    embeddable: true,
    embedBlockReason: null,
    detectedSource: "auto",
    buildStatus: "ok",
    routes: ["/", "/search"],
    lastUpdatedAt: Date.now(),
    lastUpdatedFile: null,
    ...overrides,
  };
}

const emptySpeed: SpeedState = { available: false, latest: null, historyCount: 0 };

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DecisionEngine", () => {
  it("switches to preview on UI edits when embeddable, but stays on blueprint if iframe is blocked", () => {
    const engine = new DecisionEngine({ cooldownMs: 0 });
    const blocked = engine.decide({
      snapshot: makeEmptySnapshot(),
      preview: makePreview({ embeddable: false, embedBlockReason: "X-Frame-Options: DENY" }),
      speed: emptySpeed,
      control: { autoFollow: true, pinned: false, manualMode: null, manualGoal: null },
      recentBatchFiles: ["src/pages/Search.tsx", "src/styles/search.css"],
      now: 10_000,
    });
    expect(blocked.activeMode).toBe("blueprint");

    const open = engine.decide({
      snapshot: makeEmptySnapshot(),
      preview: makePreview({ embeddable: true }),
      speed: emptySpeed,
      control: { autoFollow: true, pinned: false, manualMode: null, manualGoal: null },
      recentBatchFiles: ["src/pages/Search.tsx", "src/styles/search.css"],
      now: 20_000,
    });
    expect(open.activeMode).toBe("preview");
  });

  it("respects pinning and prevents auto-switch while pinned", () => {
    const engine = new DecisionEngine({ cooldownMs: 0 });
    const pinnedResult = engine.decide({
      snapshot: makeEmptySnapshot(),
      preview: makePreview({ embeddable: true }),
      speed: emptySpeed,
      control: { autoFollow: true, pinned: true, manualMode: null, manualGoal: null },
      recentBatchFiles: ["src/pages/Search.tsx", "src/styles/search.css"],
      now: 50_000,
    });
    expect(pinnedResult.activeMode).toBe("blueprint");
    expect(pinnedResult.reason).toBe("Pinned by user");
  });

  it("auto-switches to Data Model view when schema files are edited and entities exist", () => {
    const engine = new DecisionEngine({ cooldownMs: 0 });
    const res = engine.decide({
      snapshot: makeEmptySnapshot(),
      preview: makePreview({ available: false, embeddable: false }),
      dataModel: {
        available: true,
        entities: [
          {
            id: "db:product",
            name: "Product",
            friendlyName: "Product",
            filePath: "prisma/schema.prisma",
            fields: [{ name: "title", friendlyName: "Title", type: "String" }],
            relations: [],
            recentlyChanged: true,
          },
        ],
        lastUpdatedAt: 1000,
      },
      speed: emptySpeed,
      control: { autoFollow: true, pinned: false, manualMode: null, manualGoal: null },
      recentBatchFiles: ["prisma/schema.prisma"],
      now: 60_000,
    });
    expect(res.activeMode).toBe("data");
    expect(res.availableModes).toContain("data");
  });
});

describe("BenchmarkCollector", () => {
  it("rejects failed runs so stale results never remain displayed, and flags noisy runs honestly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sideview-bench-"));
    tempDirs.push(dir);
    const benchFile = path.join(dir, "benchmarks/search.bench.json");
    fs.mkdirSync(path.dirname(benchFile), { recursive: true });

    const collector = new BenchmarkCollector(dir);

    // Baseline run (first run records baseline without inventing a before/after delta)
    fs.writeFileSync(
      benchFile,
      JSON.stringify({ name: "Search latency", value: 148, unit: "ms", samples: 100, variancePercent: 3.1 })
    );
    collector.ingestFile("benchmarks/search.bench.json", 1000);
    expect(collector.getState().available).toBe(false);

    // Optimized run -> verified before/after improvement
    fs.writeFileSync(
      benchFile,
      JSON.stringify({ name: "Search latency", value: 34, unit: "ms", samples: 100, variancePercent: 2.8 })
    );
    collector.ingestFile("benchmarks/search.bench.json", 2000);
    const good = collector.getState();
    expect(good.available).toBe(true);
    expect(good.latest?.improved).toBe(true);
    expect(good.latest?.noisy).toBe(false);
    expect(good.latest?.deltaPercent).toBeCloseTo(77.0, 0);

    // Failed run overwrites artifact -> must invalidate prior result!
    fs.writeFileSync(
      benchFile,
      JSON.stringify({ name: "Search latency", status: "failed", exitCode: 1, value: 34 })
    );
    collector.ingestFile("benchmarks/search.bench.json", 3000);
    expect(collector.getState().available).toBe(false);

    // Noisy run (high variance) -> flagged honestly as noisy
    fs.writeFileSync(
      benchFile,
      JSON.stringify({ name: "Search latency", value: 140, unit: "ms", samples: 20, variancePercent: 28 })
    );
    collector.ingestFile("benchmarks/search.bench.json", 4000);
    expect(collector.getState().available).toBe(true);
    expect(collector.getState().latest?.noisy).toBe(true);
  });
});
