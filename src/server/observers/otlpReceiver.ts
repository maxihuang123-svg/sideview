import type { BlueprintEdge, BlueprintNode, OtlpSummary } from "../../shared/types.js";

const MAX_SPANS = 200;
const MAX_SAMPLES_PER_KEY = 40;
const MAX_TRACKED_KEYS = 80;
const MAX_PARENT_HOPS = 16;
const LATENCY_WINDOW = 10;
const MIN_SAMPLES_FOR_SHIFT = 6;
const MIN_SHIFT_PERCENT = 20;
const SUMMARY_ACTIVE_MS = 5 * 60 * 1000;
const MAX_PLAUSIBLE_MS = 24 * 60 * 60 * 1000;

/** How long an edge keeps its "live traffic" pulse after the last matching span. */
export const OBSERVED_ACTIVE_WINDOW_MS = 30_000;

export interface ObservedSpeedDelta {
  id: string;
  name: string;
  beforeMs: number;
  afterMs: number;
  samples: number;
  variancePercent: number | null;
}

interface ObservedSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  route: string | null;
  method: string | null;
  table: string | null;
  durationMs: number | null;
  receivedAt: number;
}

interface LatencySeries {
  label: string;
  samples: number[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readAttributes(raw: unknown): Map<string, string> {
  const result = new Map<string, string>();
  for (const item of asArray(raw)) {
    const attr = asRecord(item);
    const value = asRecord(attr?.value);
    if (typeof attr?.key !== "string" || !value) continue;
    const scalar = value.stringValue ?? value.intValue ?? value.doubleValue;
    if (typeof scalar === "string" || typeof scalar === "number") {
      result.set(attr.key, String(scalar));
    }
  }
  return result;
}

function toNanos(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function computeDurationMs(start: unknown, end: unknown): number | null {
  const startNs = toNanos(start);
  const endNs = toNanos(end);
  if (startNs === null || endNs === null || endNs < startNs) return null;
  const ms = Number(endNs - startNs) / 1e6;
  // An unset start time arrives as 0, which would otherwise read as a decades-long request
  return ms > MAX_PLAUSIBLE_MS ? null : ms;
}

function normalizeRoute(raw: string): string | null {
  const withoutQuery = raw.trim().split(/[?#]/)[0];
  if (!withoutQuery) return null;
  const rooted = withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
  return rooted.replace(/\/+$/, "") || "/";
}

/** Collapses concrete IDs, so /orders/41 and /orders/42 count as one route instead of flooding history. */
function collapseIds(route: string): string {
  return route
    .split("/")
    .map((seg) => (/^(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{24,})$/i.test(seg) ? ":id" : seg))
    .join("/");
}

function extractRoute(attrs: Map<string, string>, spanName: string): string | null {
  const template = attrs.get("http.route");
  if (template) return normalizeRoute(template);
  const concrete = attrs.get("url.path") ?? attrs.get("http.target");
  const fromName = spanName.match(/^(?:GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)/)?.[1];
  const normalized = normalizeRoute(concrete ?? fromName ?? "");
  return normalized ? collapseIds(normalized) : null;
}

/**
 * "public.order_items", "OrderItem" and "order_items" all describe the same table. Plural endings are
 * trimmed from both sides of the comparison, so the key only has to be consistent, not a real word.
 */
function tableKey(raw: string): string {
  const base = raw.replace(/["'`[\]]/g, "").split(".").pop() ?? "";
  const flat = base.toLowerCase().replace(/[^a-z0-9]/g, "");
  return flat.replace(/[es]+$/, "").replace(/y$/, "i") || flat;
}

function isParamSegment(seg: string): boolean {
  return /^(?::.+|\[.+\]|\{.+\}|<.+>)$/.test(seg);
}

/** Scores how specifically a code route describes an observed one; null means no match. */
function matchRoute(codeRoute: string, observedRoute: string): number | null {
  const code = (normalizeRoute(codeRoute) ?? "/").split("/").slice(1);
  const seen = observedRoute.split("/").slice(1);
  let score = 0;
  for (let i = 0; i < code.length; i++) {
    const seg = code[i];
    if (/^(?:\*.*|\[+\.\.\..+\]+)$/.test(seg)) {
      // A bare "/*" is global middleware rather than an endpoint
      return i === 0 ? null : score;
    }
    if (i >= seen.length) return null;
    if (seg === seen[i]) score += 2;
    else if (isParamSegment(seg)) score += 1;
    else return null;
  }
  return code.length === seen.length ? score : null;
}

function nodeMethod(node: BlueprintNode): string | null {
  return node.technicalName.match(/^(GET|POST|PUT|PATCH|DELETE)\b/)?.[1] ?? null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Typical distance from the median in percent. A single slow outlier barely moves it. */
function relativeSpread(values: number[], center: number): number {
  return (median(values.map((v) => Math.abs(v - center))) / center) * 100;
}

function round(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}

function pushSample(series: Map<string, LatencySeries>, key: string, label: string, value: number): void {
  const entry = series.get(key) ?? { label, samples: [] };
  entry.samples = [...entry.samples, value].slice(-MAX_SAMPLES_PER_KEY);
  // Re-insert so the least recently seen key is always the first one dropped
  series.delete(key);
  series.set(key, entry);
  if (series.size > MAX_TRACKED_KEYS) {
    series.delete(series.keys().next().value!);
  }
}

/**
 * Passive OpenTelemetry listener: turns traces the user's app already emits into real latencies and
 * live connections on the Blueprint. Keeps only a short in-memory history; nothing is stored or forwarded.
 */
export class OtlpTraceObserver {
  private spans: ObservedSpan[] = [];
  private routeSeries = new Map<string, LatencySeries>();
  private tableSeries = new Map<string, LatencySeries>();
  private lastTraceAt = 0;

  ingestOtlpJson(payload: unknown): { acceptedSpans: number } {
    const now = Date.now();
    const incoming: ObservedSpan[] = [];

    for (const resource of asArray(asRecord(payload)?.resourceSpans)) {
      for (const scope of asArray(asRecord(resource)?.scopeSpans)) {
        for (const raw of asArray(asRecord(scope)?.spans)) {
          const span = asRecord(raw);
          if (!span || (!span.spanId && !span.name)) continue;
          incoming.push(this.recordSpan(span, now));
        }
      }
    }

    if (incoming.length > 0) {
      this.spans = [...this.spans, ...incoming].slice(-MAX_SPANS);
      this.lastTraceAt = now;
    }
    return { acceptedSpans: incoming.length };
  }

  getSummary(): OtlpSummary {
    const routes = new Set<string>();
    for (const span of this.spans) {
      if (span.route) routes.add(span.route);
    }
    return {
      active: this.lastTraceAt > 0 && Date.now() - this.lastTraceAt < SUMMARY_ACTIVE_MS,
      observedSpans: this.spans.length,
      observedRoutes: Array.from(routes).sort(),
      lastTraceAt: this.lastTraceAt,
    };
  }

  enrichBlueprint(
    nodes: BlueprintNode[],
    edges: BlueprintEdge[]
  ): { nodes: BlueprintNode[]; edges: BlueprintEdge[] } {
    if (this.spans.length === 0) return { nodes, edges };
    const now = Date.now();

    const nodesBySpan = new Map<string, string[]>();
    const seenAt = new Map<string, number>();
    const seriesByNode = new Map<string, LatencySeries>();
    for (const span of this.spans) {
      const matched = this.matchSpan(span, nodes);
      if (matched.length === 0) continue;
      nodesBySpan.set(this.spanKey(span.traceId, span.spanId), matched);
      const series = span.table
        ? this.tableSeries.get(tableKey(span.table))
        : this.routeSeries.get(this.routeKey(span));
      for (const id of matched) {
        seenAt.set(id, span.receivedAt);
        if (series) seriesByNode.set(id, series);
      }
    }

    const observedEdges = this.collectObservedEdges(nodesBySpan);

    return {
      nodes: nodes.map((node) => {
        const lastObservedAt = seenAt.get(node.id);
        if (lastObservedAt === undefined) return node;
        const recent = seriesByNode.get(node.id)?.samples.slice(-LATENCY_WINDOW) ?? [];
        return {
          ...node,
          evidence: "observed" as const,
          lastObservedAt,
          ...(recent.length > 0 ? { observedLatencyMs: round(median(recent)) } : {}),
        };
      }),
      edges: edges.map((edge) => {
        const lastObservedAt = observedEdges.get(`${edge.from}->${edge.to}`);
        if (lastObservedAt === undefined) return edge;
        return {
          ...edge,
          evidence: "observed" as const,
          lastObservedAt,
          active: edge.active || now - lastObservedAt < OBSERVED_ACTIVE_WINDOW_MS,
        };
      }),
    };
  }

  /** Reports a route only when its recent half is clearly faster or slower than its older half. */
  getObservedSpeedDeltas(): ObservedSpeedDelta[] {
    const deltas: ObservedSpeedDelta[] = [];
    for (const [key, series] of this.routeSeries.entries()) {
      const { samples } = series;
      if (samples.length < MIN_SAMPLES_FOR_SHIFT) continue;
      const mid = samples.length >> 1;
      const older = samples.slice(0, mid);
      const recent = samples.slice(mid);
      const beforeMs = median(older);
      const afterMs = median(recent);
      if (beforeMs <= 0 || afterMs <= 0) continue;

      const variancePercent = Math.max(relativeSpread(older, beforeMs), relativeSpread(recent, afterMs));
      const shiftPercent = (Math.abs(beforeMs - afterMs) / beforeMs) * 100;
      if (shiftPercent < Math.max(MIN_SHIFT_PERCENT, variancePercent)) continue;

      deltas.push({
        id: `otlp:${key}`,
        name: series.label,
        beforeMs: round(beforeMs),
        afterMs: round(afterMs),
        samples: samples.length,
        variancePercent: round(variancePercent, 1),
      });
    }
    return deltas;
  }

  private recordSpan(raw: Record<string, unknown>, receivedAt: number): ObservedSpan {
    const attrs = readAttributes(raw.attributes);
    const name = asText(raw.name);
    const span: ObservedSpan = {
      traceId: asText(raw.traceId),
      spanId: asText(raw.spanId),
      parentSpanId: asText(raw.parentSpanId),
      name,
      route: extractRoute(attrs, name),
      method: (attrs.get("http.request.method") ?? attrs.get("http.method"))?.toUpperCase() ?? null,
      table: attrs.get("db.sql.table") ?? attrs.get("db.collection.name") ?? null,
      durationMs: computeDurationMs(raw.startTimeUnixNano, raw.endTimeUnixNano),
      receivedAt,
    };

    if (span.durationMs !== null) {
      if (span.table) {
        pushSample(this.tableSeries, tableKey(span.table), span.table, span.durationMs);
      } else if (span.route && this.measuresWholeRequest(raw.kind, span)) {
        const label = span.method ? `${span.method} ${span.route}` : span.route;
        pushSample(this.routeSeries, this.routeKey(span), label, span.durationMs);
      }
    }
    return span;
  }

  /**
   * Frameworks such as Express repeat `http.route` on every inner middleware span. Counting those
   * would drag the median toward zero, so nested internal and client spans are not latency samples.
   */
  private measuresWholeRequest(kind: unknown, span: ObservedSpan): boolean {
    const isServer = kind === 2 || kind === "SPAN_KIND_SERVER";
    const isUnspecified = kind === undefined || kind === null || kind === 0 || kind === "SPAN_KIND_UNSPECIFIED";
    return isServer || isUnspecified || !span.parentSpanId;
  }

  private routeKey(span: ObservedSpan): string {
    return `${span.method ?? "ANY"} ${span.route}`;
  }

  private spanKey(traceId: string, spanId: string): string {
    return `${traceId}:${spanId}`;
  }

  private matchSpan(span: ObservedSpan, nodes: BlueprintNode[]): string[] {
    if (span.table) {
      const key = tableKey(span.table);
      return nodes.filter((n) => n.kind === "db" && tableKey(n.technicalName) === key).map((n) => n.id);
    }
    if (!span.route) return [];

    let best = -1;
    let ids: string[] = [];
    for (const node of nodes) {
      if (node.kind !== "api" || !node.routePath) continue;
      const method = nodeMethod(node);
      if (method && span.method && method !== span.method) continue;
      const score = matchRoute(node.routePath, span.route);
      if (score === null || score < best) continue;
      if (score > best) {
        best = score;
        ids = [];
      }
      ids.push(node.id);
    }
    return ids;
  }

  /** Climbs from each matched span to the closest ancestor that belongs to a different node. */
  private collectObservedEdges(nodesBySpan: Map<string, string[]>): Map<string, number> {
    const byKey = new Map(this.spans.map((s) => [this.spanKey(s.traceId, s.spanId), s]));
    const observed = new Map<string, number>();
    for (const span of this.spans) {
      const childIds = nodesBySpan.get(this.spanKey(span.traceId, span.spanId));
      if (!childIds) continue;
      let parentId = span.parentSpanId;
      for (let hop = 0; parentId && hop < MAX_PARENT_HOPS; hop++) {
        const parentKey = this.spanKey(span.traceId, parentId);
        const parentNodeIds = nodesBySpan.get(parentKey)?.filter((id) => !childIds.includes(id)) ?? [];
        if (parentNodeIds.length > 0) {
          for (const from of parentNodeIds) {
            for (const to of childIds) observed.set(`${from}->${to}`, span.receivedAt);
          }
          break;
        }
        parentId = byKey.get(parentKey)?.parentSpanId ?? "";
      }
    }
    return observed;
  }
}
