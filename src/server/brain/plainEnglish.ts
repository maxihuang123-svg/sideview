import path from "node:path";
import { serviceUrl } from "../serviceUrl.js";
import type {
  AgentContextState,
  BlueprintEdge,
  BlueprintNode,
  DataModelState,
  HeaderTone,
  NodeKind,
  NodeStatus,
  PreviewState,
  SpeedState,
  TranslatorConfigUpdate,
  TranslatorProvider,
  TranslatorStatus,
  ViewMode,
} from "../../shared/types.js";
import type { RepoNodeRecord } from "../analyzer/index.js";
import type { SlicedGraph, SliceNode } from "../analyzer/slicer.js";
import { MAX_TITLE_LENGTH } from "../analyzer/overview.js";
import { countOf, joinWords, splitWords, titleCase } from "../naming.js";
import type { ProjectMetadata } from "../observers/projectMetadata.js";

export interface TranslationOutput {
  headline: string;
  caption: string;
  tone: HeaderTone;
  nodes: BlueprintNode[];
}

export interface TranslationInput {
  project: ProjectMetadata;
  activeMode: ViewMode;
  slice: SlicedGraph;
  /** Only what is still current: a goal from this morning no longer says what is happening. */
  agentContext: AgentContextState;
  hasRecentEdits: boolean;
  /** One line about the project, shown while nothing is going on. */
  summary: string | null;
  preview: PreviewState;
  speed: SpeedState;
  dataModel?: DataModelState;
}

interface AiRefinement {
  headline?: string;
  caption?: string;
  nodeLabels?: Record<string, { label?: string; subtitle?: string }>;
}

type CloudProvider = Exclude<TranslatorProvider, "rules" | "ollama">;

const DEFAULT_CLOUD_MODELS: Record<CloudProvider, string> = {
  openai: "gpt-4o-mini",
  // The 3.5 Haiku generation is retired and answers every request with a 404
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-2.5-flash-lite",
};

const DANGLING_WORD = /^(?:and|or|but|with|without|for|from|to|the|a|an|of|in|on|at|by|so|that|which|when)$/i;
const MAX_CACHED_REFINEMENTS = 32;
const MAX_OUTPUT_TOKENS = 800;
const CLOUD_TIMEOUT_MS = 8000;
// A local model may first have to be loaded from disk
const OLLAMA_TIMEOUT_MS = 20_000;
const RETRY_AFTER_FAILURE_MS = 30_000;

function normalizeProvider(raw: unknown): TranslatorProvider | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value === "api") return "openai";
  return value === "rules" || value === "ollama" || isCloudProvider(value) ? value : null;
}

function isCloudProvider(value: string | null): value is CloudProvider {
  return value === "openai" || value === "anthropic" || value === "gemini";
}

/** What a source file offers, read from its exports: "Rank Products & Match Score". */
function describeExports(node: RepoNodeRecord, topic: string): string | null {
  if (!/\.[cm]?[jt]sx?$/.test(node.filePath)) return null;
  const known = topic.toLowerCase();
  const offers = [...new Set(node.hints.map((hint) => titleCase(splitWords(hint))))].filter(
    (words) => words.length > 2 && !known.includes(words.toLowerCase())
  );
  return offers.length > 0 ? joinWords(offers.slice(0, 2)) : null;
}

/** The last two parts of a path are enough to recognise a file: "components/Header.tsx". */
function shortPath(filePath: string): string {
  return filePath.split("/").slice(-2).join("/");
}

export function toFriendlyNodeLabel(node: RepoNodeRecord): { label: string; subtitle: string } {
  const topic =
    titleCase(
      splitWords(node.technicalName) || splitWords(path.basename(node.filePath, path.extname(node.filePath)))
    ) || "App";
  const has = (word: string) => topic.toLowerCase().includes(word);

  switch (node.kind) {
    case "ui":
      // The HTML file a site starts with is not the same thing as its `App` component
      if (/(?:^|\/)index\.html$/i.test(node.filePath)) {
        return { label: "Start Page", subtitle: `First page people open · ${shortPath(node.filePath)}` };
      }
      return {
        label: has("screen") || has("page") ? topic : `${topic} Screen`,
        subtitle: node.routePath ? `Visible interface at ${node.routePath}` : `Interface in ${shortPath(node.filePath)}`,
      };
    case "api":
      return {
        label: has("api") ? topic : `${topic} API`,
        subtitle: node.routePath ? `Handles requests at ${node.routePath}` : `Exchanges data in ${shortPath(node.filePath)}`,
      };
    case "db":
      return {
        label: has("database") || has("data") ? topic : `${topic} Data`,
        subtitle: `Stores & queries ${topic.toLowerCase()} records`,
      };
    case "style":
      return { label: `${topic} Styling`, subtitle: "Visual look, spacing & colors" };
    case "external":
      return { label: topic, subtitle: "External integration" };
    case "logic":
    default:
      return {
        label: has("logic") ? topic : `${topic} Logic`,
        subtitle: describeExports(node, topic) ?? `Code in ${shortPath(node.filePath)}`,
      };
  }
}

function deriveHeadline(params: TranslationInput): string {
  const { agentContext, slice } = params;
  if (agentContext.prompt) {
    // Turn a prompt like "Add instant product search and make it fast" into a concise 2-5 word title
    const cleaned = agentContext.prompt
      .replace(/^(?:please\s+)?(?:can you\s+)?(?:i want to\s+)?(?:let's\s+)?(?:add|build|create|implement|fix|update|make|write)\s+(?:a|an|the|some)?\s*/i, "")
      .replace(/[.,!?;:].*$/, "")
      .trim();
    const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 4);
    // The cut can land mid-sentence; "Instant Product Search And" reads like a mistake
    while (words.length > 1 && DANGLING_WORD.test(words[words.length - 1])) words.pop();
    if (words.length > 0) {
      return titleCase(words.join(" "));
    }
  }

  // Only a file that is being edited right now may stand for the whole project
  const active = params.hasRecentEdits ? slice.nodes.find((n) => slice.activeNodeIds.has(n.id)) : undefined;
  const topic = active ? (active.label ?? titleCase(splitWords(active.technicalName))) : "";
  return topic || params.project.name;
}

/** True when the drawn connections really lead from one block to the other. */
function hasPath(edges: BlueprintEdge[], from: string, to: string): boolean {
  const seen = new Set([from]);
  const queue = [from];
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (id === to) return true;
    for (const edge of edges) {
      if (edge.from === id && !seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return false;
}

/** Describes the drawing while nothing is being edited, without claiming more than it shows. */
function describeCalmDrawing(
  input: TranslationInput,
  friendlyNodes: BlueprintNode[]
): { caption: string; tone: HeaderTone } {
  if (input.summary) return { caption: input.summary, tone: "idle" };
  if (friendlyNodes.length === 0) {
    return { caption: "Watching your project — visuals update as soon as files change", tone: "idle" };
  }
  const first = friendlyNodes[0];
  const last = friendlyNodes[friendlyNodes.length - 1];
  if (first !== last && hasPath(input.slice.edges, first.id, last.id)) {
    return { caption: `${first.label} flows through to ${last.label}`, tone: "success" };
  }
  const files = new Set(friendlyNodes.map((n) => n.filePath)).size;
  return { caption: `Showing ${countOf(files, "file")} in this project`, tone: "idle" };
}

/** A viewer can choose Live before connecting an app. Only the local preview
 * observer knows whether the page can actually be displayed. */
function previewNotice(preview: PreviewState): string | null {
  if (!preview.available) {
    if (preview.baseUrl) return "Waiting for the app to respond.";
    return preview.autoDetect ? "Looking for a running app." : "Live preview is off.";
  }
  if (preview.authBlocked) return "This page requires sign-in.";
  return preview.embeddable ? null : "This page can’t be shown inside Sideview.";
}

function buildDeterministicCaption(
  input: TranslationInput,
  friendlyNodes: BlueprintNode[]
): { caption: string; tone: HeaderTone } {
  const { activeMode, slice, speed, dataModel } = input;
  const updatingNode = friendlyNodes.find((n) => n.status === "updating");
  if (updatingNode) {
    return {
      caption: `Updating ${updatingNode.label}…`,
      tone: "updating",
    };
  }

  if (activeMode === "data" && dataModel && dataModel.entities.length > 0) {
    const changed = dataModel.entities.filter((e) => e.recentlyChanged);
    const names = (changed.length > 0 ? changed : dataModel.entities)
      .slice(0, 2)
      .map((e) => e.friendlyName);
    return {
      caption:
        changed.length > 0
          ? `Updated the ${names.join(" and ")} ${names.length > 1 ? "models" : "model"}`
          : `Storing ${dataModel.entities.length} data model${dataModel.entities.length === 1 ? "" : "s"} (${names.join(", ")})`,
      tone: changed.length > 0 ? "active" : "success",
    };
  }

  if (activeMode === "speed" && speed.latest) {
    const s = speed.latest;
    if (s.noisy) {
      return {
        caption: `Measured ${s.name}, but results are noisy — needs another run`,
        tone: "active",
      };
    }
    const dir = s.afterValue < s.beforeValue ? "lower" : "higher";
    return {
      caption: s.deltaPercent === 0 ? `${s.name} held steady at ${s.afterValue} ${s.unit}`
          : `${s.name} is ${Math.abs(s.deltaPercent)}% ${dir} (${s.beforeValue} → ${s.afterValue} ${s.unit})`,
      tone: s.improved ? "success" : "updating",
    };
  }

  const building = friendlyNodes.filter((n) => n.status === "building");
  const reading = friendlyNodes.filter((n) => n.status === "reading");

  if (activeMode === "preview") {
    const uiNode = building.find((n) => n.kind === "ui") ?? friendlyNodes.find((n) => n.kind === "ui");
    if (!input.hasRecentEdits) {
      return input.summary
        ? { caption: input.summary, tone: "idle" }
        : { caption: "Showing your running app — it refreshes when files change", tone: "preview" };
    }
    return {
      caption: uiNode
        ? `Updating ${uiNode.label} live as changes save`
        : "Showing the live interface as the agent edits it",
      tone: "preview",
    };
  }

  if (building.length >= 2) {
    const [a, b] = building;
    const linked = slice.edges.some((e) => (e.from === a.id && e.to === b.id) || (e.from === b.id && e.to === a.id));
    return {
      caption: linked ? `Connecting ${a.label} with ${b.label}` : `Building ${a.label} and ${b.label}`,
      tone: "active",
    };
  }

  if (building.length === 1) {
    const b = building[0];
    const connectedEdge = slice.edges.find((e) => e.from === b.id || e.to === b.id);
    if (connectedEdge) {
      const otherId = connectedEdge.from === b.id ? connectedEdge.to : connectedEdge.from;
      const other = friendlyNodes.find((n) => n.id === otherId);
      if (other) {
        return {
          caption: `Shaping ${b.label} and linking it to ${other.label}`,
          tone: "active",
        };
      }
    }
    return {
      caption: `Building ${b.label}`,
      tone: "active",
    };
  }

  if (reading.length > 0) {
    return {
      caption: `Agent is inspecting ${reading[0].label}`,
      tone: "active",
    };
  }

  return describeCalmDrawing(input, friendlyNodes);
}

function resolveNodeStatus(
  node: SliceNode,
  slice: SlicedGraph,
  linkCount: number
): { status: NodeStatus; chipLabel: string } {
  // A file that has been broken since last week is not being updated right now
  if (node.hasParseError && slice.activeNodeIds.has(node.id)) {
    return { status: "updating", chipLabel: "Updating…" };
  }
  if (slice.activeNodeIds.has(node.id)) {
    return {
      status: "building",
      chipLabel: node.changeCount <= 1 && !node.memberCount ? "New" : "Building",
    };
  }
  if (slice.readingNodeIds.has(node.id)) {
    return { status: "reading", chipLabel: "Checking" };
  }
  if (linkCount > 0) {
    return { status: "connected", chipLabel: "Connected" };
  }
  return { status: "ready", chipLabel: "Ready" };
}

export class PlainEnglishTranslator {
  private selected: TranslatorProvider | null;
  private lastCloudProvider: CloudProvider = "openai";
  private ollamaModel: string | null;
  private ollamaHost: string;
  private apiBaseUrl: string;
  // Keys and models are kept per provider, so one vendor's key is never sent to another vendor
  private apiKeys = new Map<CloudProvider, string>();
  private apiModels = new Map<CloudProvider, string>();

  private refinements = new Map<string, AiRefinement>();
  private latestLabels: AiRefinement["nodeLabels"] = {};
  private inflight: AbortController | null = null;
  private retryAt = 0;

  /** Only explicit SIDEVIEW_* variables are read; keys meant for other tools are never picked up. */
  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.selected = normalizeProvider(env.SIDEVIEW_AI_PROVIDER) ?? "rules";
    this.ollamaModel = null;
    this.ollamaHost = "http://127.0.0.1:11434";
    this.apiBaseUrl = "https://api.openai.com/v1";
    if (this.selected === "ollama") {
      this.ollamaModel = env.SIDEVIEW_OLLAMA_MODEL?.trim() || null;
      if (env.SIDEVIEW_OLLAMA_HOST) this.ollamaHost = serviceUrl(env.SIDEVIEW_OLLAMA_HOST, true);
    } else if (isCloudProvider(this.selected)) {
      this.lastCloudProvider = this.selected;
      if (this.selected === "openai" && env.SIDEVIEW_AI_BASE_URL) {
        this.apiBaseUrl = serviceUrl(env.SIDEVIEW_AI_BASE_URL);
      }
      const key = env.SIDEVIEW_AI_API_KEY?.trim();
      if (key) this.apiKeys.set(this.selected, key);
      const model = env.SIDEVIEW_AI_MODEL?.trim();
      if (model) this.apiModels.set(this.selected, model);
    }
  }

  configure(update: TranslatorConfigUpdate): void {
    const provider = normalizeProvider(update.mode);
    if (!provider) throw new Error("Unknown provider");
    if (provider === "ollama") {
      if (update.ollamaHost?.trim()) this.ollamaHost = serviceUrl(update.ollamaHost, true);
      this.ollamaModel = update.ollamaModel?.trim() || null;
    } else if (isCloudProvider(provider)) {
      if (provider === "openai" && update.apiBaseUrl?.trim()) {
        const baseUrl = serviceUrl(update.apiBaseUrl);
        // A stored credential is valid only for the endpoint where it was entered.
        if (this.apiBaseUrl !== baseUrl) this.apiKeys.delete(provider);
        this.apiBaseUrl = baseUrl;
      }
      this.lastCloudProvider = provider;
      if (update.apiModel?.trim()) this.apiModels.set(provider, update.apiModel.trim());
      if (update.apiKey?.trim()) this.apiKeys.set(provider, update.apiKey.trim());
    } else {
      this.apiKeys.clear();
    }
    this.selected = provider;
    this.clearRefinements();
  }

  clearRefinements(): void {
    this.inflight?.abort();
    this.inflight = null;
    this.refinements.clear();
    this.latestLabels = {};
    this.retryAt = 0;
  }

  getStatus(): TranslatorStatus {
    const effective = this.getEffectiveMode();
    return {
      mode: effective,
      modelName: this.getModelName(effective),
      ollamaHost: this.ollamaHost,
      apiBaseUrl: this.apiBaseUrl,
      hasApiKey: this.apiKeys.has(this.lastCloudProvider),
    };
  }

  private getModelName(provider: TranslatorProvider): string | null {
    if (provider === "rules") return null;
    if (provider === "ollama") return this.ollamaModel;
    return this.apiModels.get(provider) ?? DEFAULT_CLOUD_MODELS[provider];
  }

  /** Falls back to the offline rules whenever the chosen provider is missing its key or model. */
  private getEffectiveMode(): TranslatorProvider {
    const wanted = this.selected;
    if (wanted === "ollama") return this.ollamaModel ? "ollama" : "rules";
    if (isCloudProvider(wanted)) return this.apiKeys.has(wanted) ? wanted : "rules";
    return "rules";
  }

  /**
   * Identifies one drawing by its blocks, connections and active parts. The open view is
   * left out on purpose, so switching between Blueprint, Live, Data and Speed never costs another AI call.
   */
  private graphSignature(slice: SlicedGraph): string {
    const provider = this.getEffectiveMode();
    return JSON.stringify([
      provider,
      this.getModelName(provider),
      slice.nodes.map((n) => [n.id, slice.activeNodeIds.has(n.id)]),
      slice.edges.map((e) => e.id),
    ]);
  }

  private readRefinement(signature: string): AiRefinement | null {
    const hit = this.refinements.get(signature);
    if (!hit) return null;
    this.refinements.delete(signature);
    this.refinements.set(signature, hit);
    return hit;
  }

  private storeRefinement(signature: string, refinement: AiRefinement): void {
    this.refinements.set(signature, refinement);
    if (this.refinements.size > MAX_CACHED_REFINEMENTS) {
      this.refinements.delete(this.refinements.keys().next().value!);
    }
  }

  translateSync(params: TranslationInput): TranslationOutput {
    const linkCounts = new Map<string, number>();
    for (const e of params.slice.edges) {
      linkCounts.set(e.from, (linkCounts.get(e.from) ?? 0) + 1);
      linkCounts.set(e.to, (linkCounts.get(e.to) ?? 0) + 1);
    }

    const aiEnabled = this.getEffectiveMode() !== "rules";
    const ai = aiEnabled ? this.readRefinement(this.graphSignature(params.slice)) : null;
    // Block names stay valid while a newer drawing is being described; headline and caption do not
    const aiLabels = ai?.nodeLabels ?? (aiEnabled ? this.latestLabels : undefined);
    // Data and Speed captions state real table names and measured numbers, which the AI never sees
    // While nothing is going on, the project's own name and description are more reliable than a guess
    const isIdle = !params.hasRecentEdits && !params.agentContext.prompt;
    const aiCaption =
      !isIdle && (params.activeMode === "blueprint" || params.activeMode === "preview") ? ai?.caption : undefined;
    const nodes: BlueprintNode[] = params.slice.nodes.map((n) => {
      const fallback =
        n.label && n.subtitle ? { label: n.label, subtitle: n.subtitle } : toFriendlyNodeLabel(n);
      const aiNode = aiLabels?.[n.id];
      const maxLabel = n.memberCount ? MAX_TITLE_LENGTH : 36;
      const aiLabel = aiNode?.label?.trim();
      const aiSubtitle = aiNode?.subtitle?.trim().slice(0, 68);
      const linkCount = linkCounts.get(n.id) ?? 0;
      const { status, chipLabel } = resolveNodeStatus(n, params.slice, linkCount);

      return {
        id: n.id,
        kind: n.kind,
        label: (aiLabel && aiLabel.length <= maxLabel ? aiLabel : "") || fallback.label,
        subtitle: aiSubtitle
          ? `${aiSubtitle}${n.memberCount ? ` · ${countOf(n.memberCount, "file")}` : ""}`
          : fallback.subtitle,
        technicalName: n.technicalName,
        filePath: n.filePath,
        line: n.line,
        status,
        chipLabel,
        evidence: n.evidence,
        routePath: n.routePath,
        lastChangedAt: n.lastChangedAt,
        changeCount: n.changeCount,
        linkCount,
        gitStatus: n.gitStatus,
        ...(n.memberCount ? { memberFiles: n.memberFiles, memberCount: n.memberCount } : {}),
      };
    });

    const { caption: fallbackCaption, tone } = buildDeterministicCaption(params, nodes);
    const notice = params.activeMode === "preview" ? previewNotice(params.preview) : null;

    return {
      headline: (!params.agentContext.prompt && !isIdle && ai?.headline?.trim().slice(0, 44)) || deriveHeadline(params),
      caption: notice || aiCaption?.trim().slice(0, 96) || fallbackCaption,
      tone: notice ? "idle" : tone,
      nodes,
    };
  }

  /**
   * Optional asynchronous refinement using an independent lightweight AI model
   * (Ollama local or cheap cloud API). Strictly grounded to real node IDs — never
   * creates fake nodes, never blocks UI updates, and uses 0 coding-agent tokens.
   */
  scheduleAiRefinement(
    params: { slice: SlicedGraph },
    onRefined: () => void
  ): void {
    if (this.getEffectiveMode() === "rules" || params.slice.nodes.length === 0) return;
    if (this.inflight || Date.now() < this.retryAt) return;

    const signature = this.graphSignature(params.slice);
    if (this.refinements.has(signature)) return;

    const request = new AbortController();
    this.inflight = request;
    const validIds = new Set(params.slice.nodes.map((n) => n.id));
    const systemPrompt =
      "You explain software architecture to a non-technical builder in plain English. " +
      "Return ONLY valid JSON: {\"headline\":\"2-4 words\",\"caption\":\"1 calm plain-English sentence of what is happening right now\",\"nodeLabels\":{\"<exact-node-id>\":{\"label\":\"2-3 friendly words\",\"subtitle\":\"5-8 plain words\"}}}. " +
      "NEVER invent node IDs that were not provided.";

    const userPayload = JSON.stringify({
      nodes: params.slice.nodes.map((n) => ({
        id: n.id,
        kind: n.kind,
        technicalName: n.technicalName,
        filePath: n.filePath,
        active: params.slice.activeNodeIds.has(n.id),
        ...(n.memberCount ? { contains: n.subtitle } : {}),
      })),
      connections: params.slice.edges.map((e) => `${e.from} -> ${e.to}`),
    });

    void this.callModel(systemPrompt, userPayload)
      .then((raw) => (raw ? this.parseAndValidate(raw, validIds) : null))
      .catch(() => null)
      .then((parsed) => {
        if (this.inflight !== request) return;
        this.inflight = null;
        if (!parsed) {
          // Silent fallback to deterministic rules; a wrong key or offline model is not hammered on every save
          this.retryAt = Date.now() + RETRY_AFTER_FAILURE_MS;
          return;
        }
        this.storeRefinement(signature, parsed);
        this.latestLabels = { ...this.latestLabels, ...parsed.nodeLabels };
        onRefined();
      });
  }

  private parseAndValidate(rawText: string, validIds: Set<string>): AiRefinement | null {
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    try {
      const obj = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      const result: AiRefinement = {};
      if (typeof obj.headline === "string" && obj.headline.trim()) {
        result.headline = obj.headline.trim().slice(0, 44);
      }
      if (typeof obj.caption === "string" && obj.caption.trim()) {
        result.caption = obj.caption.trim().slice(0, 96);
      }
      if (obj.nodeLabels && typeof obj.nodeLabels === "object") {
        const cleanLabels: Record<string, { label?: string; subtitle?: string }> = {};
        for (const [id, val] of Object.entries(obj.nodeLabels as Record<string, unknown>)) {
          if (!validIds.has(id) || !val || typeof val !== "object") continue;
          const v = val as Record<string, unknown>;
          cleanLabels[id] = {
            label: typeof v.label === "string" ? v.label.trim().slice(0, 36) : undefined,
            subtitle: typeof v.subtitle === "string" ? v.subtitle.trim().slice(0, 68) : undefined,
          };
        }
        result.nodeLabels = cleanLabels;
      }
      const hasContent =
        result.headline || result.caption || Object.keys(result.nodeLabels ?? {}).length > 0;
      return hasContent ? result : null;
    } catch {
      return null;
    }
  }

  private async callModel(systemPrompt: string, userPayload: string): Promise<string | null> {
    const provider = this.getEffectiveMode();
    const model = this.getModelName(provider);
    if (provider === "rules" || !model) return null;

    if (provider === "ollama") {
      const data = await this.postJson<{ response?: string }>(
        `${this.ollamaHost}/api/generate`,
        {},
        {
          model,
          format: "json",
          stream: false,
          prompt: `${systemPrompt}\n\nProject snapshot:\n${userPayload}`,
        },
        OLLAMA_TIMEOUT_MS
      );
      return data?.response ?? null;
    }

    const apiKey = this.apiKeys.get(provider);
    if (!apiKey) return null;

    if (provider === "anthropic") {
      const data = await this.postJson<{ content?: Array<{ type?: string; text?: string }> }>(
        "https://api.anthropic.com/v1/messages",
        { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
        {
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          // Current Haiku thinks by default, which would use up the small output budget. Other models
          // disagree on this field, so it is only sent where it is known to be accepted.
          ...(model.startsWith("claude-haiku-") ? { thinking: { type: "disabled" } } : {}),
          system: systemPrompt,
          messages: [{ role: "user", content: userPayload }],
        }
      );
      return data?.content?.map((block) => block.text ?? "").join("") || null;
    }

    if (provider === "gemini") {
      const data = await this.postJson<{
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      }>(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPayload }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
            responseMimeType: "application/json",
          },
        }
      );
      return data?.candidates?.[0]?.content?.parts?.[0]?.text ?? null;
    }

    const data = await this.postJson<{ choices?: Array<{ message?: { content?: string } }> }>(
      `${this.apiBaseUrl}/chat/completions`,
      { Authorization: `Bearer ${apiKey}` },
      {
        model,
        temperature: 0.2,
        max_tokens: MAX_OUTPUT_TOKENS,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPayload },
        ],
      }
    );
    return data?.choices?.[0]?.message?.content ?? null;
  }

  private async postJson<T>(
    url: string,
    headers: Record<string, string>,
    body: unknown,
    timeoutMs = CLOUD_TIMEOUT_MS
  ): Promise<T | null> {
    // Tie the timeout to this request only. Changing providers can start a
    // different request before the old response has finished returning.
    const request = this.inflight;
    if (!request) return null;
    const timer = setTimeout(() => request.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        redirect: "error",
        signal: request.signal,
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return res.ok ? ((await res.json()) as T) : null;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function getKindDisplayName(kind: NodeKind): string {
  switch (kind) {
    case "ui":
      return "Interface";
    case "api":
      return "API Endpoint";
    case "logic":
      return "Core Logic";
    case "db":
      return "Database";
    case "style":
      return "Styling";
    case "external":
      return "External";
  }
}
