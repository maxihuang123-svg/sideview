import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Cpu, Database, Globe, Layout, Palette, Plus, Sparkles, X, Zap } from "lucide-react";
import type {
  BlueprintNode,
  BlueprintScope,
  BlueprintState,
  NodeKind,
  NodeSnippetResponse,
} from "../../shared/types";
import { screenToCheck } from "../utils/plainOverview";
import { routeEdges, type CardRect, type EdgeHeading, type RoutedEdge } from "../utils/routeEdges";

interface BlueprintViewProps {
  blueprint: BlueprintState;
  plain?: boolean;
  demo?: boolean;
  /** Switches between the areas of the whole project and the files being worked on; left out while replaying */
  onSetScope?: (scope: BlueprintScope) => void;
  /** Any change to this value closes Code Peek (used for Escape and replay steps) */
  resetSelectionKey?: string | number;
  /** Lets the app know whether Code Peek is open, so Escape closes the top layer first */
  onPeekChange?: (open: boolean) => void;
  /** True while showing a past moment; Code Peek always reads today's file */
  replaying?: boolean;
}

interface BlueprintRow {
  key: string;
  nodes: BlueprintNode[];
}

const LAYER_GROUPS: Array<{ key: string; kinds: NodeKind[] }> = [
  { key: "ui", kinds: ["ui", "style"] },
  { key: "api", kinds: ["api"] },
  { key: "logic", kinds: ["logic"] },
  { key: "db", kinds: ["db", "external"] },
];

const SCOPES: Array<{ scope: BlueprintScope; label: string; title: string }> = [
  { scope: "overview", label: "Overview", title: "The main areas of the whole project" },
  { scope: "active", label: "Active files", title: "The files around the latest changes" },
];

/** Smaller projects fit on one drawing, so there is nothing to switch between. */
const MIN_NODES_FOR_SCOPES = 7;

/** Longer names need the full width; two cards only share a row when both stay readable. */
const MAX_COMPACT_LABEL = 16;

/** Splits one layer into rows of one full-width or two compact cards. */
function layOutRows(key: string, members: BlueprintNode[], isOverview: boolean): BlueprintRow[] {
  const rows: BlueprintRow[] = [];
  for (let i = 0; i < members.length; ) {
    const pair = members.slice(i, i + 2);
    const sideBySide = !isOverview && pair.length === 2 && pair.every((n) => n.label.length <= MAX_COMPACT_LABEL);
    const nodes = sideBySide ? pair : pair.slice(0, 1);
    rows.push({ key: `${key}-${rows.length}`, nodes });
    i += nodes.length;
  }
  return rows;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** File name plus its nearest folders; the full path is shown above the code. */
function splitPath(filePath: string): { folder: string; name: string } {
  const parts = filePath.split("/");
  const name = parts.pop()!;
  return { folder: parts.slice(-2).join("/"), name };
}

const EDGE_TONES = {
  observed: { stroke: "#2dd4bf", accent: "#2dd4bf", pulse: "#99f6e4", width: 1.9 },
  active: { stroke: "rgba(96, 165, 250, 0.78)", accent: "#60a5fa", pulse: "#bfdbfe", width: 1.85 },
  calm: { stroke: "rgba(52, 211, 153, 0.45)", accent: "#34d399", pulse: "#a7f3d0", width: 1.5 },
};

function edgeTone(edge: RoutedEdge) {
  if (edge.evidence === "observed") return EDGE_TONES.observed;
  return edge.active ? EDGE_TONES.active : EDGE_TONES.calm;
}

function arrowPath({ x, y }: { x: number; y: number }, heading: EdgeHeading): string {
  switch (heading) {
    case "down":
      return `M ${x - 3.8} ${y - 5} L ${x} ${y} L ${x + 3.8} ${y - 5}`;
    case "up":
      return `M ${x - 3.8} ${y + 5} L ${x} ${y} L ${x + 3.8} ${y + 5}`;
    case "right":
      return `M ${x - 4.4} ${y - 3.6} L ${x} ${y} L ${x - 4.4} ${y + 3.6}`;
    case "left":
      return `M ${x + 4.4} ${y - 3.6} L ${x} ${y} L ${x + 4.4} ${y + 3.6}`;
  }
}

/** Layout position inside the canvas, unaffected by entrance or glide animations. */
function measureCard(el: HTMLElement, canvas: HTMLElement): CardRect {
  let left = 0;
  let top = 0;
  let cursor: HTMLElement | null = el;
  while (cursor && cursor !== canvas) {
    left += cursor.offsetLeft;
    top += cursor.offsetTop;
    cursor = cursor.offsetParent as HTMLElement | null;
  }
  return { left, top, width: el.offsetWidth, height: el.offsetHeight };
}

function formatLatency(ms: number): string {
  return `${ms < 10 ? Math.round(ms * 10) / 10 : Math.round(ms)} ms`;
}

function renderKindIcon(kind: NodeKind) {
  switch (kind) {
    case "ui":
      return <Layout size={16} strokeWidth={1.9} />;
    case "api":
      return <Zap size={16} strokeWidth={1.9} />;
    case "db":
      return <Database size={16} strokeWidth={1.9} />;
    case "style":
      return <Palette size={16} strokeWidth={1.9} />;
    case "external":
      return <Globe size={16} strokeWidth={1.9} />;
    case "logic":
    default:
      return <Cpu size={16} strokeWidth={1.9} />;
  }
}

export const BlueprintView: React.FC<BlueprintViewProps> = ({
  blueprint,
  plain = false,
  demo = false,
  onSetScope,
  resetSelectionKey,
  onPeekChange,
  replaying = false,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** File picked from the list of an area; until then its main file is shown */
  const [showCodeFor, setShowCodeFor] = useState<string | null>(null);
  const [pickedFile, setPickedFile] = useState<string | null>(null);
  const [snippet, setSnippet] = useState<NodeSnippetResponse | null>(null);
  const [loadingSnippet, setLoadingSnippet] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const nodeEls = useRef<Map<string, HTMLButtonElement>>(new Map());
  const [svgSize, setSvgSize] = useState({ width: 340, height: 320 });
  const [edgePaths, setEdgePaths] = useState<RoutedEdge[]>([]);

  const selectedNode: BlueprintNode | null = useMemo(
    () => blueprint.nodes.find((n) => n.id === selectedId) ?? null,
    [blueprint.nodes, selectedId]
  );

  useEffect(() => {
    setSelectedId(null);
  }, [resetSelectionKey]);

  useEffect(() => {
    setPickedFile(null);
    setShowCodeFor(null);
  }, [selectedId, plain]);

  const isOverview = blueprint.scope === "overview";
  const memberFiles = useMemo(() => {
    const files = selectedNode?.memberFiles ?? [];
    if (!selectedNode || files.length < 2) return [];
    return [selectedNode.filePath, ...files.filter((f) => f !== selectedNode.filePath)];
  }, [selectedNode]);
  const showCode = !plain || (selectedId !== null && showCodeFor === selectedId);
  const peekFile = !showCode ? null
    : pickedFile && memberFiles.includes(pickedFile) ? pickedFile : (selectedNode?.filePath ?? null);

  const peekOpen = selectedNode !== null;
  useEffect(() => {
    onPeekChange?.(peekOpen);
    return () => onPeekChange?.(false);
  }, [peekOpen, onPeekChange]);

  // Organize nodes into architectural rows, from the interface at the top to the data at the bottom
  const rows = useMemo(
    () =>
      LAYER_GROUPS.flatMap((group) =>
        layOutRows(
          group.key,
          blueprint.nodes.filter((n) => group.kinds.includes(n.kind)),
          isOverview
        )
      ),
    [blueprint.nodes, isOverview]
  );

  // Measure real card rectangles and route every edge around them
  const recomputeEdges = useCallback(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const rects = new Map<string, CardRect>();
    const rowOf = new Map<string, number>();
    rows.forEach((row, rowIndex) => {
      for (const node of row.nodes) {
        const el = nodeEls.current.get(node.id);
        if (!el) continue;
        rects.set(node.id, measureCard(el, canvas));
        rowOf.set(node.id, rowIndex);
      }
    });
    for (const id of nodeEls.current.keys()) {
      if (!rowOf.has(id)) nodeEls.current.delete(id);
    }

    // Free space beside the cards: the centred canvas margin plus the view's own padding
    const viewPadding = container.parentElement
      ? parseFloat(getComputedStyle(container.parentElement).paddingLeft) || 0
      : 0;
    const gutter = (container.clientWidth - canvas.offsetWidth) / 2 + viewPadding;

    setSvgSize({
      width: Math.max(1, canvas.offsetWidth),
      height: Math.max(1, canvas.offsetHeight),
    });
    setEdgePaths(routeEdges(blueprint.edges, rects, rowOf, gutter));
  }, [blueprint.edges, rows]);

  useLayoutEffect(() => {
    recomputeEdges();
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    const ro = new ResizeObserver(recomputeEdges);
    ro.observe(container);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [recomputeEdges]);

  // Fetch safe inline code snippet when a user clicks a card to inspect it
  useEffect(() => {
    if (!peekFile) {
      setSnippet(null);
      return;
    }
    let cancelled = false;
    setLoadingSnippet(true);
    fetch(`/api/node-snippet?file=${encodeURIComponent(peekFile)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NodeSnippetResponse | null) => {
        if (!cancelled) {
          setSnippet(data);
          setLoadingSnippet(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSnippet(null);
          setLoadingSnippet(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [peekFile]);

  const connectedLabels = useMemo(() => {
    if (!selectedNode) return { outgoing: [], incoming: [], possible: [] };
    const nodeById = new Map(blueprint.nodes.map((n) => [n.id, n.label]));
    const outgoing: string[] = [];
    const incoming: string[] = [];
    const possible = new Set<string>();
    for (const e of blueprint.edges) {
      if (e.evidence === "inferred") {
        const other = e.from === selectedNode.id ? e.to : e.to === selectedNode.id ? e.from : null;
        if (other && nodeById.has(other)) possible.add(nodeById.get(other)!);
        continue;
      }
      if (e.from === selectedNode.id && nodeById.has(e.to)) outgoing.push(nodeById.get(e.to)!);
      if (e.to === selectedNode.id && nodeById.has(e.from)) incoming.push(nodeById.get(e.from)!);
    }
    return { outgoing, incoming, possible: [...possible] };
  }, [selectedNode, blueprint.nodes, blueprint.edges]);

  if (blueprint.nodes.length === 0) {
    return (
      <div className="empty-canvas">
        <div className="empty-ring">
          <Sparkles size={20} />
        </div>
        <div className="empty-title">Watching your workspace</div>
        <div className="empty-sub">
          Save a change to see which parts of your app it touches.
        </div>
      </div>
    );
  }

  const check = plain && !demo ? screenToCheck(blueprint) : null;
  const hasEdits = blueprint.nodes.some((n) => n.status === "building" || n.status === "updating");
  const fileCount = blueprint.nodes.reduce((sum, n) => sum + (n.memberCount ?? 0), 0);
  // Picking another file of the same area keeps the old code in place until the new one has arrived
  const isStale = loadingSnippet && snippet !== null && snippet.filePath !== peekFile;
  const showsSnippet = snippet !== null && (!loadingSnippet || (isStale && memberFiles.includes(snippet.filePath)));

  return (
    <>
      <div className="bp-container" ref={containerRef} onClick={() => setSelectedId(null)}>
        {onSetScope && blueprint.scope && blueprint.totalRepoNodes >= MIN_NODES_FOR_SCOPES && (
          <div className="bp-scope" role="group" aria-label="Blueprint scope">
            {SCOPES.map(({ scope, label, title }) => (
              <button
                key={scope}
                type="button"
                title={title}
                aria-pressed={blueprint.scope === scope}
                onClick={() => {
                  if (blueprint.scope !== scope) onSetScope(scope);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {check && (
          <aside className="where-to-look" aria-label="Where to look">
            <Layout size={19} aria-hidden />
            <div>
              <span>{check.possible ? "Possible connection" : "Where to look"}</span>
              <p><strong>{check.screen}</strong> · {check.reason}</p>
            </div>
          </aside>
        )}
        <div className="bp-graph-canvas" ref={canvasRef}>
          {/* Real measured cubic-bezier SVG connector layer */}
          <svg
            className="bp-svg-overlay"
            width={svgSize.width}
            height={svgSize.height}
            viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
            aria-hidden="true"
          >
            <defs>
              <filter id="svEdgeGlow">
                <feGaussianBlur stdDeviation="2.4" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>
            {edgePaths.map((edge) => {
              const tone = edgeTone(edge);
              return (
                <g key={edge.id} className="bp-edge" data-evidence={edge.evidence}>
                  <path
                    d={edge.d}
                    fill="none"
                    stroke={tone.stroke}
                    strokeWidth={tone.width}
                    strokeLinecap="round"
                    strokeDasharray={edge.evidence === "inferred" ? "4 4" : undefined}
                  />
                  <circle cx={edge.start.x} cy={edge.start.y} r="2.4" fill={tone.accent} />
                  <path
                    d={arrowPath(edge.end, edge.heading)}
                    fill="none"
                    stroke={tone.accent}
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  {(edge.active || edge.evidence === "observed") && (
                    <circle className="bp-edge-pulse" r="2.6" fill={tone.pulse} filter="url(#svEdgeGlow)">
                      <animateMotion dur="1.7s" repeatCount="indefinite" path={edge.d} />
                    </circle>
                  )}
                </g>
              );
            })}
          </svg>

          <div className="bp-layers">
            {rows.map((row) => {
              const compact = row.nodes.length > 1;
              return (
                <div key={row.key} className={`bp-layer-row ${compact ? "two-col" : "one-col"}`}>
                  <AnimatePresence mode="popLayout">
                    {row.nodes.map((node) => {
                      const isSelected = selectedNode?.id === node.id;
                      const observed = node.evidence === "observed";
                      const isCalm = node.status === "connected" || node.status === "ready";
                      // The chip already tells how many files an area has, so its description does not repeat it
                      const count = node.memberCount && isCalm ? plural(node.memberCount, "file") : null;
                      const subtitle = count ? node.subtitle.replace(` · ${count}`, "") : node.subtitle;
                      return (
                        <motion.button
                          key={node.id}
                          layout
                          ref={(el) => {
                            if (el) nodeEls.current.set(node.id, el);
                          }}
                          type="button"
                          data-kind={node.kind}
                          data-diff={node.diffStatus}
                          aria-expanded={isSelected}
                          className={`bp-card ${compact ? "compact" : ""} ${node.status} ${isSelected ? "selected" : ""}`}
                          initial={{ opacity: 0, y: 12, scale: 0.96 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, scale: 0.94 }}
                          transition={{ duration: 0.34, ease: [0.22, 1, 0.36, 1] }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedId((prev) => (prev === node.id ? null : node.id));
                          }}
                        >
                          {node.diffStatus === "added" && (
                            <span className="bp-added-badge" title="New piece">
                              <Plus size={9} strokeWidth={3} aria-hidden="true" />
                              <span className="sr-only">New piece</span>
                            </span>
                          )}
                          <div className="bp-icon-box">
                            {renderKindIcon(node.kind)}
                            {observed && (
                              <span className="bp-live-dot" title="Observed live">
                                <span className="sr-only">Observed live</span>
                              </span>
                            )}
                          </div>
                          <div className="bp-card-body">
                            <div className="bp-card-top">
                              <span className="bp-card-title">{node.label}</span>
                              {(count || node.chipLabel) && <span className={`bp-chip ${count ? "count" : node.status}`}>
                                {count ?? node.chipLabel}
                              </span>}
                            </div>
                            {(!compact || plain) && <div className="bp-card-sub">{subtitle}</div>}
                          </div>
                        </motion.button>
                      );
                    })}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>
        </div>

        {isOverview ? (
          <div className="bp-slice-note">
            {plural(blueprint.nodes.length, "area")} · {plural(fileCount, "file")} in project
          </div>
        ) : (
          blueprint.totalRepoNodes > blueprint.nodes.length && (
            <div className="bp-slice-note">
              {plain ? "Showing the parts around this change" : hasEdits
                ? `Focused on ${plural(blueprint.nodes.length, "active piece")} · ${blueprint.totalRepoNodes} total in project`
                : `Showing ${blueprint.nodes.length} of ${plural(blueprint.totalRepoNodes, "piece")} in project`}
            </div>
          )
        )}
      </div>

      {/* Code Peek v2 with real inline code snippet, kept in view while the graph scrolls */}
      <div className="code-peek-anchor">
        <AnimatePresence>
          {selectedNode && (
            <motion.div
              className="code-peek"
              initial={{ opacity: 0, y: 14 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 12 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="code-peek-head">
                <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                  <span className="code-peek-title">{selectedNode.label}</span>
                  {selectedNode.gitStatus && selectedNode.gitStatus !== "clean" && (
                    <span className="git-pill">
                      {selectedNode.gitStatus === "added" ? "New in Git" : "Modified"}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="code-peek-close"
                  aria-label="Close code details"
                  onClick={() => setSelectedId(null)}
                >
                  <X size={14} />
                </button>
              </div>

              {showCode ? (
                <div className="code-peek-path" title={peekFile ?? undefined}>
                  {peekFile}
                  {selectedNode.routePath ? ` · ${selectedNode.routePath}` : ""}
                </div>
              ) : <p className="overview-role">{selectedNode.subtitle}</p>}

              {selectedNode.observedLatencyMs != null && (
                <div className="code-peek-observed">
                  <span className="bp-live-dot inline" aria-hidden="true" />
                  Observed live · {formatLatency(selectedNode.observedLatencyMs)}
                </div>
              )}

              {(connectedLabels.incoming.length > 0 || connectedLabels.outgoing.length > 0 || connectedLabels.possible.length > 0) && (
                <div className="code-peek-links">
                  {connectedLabels.incoming.length > 0 && (
                    <span>Used by {connectedLabels.incoming.join(", ")}</span>
                  )}
                  {connectedLabels.outgoing.length > 0 && (
                    <span>{plain ? "Uses " : "Talks to "}{connectedLabels.outgoing.join(", ")}</span>
                  )}
                  {connectedLabels.possible.length > 0 && (
                    <span>May connect to {connectedLabels.possible.join(", ")}</span>
                  )}
                </div>
              )}

              {showCode && memberFiles.length > 0 && (
                <>
                  <ul className="peek-files" aria-label={`Files in ${selectedNode.label}`}>
                    {memberFiles.map((file) => {
                      const { folder, name } = splitPath(file);
                      return (
                        <li key={file}>
                          <button
                            type="button"
                            title={file}
                            aria-pressed={file === peekFile}
                            onClick={() => setPickedFile(file)}
                          >
                            <span className="peek-file-name">{name}</span>
                            <span className="peek-file-folder">{folder}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {(selectedNode.memberCount ?? 0) > memberFiles.length && (
                    <div className="code-peek-note">
                      The {memberFiles.length} most connected of {selectedNode.memberCount} files
                    </div>
                  )}
                </>
              )}

              {!showCode ? (
                <button type="button" className="overview-link" onClick={() => setShowCodeFor(selectedNode.id)}>
                  View code
                </button>
              ) : showsSnippet ? (
                <>
                  {replaying && <div className="code-peek-note">Code shown is today's version</div>}
                  <pre className={`code-snippet-box ${isStale ? "stale" : ""}`} aria-busy={isStale}>
                    <code>{snippet.code}</code>
                  </pre>
                </>
              ) : loadingSnippet ? (
                <div className="code-snippet-box muted">Loading code preview…</div>
              ) : (
                <div className="code-peek-meta">{selectedNode.subtitle}</div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
};
