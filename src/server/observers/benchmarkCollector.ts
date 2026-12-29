import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BenchmarkRunSummary, SpeedState } from "../../shared/types.js";
import { internalPath, isSideviewBenchmark, projectPath } from "../projectPaths.js";
import { CACHE_DIR_NAME, ensureCacheDir, writeCacheFile } from "./cacheDir.js";

interface RawMetric {
  id: string;
  name: string;
  value: number;
  unit: "ms" | "ops/s" | "kb" | "s";
  lowerIsBetter: boolean;
  samples: number;
  variancePercent: number | null;
  beforeValue?: number;
  contextNote?: string;
  /** Exact measurements such as a bundle size, where a single run is already conclusive. */
  deterministic?: boolean;
}

interface MetricHistory {
  unit: RawMetric["unit"];
  baseline: number;
  trend: number[];
  lastRunKey: string;
}

const HISTORY_FILE_NAME = "benchmarks-history.json";
const MAX_TREND_POINTS = 20;
const MAX_TRACKED_METRICS = 200;
const UNITS: ReadonlySet<string> = new Set(["ms", "ops/s", "kb", "s"]);

const BENCHMARK_FILE_PATTERNS = [
  /(?:^|\/)benchmarks?\/[^/]+\.json$/i,
  /(?:^|\/)\.sideview\/bench(?:marks?)?\.json$/i,
  /\.bench\.json$/i,
  /(?:^|\/)(?:bench|benchmark|perf)-results?\.json$/i,
  /(?:^|\/)vitest-bench\.json$/i,
  /(?:^|\/)bundle-stats\.json$/i,
  /(?:^|\/)(?:autocannon|tinybench)[^/]*\.json$/i,
];

export function isBenchmarkArtifactPath(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, "/");
  return BENCHMARK_FILE_PATTERNS.some((re) => re.test(norm));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function positive(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Tinybench JSON: `tasks[]` with `result.mean` / `result.median` (v3+ nests them in `result.latency`). */
function parseTinybench(obj: Record<string, unknown>): RawMetric[] | null {
  if (!Array.isArray(obj.tasks)) return null;
  const metrics: RawMetric[] = [];
  for (const item of obj.tasks) {
    const task = asRecord(item);
    const result = asRecord(task?.result);
    if (!task || typeof task.name !== "string" || !result) continue;
    // A task that threw has no trustworthy timing
    if (result.error || result.state === "errored" || result.aborted === true) continue;

    const stats = asRecord(result.latency) ?? result;
    const mean = positive(stats.mean);
    const value = mean ?? positive(stats.median) ?? positive(stats.p50);
    if (value === null) continue;
    const samples = Array.isArray(stats.samples) ? stats.samples.length : (positive(stats.samples) ?? 1);
    metrics.push({
      id: `tinybench:${task.name}`,
      name: task.name,
      value,
      unit: "ms",
      lowerIsBetter: true,
      samples,
      variancePercent: typeof stats.rme === "number" ? Number(Math.abs(stats.rme).toFixed(1)) : null,
      contextNote: `${mean !== null ? "Mean" : "Median"} · ${samples} real run${samples === 1 ? "" : "s"} · Same workload`,
    });
  }
  return metrics.length > 0 ? metrics : null;
}

function looksLikeAutocannon(obj: Record<string, unknown>): boolean {
  return typeof obj.url === "string" && asRecord(obj.latency) !== null;
}

/** Autocannon JSON: any failed request makes the whole run untrustworthy, so it is rejected outright. */
function parseAutocannon(obj: Record<string, unknown>): RawMetric[] | null {
  if ([obj.errors, obj.timeouts, obj.non2xx].some((n) => typeof n === "number" && n > 0)) return null;

  const url = obj.url as string;
  const latency = asRecord(obj.latency)!;
  const requests = asRecord(obj.requests);
  const p50 = positive(latency.p50);
  const average = positive(latency.average);
  const value = p50 ?? average;
  if (value === null) return null;

  let label = url;
  try {
    label = new URL(url).pathname;
  } catch {
    // Keep the raw value when it is not an absolute URL
  }
  const perSecond = positive(requests?.average);
  const samples = Math.max(
    1,
    Math.round(positive(requests?.total) ?? (perSecond ?? 0) * (positive(obj.duration) ?? 1))
  );
  // Raw latency spread is wide even in a stable run; the error of the average is what shows noise
  const stddev = positive(latency.stddev);
  const variancePercent =
    stddev !== null && average !== null
      ? Number((((1.96 * stddev) / Math.sqrt(samples) / average) * 100).toFixed(1))
      : null;

  return [
    {
      id: `autocannon:${url}`,
      name: `${label} response time`,
      value,
      unit: "ms",
      lowerIsBetter: true,
      samples,
      variancePercent,
      contextNote:
        `${p50 !== null ? "Median" : "Average"} · ${samples} real request${samples === 1 ? "" : "s"}` +
        (perSecond !== null ? ` · ${Math.round(perSecond)} per second` : ""),
    },
  ];
}

/** Bundle stats JSON: `{ totalKb }`, `{ bundleSizeKb }` or webpack-style `{ assets: [{ size }] }` in bytes. */
function parseBundleStats(obj: Record<string, unknown>): RawMetric[] | null {
  if (Array.isArray(obj.errors) && obj.errors.length > 0) return null;

  let kb = positive(obj.totalKb) ?? positive(obj.bundleSizeKb);
  let note = "Total bundle size · Exact build output";
  if (kb === null && Array.isArray(obj.assets)) {
    let bytes = 0;
    let count = 0;
    for (const item of obj.assets) {
      const asset = asRecord(item);
      const size = positive(asset?.size);
      // Source maps are never downloaded by visitors
      if (size === null || (typeof asset?.name === "string" && asset.name.endsWith(".map"))) continue;
      bytes += size;
      count += 1;
    }
    kb = positive(bytes / 1024);
    note = `${count} file${count === 1 ? "" : "s"} combined · Exact build output`;
  }
  if (kb === null) return null;

  const name = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : "Bundle size";
  return [
    {
      id: `bundle:${name.toLowerCase().replace(/\s+/g, "-")}`,
      name,
      value: kb,
      unit: "kb",
      lowerIsBetter: true,
      samples: 1,
      variancePercent: null,
      contextNote: note,
      deterministic: true,
    },
  ];
}

function parseBenchmarkJson(json: unknown): RawMetric[] | null {
  if (!json || typeof json !== "object") return null;
  const obj = json as Record<string, unknown>;

  // Reject failed benchmark artifacts explicitly so stale/failed results never masquerade as fresh
  if (
    obj.status === "error" ||
    obj.status === "failed" ||
    obj.failed === true ||
    (typeof obj.exitCode === "number" && obj.exitCode !== 0) ||
    obj.success === false
  ) {
    return null;
  }

  const metrics: RawMetric[] = [];

  // Format 1: Sideview / generic simple JSON: { name, before?, after/value, unit, samples, variancePercent? }
  if (typeof obj.name === "string" && (typeof obj.value === "number" || typeof obj.after === "number")) {
    const val = typeof obj.after === "number" ? obj.after : (obj.value as number);
    const unit = (obj.unit === "ops/s" || obj.unit === "kb" || obj.unit === "s" ? obj.unit : "ms") as RawMetric["unit"];
    const lowerIsBetter = typeof obj.lowerIsBetter === "boolean" ? obj.lowerIsBetter : unit !== "ops/s";
    if (Number.isFinite(val) && val > 0) {
      metrics.push({
        id: String(obj.id ?? obj.name).toLowerCase().replace(/\s+/g, "-"),
        name: obj.name,
        value: val,
        beforeValue: typeof obj.before === "number" && obj.before > 0 ? obj.before : undefined,
        unit,
        lowerIsBetter,
        samples: typeof obj.samples === "number" ? obj.samples : 1,
        variancePercent: typeof obj.variancePercent === "number" ? obj.variancePercent : null,
        contextNote: typeof obj.contextNote === "string" ? obj.contextNote : undefined,
      });
      return metrics;
    }
  }

  // Format 2: Vitest benchmark JSON (`files[].groups[].benchmarks[]`)
  if (Array.isArray(obj.files)) {
    for (const file of obj.files as Array<Record<string, unknown>>) {
      if (!Array.isArray(file.groups)) continue;
      for (const grp of file.groups as Array<Record<string, unknown>>) {
        if (!Array.isArray(grp.benchmarks)) continue;
        for (const b of grp.benchmarks as Array<Record<string, unknown>>) {
          if (typeof b.name !== "string") continue;
          const mean = typeof b.mean === "number" ? b.mean : typeof b.median === "number" ? b.median : null;
          if (mean !== null && Number.isFinite(mean) && mean > 0) {
            metrics.push({
              id: `vitest:${b.name}`,
              name: b.name,
              value: mean,
              unit: "ms",
              lowerIsBetter: true,
              samples: typeof b.sampleCount === "number" ? b.sampleCount : 10,
              variancePercent: typeof b.rme === "number" ? Math.abs(b.rme) : null,
            });
          }
        }
      }
    }
    if (metrics.length > 0) return metrics;
  }

  // Format 3: Hyperfine JSON (`results[]` with `command`, `median`, `stddev`, `times[]`)
  if (Array.isArray(obj.results)) {
    for (const r of obj.results as Array<Record<string, unknown>>) {
      const medianSec = typeof r.median === "number" ? r.median : typeof r.mean === "number" ? r.mean : null;
      if (typeof r.command === "string" && medianSec !== null && medianSec > 0) {
        const ms = medianSec * 1000;
        const stddevMs = typeof r.stddev === "number" ? r.stddev * 1000 : null;
        const variancePercent = stddevMs !== null ? (stddevMs / ms) * 100 : null;
        const times = Array.isArray(r.times) ? r.times.length : 10;
        metrics.push({
          id: `hyperfine:${r.command}`,
          name: r.command,
          value: Number(ms.toFixed(2)),
          unit: "ms",
          lowerIsBetter: true,
          samples: times,
          variancePercent: variancePercent !== null ? Number(variancePercent.toFixed(1)) : null,
        });
      }
    }
    if (metrics.length > 0) return metrics;
  }

  if (looksLikeAutocannon(obj)) return parseAutocannon(obj);
  return parseTinybench(obj) ?? parseBundleStats(obj);
}

export class BenchmarkCollector {
  private readonly rootDir: string;
  private history = new Map<string, MetricHistory>();
  private latest: BenchmarkRunSummary | null = null;
  private historyCount = 0;

  constructor(rootDir: string, private readonly persist = true) {
    this.rootDir = path.resolve(rootDir);
    if (persist) this.loadHistory();
  }

  ingestFile(relativePath: string, timestamp = Date.now()): BenchmarkRunSummary | null {
    if (!isBenchmarkArtifactPath(relativePath)) return null;
    const absPath = projectPath(this.rootDir, relativePath, { internal: isSideviewBenchmark(relativePath) });

    let metrics: RawMetric[] | null = null;
    let runKey = "";
    try {
      if (!absPath || !fs.statSync(absPath).isFile()) throw new Error("Missing benchmark");
      const raw = fs.readFileSync(absPath, "utf8");
      metrics = parseBenchmarkJson(JSON.parse(raw));
      const digest = createHash("sha1").update(raw).digest("hex").slice(0, 16);
      runKey = `${relativePath}@${fs.statSync(absPath).mtimeMs}#${digest}`;
    } catch {
      // Missing, corrupt or half-written file: handled below like any other unusable run
    }

    if (!metrics || metrics.length === 0) {
      // A failed or removed run explicitly invalidates the prior comparison from this file
      if (this.latest?.sourceFile === relativePath) {
        this.latest = null;
      }
      return null;
    }

    let produced: BenchmarkRunSummary | null = null;
    for (const metric of metrics) {
      produced = this.recordMetric(metric, relativePath, timestamp, runKey) ?? produced;
    }
    this.saveHistory();

    if (produced) {
      this.latest = produced;
    }
    return produced;
  }

  /** Records a before/after shift seen in the app's own live traffic rather than in a benchmark file. */
  ingestObservedMetric(
    id: string,
    name: string,
    beforeMs: number,
    afterMs: number,
    samples: number,
    variancePercent: number | null
  ): BenchmarkRunSummary | null {
    const before = positive(beforeMs);
    const after = positive(afterMs);
    if (!id || before === null || after === null) return null;

    const produced = this.recordMetric(
      {
        id,
        name,
        value: after,
        beforeValue: before,
        unit: "ms",
        lowerIsBetter: true,
        samples,
        variancePercent,
        contextNote: `Median · ${samples} live request${samples === 1 ? "" : "s"} · Observed while the app runs`,
      },
      "live traffic",
      Date.now(),
      null
    );
    this.saveHistory();
    if (produced) this.latest = produced;
    return produced;
  }

  getState(): SpeedState {
    return {
      available: this.latest !== null,
      latest: this.latest,
      historyCount: this.historyCount,
    };
  }

  private recordMetric(
    metric: RawMetric,
    sourceFile: string,
    timestamp: number,
    runKey: string | null
  ): BenchmarkRunSummary | null {
    const known = this.history.get(metric.id);
    const prior = known?.unit === metric.unit ? known : undefined;
    // File watchers and restarts report the same artifact repeatedly; that is still only one run
    const isRepeat = runKey !== null && prior?.lastRunKey === runKey;

    let trend = prior?.trend ?? [];
    if (!isRepeat) {
      const seed = trend.length === 0 && metric.beforeValue !== undefined ? [metric.beforeValue] : trend;
      trend = [...seed, metric.value].map((v) => Number(v.toFixed(2))).slice(-MAX_TREND_POINTS);
    }

    this.history.delete(metric.id);
    this.history.set(metric.id, {
      unit: metric.unit,
      baseline: prior?.baseline ?? metric.beforeValue ?? metric.value,
      trend,
      lastRunKey: runKey ?? "",
    });
    if (this.history.size > MAX_TRACKED_METRICS) {
      this.history.delete(this.history.keys().next().value!);
    }

    // First measurement: it becomes the baseline without fabricating a before/after delta
    const isBaselineRun = !prior || (isRepeat && trend.length < 2);
    if (metric.beforeValue === undefined && isBaselineRun) return null;
    const beforeValue = metric.beforeValue ?? prior!.baseline;

    const rawDiff = metric.lowerIsBetter
      ? ((beforeValue - metric.value) / beforeValue) * 100
      : ((metric.value - beforeValue) / beforeValue) * 100;
    const deltaPercent = Number(rawDiff.toFixed(1));
    const noisy =
      !metric.deterministic &&
      (metric.samples < 3 ||
        (metric.variancePercent !== null &&
          (metric.variancePercent > 15 || Math.abs(deltaPercent) < metric.variancePercent)));

    if (!isRepeat) this.historyCount += 1;
    return {
      id: metric.id,
      name: metric.name,
      unit: metric.unit,
      beforeValue: Number(beforeValue.toFixed(2)),
      afterValue: Number(metric.value.toFixed(2)),
      deltaPercent,
      improved: deltaPercent > 0,
      lowerIsBetter: metric.lowerIsBetter,
      samples: metric.samples,
      variancePercent: metric.variancePercent,
      noisy,
      sourceFile,
      measuredAt: timestamp,
      contextNote:
        metric.contextNote ??
        `Median · ${metric.samples} real run${metric.samples === 1 ? "" : "s"} · Same workload`,
      trend: [...trend],
    };
  }

  private loadHistory(): void {
    try {
      const file = internalPath(this.rootDir, path.join(CACHE_DIR_NAME, HISTORY_FILE_NAME));
      const stored = asRecord(asRecord(JSON.parse(fs.readFileSync(file, "utf8")))?.metrics);
      for (const [id, raw] of Object.entries(stored ?? {}).slice(-MAX_TRACKED_METRICS)) {
        const entry = asRecord(raw);
        const baseline = positive(entry?.baseline);
        if (!entry || baseline === null || !UNITS.has(String(entry.unit)) || !Array.isArray(entry.trend)) continue;
        this.history.set(id, {
          unit: entry.unit as RawMetric["unit"],
          baseline,
          trend: entry.trend.filter((v): v is number => positive(v) !== null).slice(-MAX_TREND_POINTS),
          lastRunKey: typeof entry.lastRunKey === "string" ? entry.lastRunKey : "",
        });
      }
    } catch {
      // No history yet, or an unreadable file: start fresh
    }
  }

  private saveHistory(): void {
    if (!this.persist) return;
    try {
      const dir = ensureCacheDir(this.rootDir);
      const payload = JSON.stringify({ version: 1, metrics: Object.fromEntries(this.history) }, null, 2);
      writeCacheFile(dir, HISTORY_FILE_NAME, payload);
    } catch {
      // Read-only project folder: history simply stays in memory for this session
    }
  }
}
