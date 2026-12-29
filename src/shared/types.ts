export type ViewMode = "blueprint" | "preview" | "data" | "speed";

export type EvidenceLevel = "detected" | "inferred" | "observed";

export type NodeKind = "ui" | "api" | "logic" | "db" | "external" | "style";

export type NodeStatus = "building" | "connected" | "ready" | "updating" | "reading";

export type DiffStatus = "added" | "updated" | "unchanged";

export interface BlueprintNode {
  id: string;
  kind: NodeKind;
  label: string;
  subtitle: string;
  technicalName: string;
  filePath: string;
  line?: number;
  status: NodeStatus;
  chipLabel: string;
  evidence: EvidenceLevel;
  routePath?: string;
  lastChangedAt: number;
  changeCount: number;
  linkCount: number;
  gitStatus?: "added" | "modified" | "clean";
  diffStatus?: DiffStatus;
  observedLatencyMs?: number;
  lastObservedAt?: number;
  /** Set on overview cards, which stand for a whole area: its files, sorted by path and capped for large areas. */
  memberFiles?: string[];
  /** Exact number of files in the area, even when `memberFiles` is capped. */
  memberCount?: number;
}

export interface BlueprintEdge {
  id: string;
  from: string;
  to: string;
  label?: string;
  evidence: EvidenceLevel;
  active: boolean;
  diffStatus?: DiffStatus;
  lastObservedAt?: number;
}

/** `overview` shows the areas of the whole project, `active` the files around the current work. */
export type BlueprintScope = "overview" | "active";

export interface BlueprintState {
  nodes: BlueprintNode[];
  edges: BlueprintEdge[];
  totalRepoNodes: number;
  hasSyntaxError: boolean;
  scope?: BlueprintScope;
}

export interface DataField {
  name: string;
  friendlyName: string;
  type: string;
  isKey?: boolean;
  isRelation?: boolean;
  targetModel?: string;
}

export interface DataModelEntity {
  id: string;
  name: string;
  friendlyName: string;
  filePath: string;
  fields: DataField[];
  relations: Array<{ field: string; target: string; targetId: string }>;
  recentlyChanged: boolean;
}

export interface DataModelState {
  available: boolean;
  entities: DataModelEntity[];
  lastUpdatedAt: number;
}

export interface PreviewState {
  available: boolean;
  baseUrl: string | null;
  activeRoute: string;
  fullUrl: string | null;
  embeddable: boolean;
  embedBlockReason: string | null;
  authBlocked?: boolean;
  detectedSource: "manual" | "auto" | "none";
  autoDetect?: boolean;
  buildStatus: "ok" | "updating" | "error";
  routes: string[];
  lastUpdatedFile: string | null;
  lastUpdatedAt: number;
  snapshotAvailable?: boolean;
  beforeSnapshotUrl?: string | null;
  afterSnapshotUrl?: string | null;
  snapshotUpdatedAt?: number;
}

export interface BenchmarkRunSummary {
  id: string;
  name: string;
  unit: "ms" | "ops/s" | "kb" | "s";
  beforeValue: number;
  afterValue: number;
  deltaPercent: number;
  improved: boolean;
  lowerIsBetter: boolean;
  samples: number;
  variancePercent: number | null;
  noisy: boolean;
  sourceFile: string;
  measuredAt: number;
  contextNote: string;
  trend?: number[];
}

export interface SpeedState {
  available: boolean;
  latest: BenchmarkRunSummary | null;
  historyCount: number;
}

/** Coarse categories only. No raw tools, commands, arguments, URLs or responses. */
export type AgentTask = "explore" | "inspect" | "plan" | "research" | "edit" | "check" | "build" |
  "preview" | "review" | "delegate" | "setup" | "run";

export interface AgentActivity {
  source: "codex" | "claude-code";
  task: AgentTask;
  timestamp: number;
  result: "requested" | "ok" | "error";
}

export interface ProjectActivity {
  source: "project";
  task: "writing" | "graphics" | "media" | "sheet" | "presentation" | "analysis" | "data" |
    "screen" | "appearance" | "checks" | "requests" | "settings" | "work" | "measurements" | "files";
  subject: string;
  change: "added" | "updated" | "removed";
  timestamp: number;
}

export type Activity = AgentActivity | ProjectActivity;

export interface AgentContextState {
  activity?: AgentActivity[];
  source: "claude-code" | "codex" | "opencode" | "cursor" | "git" | "manual" | "none";
  prompt: string | null;
  focusFiles: string[];
  updatedAt: number;
}

export type TranslatorProvider = "rules" | "ollama" | "openai" | "anthropic" | "gemini";

export interface TranslatorStatus {
  mode: TranslatorProvider;
  modelName: string | null;
  ollamaHost?: string;
  apiBaseUrl?: string;
  hasApiKey?: boolean;
}

export interface GitSummary {
  isRepo: boolean;
  branch: string | null;
  changedFiles: number;
  addedLines: number;
  deletedLines: number;
}

export interface MomentSnapshot {
  demoIndex?: number;
  headline: string;
  caption: string;
  tone: HeaderTone;
  mode: ViewMode;
  blueprint: BlueprintState;
  dataModel: DataModelState;
  speed: SpeedState;
}

export interface StoryMoment {
  id: string;
  timestamp: number;
  summary: string;
  mode: ViewMode;
  kind: "blueprint" | "preview" | "data" | "speed";
  snapshot?: MomentSnapshot;
}

export interface RetryHint {
  filePath: string;
  nodeLabel: string;
  count: number;
  message: string;
}

export interface OtlpSummary {
  active: boolean;
  observedSpans: number;
  observedRoutes: string[];
  lastTraceAt: number;
}

export interface ControlState {
  autoFollow: boolean;
  pinned: boolean;
  manualMode: ViewMode | null;
  manualGoal: string | null;
  /** `auto` opens with the overview and switches to the active files while they are being edited. */
  blueprintScope?: BlueprintScope | "auto";
}

export type HeaderTone = "active" | "preview" | "success" | "idle" | "updating";

/** Only filled from the bundled synthetic fixtures. Real project code never rides the state stream. */
export interface DemoStep {
  index: number;
  file: string;
  source: string;
}

export interface VisualState {
  version: number;
  projectName: string;
  headline: string;
  caption: string;
  tone: HeaderTone;
  activeMode: ViewMode;
  recommendedMode: ViewMode;
  switchReason: string;
  availableModes: ViewMode[];
  blueprint: BlueprintState;
  preview: PreviewState;
  dataModel: DataModelState;
  speed: SpeedState;
  agentContext: AgentContextState;
  agentContextEnabled: boolean;
  activityOnly: boolean;
  projectActivity: ProjectActivity[];
  cacheEnabled: boolean;
  gitEnabled: boolean;
  tracesEnabled: boolean;
  git: GitSummary;
  moments: StoryMoment[];
  retryHint: RetryHint | null;
  runtime: OtlpSummary;
  translator: TranslatorStatus;
  control: ControlState;
  demoMode: boolean;
  demoStep?: DemoStep;
  activityDemo?: { step: number; total: number; actions: AgentActivity[] };
  updatedAt: number;
}

export interface ControlCommand {
  action:
    | "set_mode"
    | "set_auto"
    | "toggle_pin"
    | "set_goal"
    | "set_route"
    | "disable_agent_context"
    | "set_preview_url"
    | "set_blueprint_scope";
  mode?: ViewMode;
  goal?: string | null;
  route?: string;
  previewUrl?: string | null;
  blueprintScope?: BlueprintScope | "auto";
}

export interface TranslatorConfigUpdate {
  mode: TranslatorProvider | "api";
  ollamaModel?: string | null;
  ollamaHost?: string | null;
  apiKey?: string | null;
  apiBaseUrl?: string | null;
  apiModel?: string | null;
}

export interface NodeSnippetResponse {
  filePath: string;
  language: string;
  startLine: number;
  code: string;
  totalLines: number;
}

export interface VisualizationCandidate {
  mode: ViewMode;
  available: boolean;
  score: number;
  reason: string;
}
