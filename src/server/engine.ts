import fs from "node:fs";
import path from "node:path";
import type {
  AgentContextState,
  BlueprintEdge,
  BlueprintNode,
  BlueprintScope,
  ControlCommand,
  ControlState,
  DataModelState,
  DiffStatus,
  DemoStep,
  MomentSnapshot,
  NodeSnippetResponse,
  StoryMoment,
  TranslatorConfigUpdate,
  VisualState,
} from "../shared/types.js";
import { RepoAnalyzer, type RepoGraphSnapshot } from "./analyzer/index.js";
import { buildProjectOverview, selectOverviewSlice, type ProjectOverview } from "./analyzer/overview.js";
import { RECENT_EDIT_MS, selectActiveFeatureSlice } from "./analyzer/slicer.js";
import { ProjectActivityLog } from "./brain/activities.js";
import { DecisionEngine } from "./brain/decisionEngine.js";
import { PlainEnglishTranslator } from "./brain/plainEnglish.js";
import { VisualizationRegistry } from "./brain/plugins.js";
import { isSideviewBenchmark, projectPath } from "./projectPaths.js";
import { AgentContextObserver, type ContextAdapter } from "./observers/agentContext.js";
import { BenchmarkCollector, isBenchmarkArtifactPath } from "./observers/benchmarkCollector.js";
import { DevServerObserver } from "./observers/devServerDetector.js";
import { GitObserver } from "./observers/gitObserver.js";
import {
  OBSERVED_ACTIVE_WINDOW_MS,
  OtlpTraceObserver,
  type ObservedSpeedDelta,
} from "./observers/otlpReceiver.js";
import { isProjectMetadataFile, readProjectMetadata, type ProjectMetadata } from "./observers/projectMetadata.js";
import {
  VisualSnapshotter,
  type SnapshotCaptureResult,
  type SnapshotSlot,
} from "./observers/visualSnapshot.js";
import { RepoWatcher, scanProjectFiles, shouldIgnoreRelativePath, type FileChangeEvent } from "./watcher.js";

export interface CompanionEngineOptions {
  rootDir: string;
  port: number;
  previewUrl?: string | null;
  enableAgentContext?: boolean;
  activityOnly?: boolean;
  contextAdapters?: ContextAdapter[];
  enableGit?: boolean;
  enableTraces?: boolean;
  autoPreview?: boolean;
  cache?: boolean;
  debounceMs?: number;
  decisionCooldownMs?: number;
  demoMode?: boolean;
}

type StateListener = (state: VisualState) => void;

/** Projects with this many blocks or fewer fit on one drawing, so they need no overview. */
const MAX_ACTIVE_NODES = 6;
/** An agent session that has been quiet for longer no longer says what is happening now. */
const LIVE_SESSION_MS = 30 * 60 * 1000;
const BLUEPRINT_SCOPES = new Set<unknown>(["overview", "active", "auto"]);
const MAX_MOMENTS = 15;
const MAX_MOMENT_ENTITIES = 12;
const TRACE_BROADCAST_INTERVAL_MS = 250;
const MIN_NEW_DELTA_PERCENT = 5;

/** What the graph looked like before the latest batch of edits; later drawings are compared against it. */
interface DiffBaseline {
  nodeChanges: Map<string, number>;
  edges: Map<string, string>;
}

function edgeFingerprint(edge: BlueprintEdge): string {
  return `${edge.label ?? ""}|${edge.evidence}`;
}

function isDrawnFile(snapshot: RepoGraphSnapshot, relativePath: string): boolean {
  for (const node of snapshot.nodes.values()) {
    if (node.filePath === relativePath) return true;
  }
  return false;
}

function captureDiffBaseline(snapshot: RepoGraphSnapshot): DiffBaseline {
  return {
    nodeChanges: new Map(Array.from(snapshot.nodes.values(), (n) => [n.id, n.changeCount])),
    edges: new Map(snapshot.edges.map((e) => [e.id, edgeFingerprint(e)])),
  };
}

export class CompanionEngine {
  readonly rootDir: string;
  readonly demoMode: boolean;
  private readonly cacheEnabled: boolean;
  private readonly gitEnabled: boolean;
  readonly tracesEnabled: boolean;

  private analyzer: RepoAnalyzer;
  private demoStep?: DemoStep;
  private readonly watcher: RepoWatcher;
  private readonly devServer: DevServerObserver;
  private readonly agentContext: AgentContextObserver;
  private readonly gitObserver: GitObserver;
  private benchmarks: BenchmarkCollector;
  private decision: DecisionEngine;
  private readonly translator: PlainEnglishTranslator;
  private readonly registry: VisualizationRegistry;
  private readonly otlp: OtlpTraceObserver;
  private readonly snapshotter: VisualSnapshotter;

  private snapshot: RepoGraphSnapshot;
  private control: ControlState = {
    autoFollow: true,
    pinned: false,
    manualMode: null,
    manualGoal: null,
    blueprintScope: "auto",
  };
  private project: ProjectMetadata;
  private overviewCache: { snapshot: RepoGraphSnapshot; project: ProjectMetadata; overview: ProjectOverview } | null =
    null;
  private calmTimer: NodeJS.Timeout | null = null;
  private readonly projectActivity = new ProjectActivityLog();
  private activityDemo: VisualState["activityDemo"];
  private recentBatchFiles: string[] = [];
  private moments: StoryMoment[] = [];
  private diffBaseline: DiffBaseline;
  private fileStamps = new Map<string, string>();
  private reportedDeltas = new Map<string, ObservedSpeedDelta>();
  private tracesPending = false;
  private traceBroadcastTimer: NodeJS.Timeout | null = null;
  private trafficFadeTimer: NodeJS.Timeout | null = null;
  private listeners = new Set<StateListener>();
  private version = 0;
  private currentState: VisualState;
  private pollTimer: NodeJS.Timeout | null = null;
  private activeClientCount = 0;
  private started = false;

  constructor(options: CompanionEngineOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.project = readProjectMetadata(this.rootDir);
    this.demoMode = Boolean(options.demoMode);
    this.cacheEnabled = options.cache !== false;
    this.gitEnabled = !this.demoMode && options.enableGit === true;
    this.tracesEnabled = !this.demoMode && options.enableTraces === true;

    this.analyzer = new RepoAnalyzer(this.rootDir);
    this.devServer = new DevServerObserver({
      rootDir: this.rootDir,
      selfPort: options.port,
      manualPreviewUrl: options.previewUrl,
      autoDetect: !this.demoMode && options.autoPreview === true,
    });
    this.agentContext = new AgentContextObserver({
      rootDir: this.rootDir,
      enabled: !this.demoMode && options.enableAgentContext === true,
      activityOnly: options.activityOnly,
      adapters: options.contextAdapters,
    });
    this.gitObserver = new GitObserver(this.rootDir, this.gitEnabled);
    this.benchmarks = new BenchmarkCollector(this.rootDir, this.cacheEnabled && !this.demoMode);
    this.decision = new DecisionEngine({
      cooldownMs: options.decisionCooldownMs ?? 3500,
    });
    this.translator = new PlainEnglishTranslator(this.demoMode ? {} : process.env);
    this.registry = new VisualizationRegistry();
    this.otlp = new OtlpTraceObserver();
    this.snapshotter = new VisualSnapshotter(this.rootDir);

    this.watcher = new RepoWatcher({
      rootDir: this.rootDir,
      debounceMs: options.debounceMs ?? 320,
      onBatch: (events) => {
        void this.handleFileBatch(events);
      },
    });

    // Initial index + Git uncommitted warm-start
    this.analyzer.indexAll();
    const gitSnap = this.gitObserver.read(true);
    this.analyzer.setGitDirtyFiles(gitSnap.dirtyFiles);
    this.snapshot = this.analyzer.buildSnapshot();
    this.diffBaseline = captureDiffBaseline(this.snapshot);

    for (const rel of scanProjectFiles(this.rootDir)) {
      this.fileStamps.set(rel, "scanned");
      if (isBenchmarkArtifactPath(rel)) {
        // Dated by the file itself, so a run from last week is not announced as fresh at startup
        this.benchmarks.ingestFile(rel, this.readModifiedAt(rel));
      }
    }

    this.currentState = this.composeState();
  }

  get projectName(): string {
    return this.project.name;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    await this.devServer.refresh(this.snapshot, true);
    this.agentContext.read(true);
    this.recomputeAndBroadcast();

    // Demo stages submit their own exact batches. Watcher echoes can reorder quick steps.
    if (!this.demoMode) await this.watcher.start();

    this.pollTimer = setInterval(() => {
      if (this.activeClientCount <= 0) return;
      void this.refreshObservers();
    }, 3500);
    this.pollTimer.unref();
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of [this.traceBroadcastTimer, this.trafficFadeTimer, this.calmTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.calmTimer = null;
    this.traceBroadcastTimer = null;
    this.trafficFadeTimer = null;
    this.translator.clearRefinements();
    await this.watcher.stop();
  }

  setClientCount(count: number): void {
    const prev = this.activeClientCount;
    this.activeClientCount = Math.max(0, count);
    if (prev === 0 && this.activeClientCount > 0) {
      void this.refreshObservers(true);
    }
  }

  getState(): VisualState {
    if (this.tracesPending) this.recomputeAndBroadcast();
    return this.currentState;
  }

  /** The HTTP server may end up on a different port than requested. */
  setSelfPort(port: number): void {
    this.devServer.setSelfPort(port);
  }

  /** Accepts OpenTelemetry traces the user's running app already produces. */
  ingestOtlpTraces(payload: unknown): { acceptedSpans: number } {
    if (!this.tracesEnabled) return { acceptedSpans: 0 };
    const result = this.otlp.ingestOtlpJson(payload);
    if (result.acceptedSpans === 0) return result;

    for (const delta of this.otlp.getObservedSpeedDeltas()) {
      // The same shift stays visible in the rolling window for many requests; report it only once
      const last = this.reportedDeltas.get(delta.id);
      if (last && Math.abs(delta.afterMs - last.afterMs) / last.afterMs < MIN_NEW_DELTA_PERCENT / 100) continue;
      this.reportedDeltas.set(delta.id, delta);
      this.benchmarks.ingestObservedMetric(
        delta.id,
        delta.name,
        delta.beforeMs,
        delta.afterMs,
        delta.samples,
        delta.variancePercent
      );
    }

    // Busy apps export many small batches, so screen updates are grouped; getState() is always current
    this.tracesPending = true;
    if (!this.traceBroadcastTimer) {
      this.traceBroadcastTimer = setTimeout(() => {
        this.traceBroadcastTimer = null;
        if (this.tracesPending) this.recomputeAndBroadcast();
      }, TRACE_BROADCAST_INTERVAL_MS);
      this.traceBroadcastTimer.unref();
    }

    // One more redraw once traffic stops, so connections do not keep pulsing forever
    if (this.trafficFadeTimer) clearTimeout(this.trafficFadeTimer);
    this.trafficFadeTimer = setTimeout(() => {
      this.trafficFadeTimer = null;
      this.recomputeAndBroadcast();
    }, OBSERVED_ACTIVE_WINDOW_MS + 500);
    this.trafficFadeTimer.unref();
    return result;
  }

  /** Takes a before/after screenshot of the running app. Only ever called on explicit user request. */
  async capturePreviewSnapshot(): Promise<SnapshotCaptureResult> {
    if (!this.cacheEnabled) return { ok: false, available: false, reason: "Cache disabled with --no-cache" };
    const preview = this.devServer.getState();
    if (preview.authBlocked) {
      return {
        ok: false,
        available: this.snapshotter.getSnapshotStatus().snapshotAvailable,
        reason: preview.embedBlockReason ?? "The live app is asking for a sign-in",
      };
    }
    const result = await this.snapshotter.captureSnapshot(preview.fullUrl ?? "");
    if (result.ok) this.recomputeAndBroadcast();
    return result;
  }

  getSnapshotFilePath(slot: SnapshotSlot): string | null {
    return this.cacheEnabled ? this.snapshotter.getSnapshotPath(slot) : null;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    this.setClientCount(this.listeners.size);
    return () => {
      this.listeners.delete(listener);
      this.setClientCount(this.listeners.size);
    };
  }

  updateTranslatorConfig(update: TranslatorConfigUpdate): VisualState {
    if (this.demoMode) throw new Error("The demo always uses offline rules.");
    this.translator.configure(update);
    this.recomputeAndBroadcast();
    return this.currentState;
  }

  /**
   * Reads a short, safe, strictly read-only code preview for a file inside the watched workspace.
   */
  readNodeSnippet(relativePath: string): NodeSnippetResponse | null {
    if (!relativePath || typeof relativePath !== "string") return null;
    if (shouldIgnoreRelativePath(relativePath) || !isDrawnFile(this.snapshot, relativePath)) return null;
    const resolved = projectPath(this.rootDir, relativePath);
    if (!resolved) return null;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > 512 * 1024) return null;
      const raw = fs.readFileSync(resolved, "utf8");
      const lines = raw.split(/\r?\n/);
      // Skip leading blank/import lines if possible so snippet highlights the core logic
      let startIdx = 0;
      while (
        startIdx < lines.length - 4 &&
        (lines[startIdx].trim() === "" || lines[startIdx].trim().startsWith("import "))
      ) {
        startIdx += 1;
      }
      const slice = lines.slice(startIdx, startIdx + 14);
      const ext = path.extname(relativePath).slice(1).toLowerCase() || "text";
      return {
        filePath: relativePath.replace(/\\/g, "/"),
        language: ext,
        startLine: startIdx + 1,
        code: slice.join("\n"),
        totalLines: lines.length,
      };
    } catch {
      return null;
    }
  }

  async applyControl(cmd: ControlCommand): Promise<VisualState> {
    switch (cmd.action) {
      case "set_mode":
        if (cmd.mode) {
          this.control = {
            ...this.control,
            autoFollow: false,
            pinned: false,
            manualMode: cmd.mode,
          };
        }
        break;
      case "set_auto":
        this.control = {
          ...this.control,
          autoFollow: true,
          pinned: false,
          manualMode: null,
          blueprintScope: "auto",
        };
        break;
      case "set_blueprint_scope":
        if (BLUEPRINT_SCOPES.has(cmd.blueprintScope)) {
          this.control = { ...this.control, blueprintScope: cmd.blueprintScope };
          // Someone looking around by hand should not be pulled away to another view; Auto follows again
          if (cmd.blueprintScope !== "auto") {
            this.control = { ...this.control, autoFollow: false, manualMode: "blueprint" };
          }
        }
        break;
      case "toggle_pin":
        this.control = {
          ...this.control,
          pinned: !this.control.pinned,
        };
        break;
      case "disable_agent_context":
        if (this.agentContext.isEnabled) {
          this.agentContext.disable();
          this.moments = [];
          this.translator.clearRefinements();
        }
        break;
      case "set_goal":
        this.control = {
          ...this.control,
          manualGoal: cmd.goal && cmd.goal.trim() ? cmd.goal.trim().slice(0, 160) : null,
        };
        this.agentContext.setManualGoal(this.control.manualGoal);
        break;
      case "set_route":
        if (cmd.route) {
          this.devServer.setManualRoute(cmd.route);
          await this.devServer.refresh(this.snapshot, true);
        }
        break;
      case "set_preview_url":
        if (this.demoMode) throw new Error("The demo has its own local app.");
        this.devServer.setManualPreviewUrl(cmd.previewUrl ?? null);
        await this.devServer.refresh(this.snapshot, true);
        break;
    }

    this.recomputeAndBroadcast();
    return this.currentState;
  }

  /** The activity tutorial uses the same feed as a normal session, with invented events. */
  showActivityDemo(step: NonNullable<VisualState["activityDemo"]>): void {
    if (!this.demoMode || this.demoStep) throw new Error("Expected an activity demo");
    this.activityDemo = step;
    if (step.step === 1) {
      this.moments = [];
      this.projectActivity.clear();
      this.recentBatchFiles = [];
      this.fileStamps.clear();
      this.analyzer = new RepoAnalyzer(this.rootDir);
      this.snapshot = this.analyzer.indexAll();
      this.diffBaseline = captureDiffBaseline(this.snapshot);
    }
    this.control = {
      autoFollow: true, pinned: false, manualMode: null, manualGoal: null, blueprintScope: "auto",
    };
    this.recomputeAndBroadcast();
  }

  /** A guided edit starts in Auto, regardless of which view the visitor explored last. */
  beginDemoStep(step: DemoStep): void {
    if (!this.demoMode) throw new Error("Demo steps require a simulated project");
    if (step.index === 1) {
      this.analyzer = new RepoAnalyzer(this.rootDir);
      this.snapshot = this.analyzer.indexAll();
      this.diffBaseline = captureDiffBaseline(this.snapshot);
      this.benchmarks = new BenchmarkCollector(this.rootDir, false);
      this.moments = [];
      this.recentBatchFiles = [];
      this.fileStamps.clear();
    }
    this.demoStep = step;
    this.decision = new DecisionEngine({ cooldownMs: 0 });
    this.control = {
      autoFollow: true, pinned: false, manualMode: null, manualGoal: "Add instant product search", blueprintScope: "auto",
    };
    this.agentContext.setManualGoal(this.control.manualGoal);
  }

  async handleFileBatch(events: FileChangeEvent[]): Promise<VisualState> {
    events = events.filter(({ relativePath }) =>
      !shouldIgnoreRelativePath(relativePath) &&
      projectPath(this.rootDir, relativePath, { internal: isSideviewBenchmark(relativePath), allowMissing: true }) !== null
    );
    if (!events.length) return this.currentState;
    // Watchers often report one save several times. Such an echo is still analyzed, but must not
    // clear the "just added" marks, steer the view, or add another story moment.
    const changedFiles = this.registerFileStamps(events);
    const isNewWork = changedFiles.length > 0;
    if (isNewWork) this.recentBatchFiles = changedFiles;

    for (const ev of events) {
      if (isBenchmarkArtifactPath(ev.relativePath)) {
        this.benchmarks.ingestFile(ev.relativePath, ev.timestamp);
      }
    }
    if (events.some((ev) => isProjectMetadataFile(ev.relativePath))) this.project = readProjectMetadata(this.rootDir);
    const gitSnap = this.gitObserver.read(false);
    this.analyzer.setGitDirtyFiles(gitSnap.dirtyFiles);
    const previous = this.snapshot;
    this.snapshot = this.analyzer.applyBatch(events);
    if (isNewWork && !this.demoStep) {
      const changes = new Set(changedFiles);
      this.projectActivity.record(events.filter((event) => changes.has(event.relativePath)), this.snapshot);
    }
    // Saving a README or config file says nothing about the drawing, so earlier marks stay in place
    if (changedFiles.some((f) => isDrawnFile(previous, f) || isDrawnFile(this.snapshot, f))) {
      this.diffBaseline = captureDiffBaseline(previous);
    }
    await this.devServer.refresh(this.snapshot, false);
    this.agentContext.read(false);
    this.recomputeAndBroadcast(isNewWork);
    return this.currentState;
  }

  private readModifiedAt(relativePath: string): number | undefined {
    try {
      return fs.statSync(path.join(this.rootDir, relativePath)).mtimeMs;
    } catch {
      return undefined;
    }
  }

  /** Remembers each file's current version and returns the files that really changed. */
  private registerFileStamps(events: FileChangeEvent[]): string[] {
    const changed: string[] = [];
    for (const { relativePath } of events) {
      const known = this.fileStamps.get(relativePath);
      let stamp = "missing";
      try {
        const stat = fs.statSync(path.join(this.rootDir, relativePath));
        // Watchers also report folders, whose timestamps change with every file inside them
        if (stat.isDirectory()) continue;
        stamp = `${stat.mtimeMs}:${stat.size}`;
      } catch {
        // A removed folder, or a file that was never part of the drawing, is not a visible change
        if (known === undefined && !isDrawnFile(this.snapshot, relativePath)) continue;
      }
      if (known !== stamp) {
        this.fileStamps.set(relativePath, stamp);
        changed.push(relativePath);
      }
    }
    return changed;
  }

  private withDiffStatus(
    nodes: BlueprintNode[],
    edges: BlueprintEdge[],
    overview: ProjectOverview | null
  ): { nodes: BlueprintNode[]; edges: BlueprintEdge[] } {
    const { nodeChanges, edges: knownEdges } = this.diffBaseline;
    const compare = <T>(known: T | undefined, current: T): DiffStatus =>
      known === undefined ? "added" : known === current ? "unchanged" : "updated";
    if (overview) {
      // An area is only new when everything in it is
      const combine = (parts: DiffStatus[]): DiffStatus =>
        parts.every((p) => p === parts[0]) ? parts[0] : "updated";
      const changeCounts = new Map(Array.from(this.snapshot.nodes.values(), (n) => [n.id, n.changeCount]));
      const fingerprints = new Map(this.snapshot.edges.map((e) => [e.id, edgeFingerprint(e)]));
      const areaStatus = new Map(
        overview.areas.map((a) => [
          a.id,
          combine(a.memberNodeIds.map((id) => compare(nodeChanges.get(id), changeCounts.get(id)!))),
        ])
      );
      const linkStatus = new Map(
        overview.edges.map((e) => [
          e.id,
          combine(e.memberEdgeIds.map((id) => compare(knownEdges.get(id), fingerprints.get(id)!))),
        ])
      );
      return {
        nodes: nodes.map((n) => ({ ...n, diffStatus: areaStatus.get(n.id) })),
        edges: edges.map((e) => ({ ...e, diffStatus: linkStatus.get(e.id) })),
      };
    }
    return {
      nodes: nodes.map((n) => ({ ...n, diffStatus: compare(nodeChanges.get(n.id), n.changeCount) })),
      edges: edges.map((e) => ({ ...e, diffStatus: compare(knownEdges.get(e.id), edgeFingerprint(e)) })),
    };
  }

  private recordMoment(snapshot: MomentSnapshot): void {
    const summary = snapshot.caption.trim();
    // A line that only describes the project is not something that happened
    if (!summary || snapshot.tone === "idle") return;
    if (this.moments[0]?.summary === summary) return;
    if (snapshot.demoIndex && this.moments[0]?.snapshot?.demoIndex === snapshot.demoIndex) {
      // The walkthrough presents five timing samples as one user-visible step.
      this.moments.shift();
    }

    // Every moment travels with every live update, so large schemas are trimmed to what matters most
    const entities = [...snapshot.dataModel.entities]
      .sort((a, b) => Number(b.recentlyChanged) - Number(a.recentlyChanged))
      .slice(0, MAX_MOMENT_ENTITIES);
    this.moments = [
      {
        id: `m-${Date.now()}-${this.version}`,
        timestamp: Date.now(),
        summary,
        mode: snapshot.mode,
        kind: snapshot.mode,
        snapshot: { ...snapshot, dataModel: { ...snapshot.dataModel, entities } },
      },
      ...this.moments,
    ].slice(0, MAX_MOMENTS);
  }

  private async refreshObservers(force = false): Promise<void> {
    const prevPreview = JSON.stringify(this.devServer.getState());
    const prevCtx = JSON.stringify(this.currentState.agentContext);
    const prevGit = JSON.stringify(this.currentState.git);

    await this.devServer.refresh(this.snapshot, force);
    const nextCtx = this.agentContext.read(force);
    const nextGit = this.gitObserver.read(force);
    const retryHintExpired = this.currentState.retryHint !== null && this.analyzer.getRetryHint() === null;

    if (
      retryHintExpired ||
      JSON.stringify(this.devServer.getState()) !== prevPreview ||
      JSON.stringify(nextCtx) !== prevCtx ||
      JSON.stringify(nextGit.summary) !== prevGit
    ) {
      this.analyzer.setGitDirtyFiles(nextGit.dirtyFiles);
      this.snapshot = this.analyzer.buildSnapshot();
      this.recomputeAndBroadcast();
    }
  }

  /** Timestamp of the latest edit to anything on the drawing, or 0 when nothing was edited. */
  private lastEditAt(): number {
    let latest = 0;
    for (const node of this.snapshot.nodes.values()) {
      if (node.changeCount > 0 && node.lastChangedAt > latest) latest = node.lastChangedAt;
    }
    return latest;
  }

  private getOverview(): ProjectOverview {
    const { snapshot, project } = this;
    if (this.overviewCache?.snapshot !== snapshot || this.overviewCache.project !== project) {
      this.overviewCache = { snapshot, project, overview: buildProjectOverview(snapshot, project) };
    }
    return this.overviewCache.overview;
  }

  /** Someone opening an existing project wants the big picture; someone building wants the files being changed. */
  private resolveScope(hasRecentEdits: boolean): BlueprintScope {
    const chosen = this.control.blueprintScope ?? "auto";
    if (chosen !== "auto") return chosen;
    if (hasRecentEdits || this.snapshot.nodes.size <= MAX_ACTIVE_NODES) return "active";
    return this.getOverview().areas.length > 1 ? "overview" : "active";
  }

  /** Drops a goal that is only a leftover, such as a branch name while nobody is working. */
  private currentAgentContext(context: AgentContextState, hasRecentEdits: boolean, now: number): AgentContextState {
    const isLive =
      context.source === "manual" ||
      hasRecentEdits ||
      (context.source !== "git" && now - context.updatedAt <= LIVE_SESSION_MS);
    return isLive ? context : { ...context, prompt: null, focusFiles: [] };
  }

  /** Live traffic is matched against single endpoints and tables, then shown on the areas they belong to. */
  private withLiveTraffic(
    nodes: BlueprintNode[],
    edges: BlueprintEdge[],
    overview: ProjectOverview | null
  ): { nodes: BlueprintNode[]; edges: BlueprintEdge[] } {
    if (!overview) return this.otlp.enrichBlueprint(nodes, edges);
    if (this.otlp.getSummary().observedSpans === 0) return { nodes, edges };
    const members = Array.from(
      this.snapshot.nodes.values(),
      (n): BlueprintNode => ({
        ...n,
        label: n.technicalName,
        subtitle: "",
        status: "ready",
        chipLabel: "",
        linkCount: 0,
      })
    );
    const live = this.otlp.enrichBlueprint(members, this.snapshot.edges);
    const seenNodes = new Map(live.nodes.map((n) => [n.id, n.lastObservedAt ?? 0]));
    const liveEdges = new Map(live.edges.map((e) => [e.id, e]));
    const areas = new Map(overview.areas.map((a) => [a.id, a]));
    const links = new Map(overview.edges.map((e) => [e.id, e]));
    return {
      nodes: nodes.map((n) => {
        const lastObservedAt = Math.max(0, ...areas.get(n.id)!.memberNodeIds.map((id) => seenNodes.get(id) ?? 0));
        return lastObservedAt > 0 ? { ...n, evidence: "observed" as const, lastObservedAt } : n;
      }),
      edges: edges.map((e) => {
        const seen = links.get(e.id)!.memberEdgeIds.flatMap((id) => {
          const edge = liveEdges.get(id);
          return edge?.lastObservedAt ? [edge] : [];
        });
        if (seen.length === 0) return e;
        return {
          ...e,
          evidence: "observed" as const,
          lastObservedAt: Math.max(...seen.map((s) => s.lastObservedAt!)),
          active: e.active || seen.some((s) => s.active),
        };
      }),
    };
  }

  /** Redraws once the latest edit is no longer recent, so the project settles back into its calm view. */
  private scheduleCalmRedraw(): void {
    if (this.calmTimer) clearTimeout(this.calmTimer);
    this.calmTimer = null;
    const wait = this.lastEditAt() + RECENT_EDIT_MS - Date.now();
    if (!this.started || wait <= 0) return;
    this.calmTimer = setTimeout(() => {
      this.calmTimer = null;
      this.recomputeAndBroadcast();
    }, wait + 250);
    this.calmTimer.unref();
  }

  private composeState(fromBatch = false): VisualState {
    const now = Date.now();
    const preview = this.devServer.getState();
    const speed = this.benchmarks.getState();
    const context = this.agentContext.read(false);
    const git = this.gitObserver.read(false).summary;

    const dataModel: DataModelState = {
      available: this.snapshot.entities.length > 0,
      entities: this.snapshot.entities,
      lastUpdatedAt: now,
    };

    const decision = this.decision.decide({
      snapshot: this.snapshot,
      preview,
      dataModel,
      speed,
      control: this.control,
      recentBatchFiles: this.recentBatchFiles,
      now,
    });

    const hasRecentEdits = now - this.lastEditAt() <= RECENT_EDIT_MS;
    const currentContext = this.currentAgentContext(context, hasRecentEdits, now);
    const scope = this.resolveScope(hasRecentEdits);
    const overview = scope === "overview" ? this.getOverview() : null;
    const focusFiles = currentContext.focusFiles;
    const slice = overview
      ? selectOverviewSlice(overview, this.snapshot, { focusFiles, now })
      : selectActiveFeatureSlice(this.snapshot, { maxNodes: MAX_ACTIVE_NODES, focusFiles, now });

    const translated = this.translator.translateSync({
      project: this.project,
      activeMode: decision.activeMode,
      preview,
      slice,
      agentContext: currentContext,
      hasRecentEdits,
      // Someone who picked the active files wants to know what those are, not what the project is about
      summary: overview?.caption ?? (this.control.blueprintScope === "active" ? null : this.project.description),
      speed,
      dataModel,
    });

    // Compared before live traffic is added, so a request passing through is not shown as a code change
    const diffed = this.withDiffStatus(translated.nodes, slice.edges, overview);
    const blueprint = {
      ...this.withLiveTraffic(diffed.nodes, diffed.edges, overview),
      totalRepoNodes: this.snapshot.nodes.size,
      hasSyntaxError: this.snapshot.parseErrorFiles.size > 0,
      scope,
    };

    if (fromBatch) {
      this.recordMoment({
        demoIndex: this.demoStep?.index,
        headline: translated.headline,
        caption: translated.caption,
        tone: translated.tone,
        mode: decision.activeMode,
        blueprint,
        dataModel,
        speed,
      });
    }

    this.translator.scheduleAiRefinement({ slice }, () => {
      this.recomputeAndBroadcast();
    });

    const registeredAvailable = this.registry
      .list()
      .filter((p) =>
        p.isAvailable({
          snapshot: this.snapshot,
          previewAvailable: preview.available || preview.detectedSource === "manual",
          dataAvailable: dataModel.available,
          speedAvailable: speed.available,
        })
      )
      .map((p) => p.id);

    this.version += 1;
    return {
      version: this.version,
      projectName: this.projectName,
      headline: translated.headline,
      caption: translated.caption,
      tone: translated.tone,
      activeMode: decision.activeMode,
      recommendedMode: decision.recommendedMode,
      switchReason: decision.reason,
      availableModes: registeredAvailable.length > 0 ? registeredAvailable : decision.availableModes,
      blueprint,
      preview: {
        ...preview,
        ...(this.cacheEnabled && preview.baseUrl ? this.snapshotter.getSnapshotStatus() : { snapshotAvailable: false }),
      },
      dataModel,
      speed,
      agentContext: context,
      agentContextEnabled: this.agentContext.isEnabled,
      activityOnly: this.agentContext.activityOnly,
      projectActivity: this.projectActivity.recent,
      activityDemo: this.activityDemo,
      cacheEnabled: this.cacheEnabled,
      gitEnabled: this.gitEnabled,
      tracesEnabled: this.tracesEnabled,
      git,
      moments: this.moments,
      retryHint: this.analyzer.getRetryHint(now),
      runtime: this.otlp.getSummary(),
      translator: this.translator.getStatus(),
      control: { ...this.control },
      demoMode: this.demoMode,
      demoStep: this.demoStep,
      updatedAt: now,
    };
  }

  private recomputeAndBroadcast(fromBatch = false): void {
    this.tracesPending = false;
    this.currentState = this.composeState(fromBatch);
    this.scheduleCalmRedraw();
    for (const listener of this.listeners) {
      try {
        listener(this.currentState);
      } catch {
        // Ignore broken listener
      }
    }
  }
}
