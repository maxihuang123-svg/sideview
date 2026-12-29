import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { AppWindow, ArrowLeftRight, Database, Globe, Palette, Workflow, X, type LucideIcon } from "lucide-react";
import type {
  BlueprintNode,
  BlueprintScope,
  BlueprintState,
  NodeKind,
  NodeSnippetResponse,
} from "../../shared/types";
import { routeEdges, type CardRect, type EdgeHeading, type RoutedEdge } from "../utils/routeEdges";

interface BlueprintViewProps {
  blueprint: BlueprintState;
  plain?: boolean;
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
  { scope: "overview", label: "Whole project", title: "The main areas of the whole project" },
  { scope: "active", label: "Recent work", title: "The files around the latest changes" },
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

const KIND_ICONS: Record<NodeKind, LucideIcon> = {
  ui: AppWindow, style: Palette, api: ArrowLeftRight, logic: Workflow, db: Database, external: Globe,
};

/** Calm parts need no label. Only something new, changed or in progress is worth a word. */
function statusLabel(node: BlueprintNode): string {
  if (node.status === "building") return node.diffStatus === "added" ? "Added" : "Changed";
  if (node.status === "updating") return "Editing";
  if (node.status === "reading") return "In focus";
  return node.diffStatus === "added" ? "New" : "";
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

export const BlueprintView: React.FC<BlueprintViewProps> = ({
  blueprint,
  plain = false,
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

  const reduceMotion = useReducedMotion();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const peekRef = useRef<HTMLDivElement | null>(null);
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

    // Free space beside the cards, up to the edge of the surface they sit on
    const surface = container.closest(".sv-stage") ?? container;
    const gutter = canvas.getBoundingClientRect().left - surface.getBoundingClientRect().left;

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

  // Keep the selected part clear of the details, including when a sidebar resizes.
  useLayoutEffect(() => {
    const card = selectedId ? nodeEls.current.get(selectedId) : undefined;
    const panel = peekRef.current;
    if (!card || !panel) return;
    const observer = new ResizeObserver(() => {
      let scroller = card.parentElement;
      while (scroller && getComputedStyle(scroller).overflowY !== "auto") scroller = scroller.parentElement;
      if (!scroller) return;
      const rect = card.getBoundingClientRect();
      const covered = rect.bottom + 16 - panel.getBoundingClientRect().top;
      const above = rect.top - scroller.getBoundingClientRect().top - 8;
      const delta = above < 0 ? above : Math.min(above, Math.max(0, covered));
      if (Math.abs(delta) > 1) scroller.scrollBy({ top: delta, behavior: reduceMotion ? "auto" : "smooth" });
    });
    observer.observe(card);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [selectedId, reduceMotion]);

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
        <div className="empty-title">Nothing to map yet</div>
        <p className="empty-sub">When this project contains an app, its parts and their connections appear here.</p>
      </div>
    );
  }

  const closePeek = () => {
    if (selectedId) nodeEls.current.get(selectedId)?.focus({ preventScroll: true });
    setSelectedId(null);
  };

  const hasEdits = blueprint.nodes.some((n) => n.status === "building" || n.status === "updating");
  const DetailTitle = plain && !replaying ? "h3" : "h2";
  const fileCount = blueprint.nodes.reduce((sum, n) => sum + (n.memberCount ?? 0), 0);
  // Picking another file of the same area keeps the old code in place until the new one has arrived
  const isStale = loadingSnippet && snippet !== null && snippet.filePath !== peekFile;
  const showsSnippet = snippet !== null && (!loadingSnippet || (isStale && memberFiles.includes(snippet.filePath)));

  return (
    <>
      <div className="bp-container" ref={containerRef} onClick={() => setSelectedId(null)}>
        {!plain && onSetScope && blueprint.scope && blueprint.totalRepoNodes >= MIN_NODES_FOR_SCOPES && (
          <div className="choices bp-scope" role="group" aria-label="Map scope">
            {SCOPES.map(({ scope, label, title }) => (
              <button
                key={scope}
                type="button"
                className="choice"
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
        <div className="bp-graph-canvas" ref={canvasRef}>
          <svg
            className="bp-svg-overlay"
            width={svgSize.width}
            height={svgSize.height}
            viewBox={`0 0 ${svgSize.width} ${svgSize.height}`}
            aria-hidden="true"
          >
            {edgePaths.map((edge) => (
              <g key={edge.id} className="bp-edge" data-evidence={edge.evidence} data-active={edge.active}>
                <path d={edge.d} strokeDasharray={edge.evidence === "inferred" ? "4 4" : undefined} />
                <path d={arrowPath(edge.end, edge.heading)} />
              </g>
            ))}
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
                      const Icon = KIND_ICONS[node.kind];
                      // The count already tells how many files an area has, so its description does not repeat it
                      const count = node.memberCount && isCalm ? plural(node.memberCount, "file") : null;
                      const subtitle = count ? node.subtitle.replace(` · ${count}`, "") : node.subtitle;
                      const status = count ?? statusLabel(node);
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
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                          onClick={(e) => {
                            e.stopPropagation();
                            setSelectedId((prev) => (prev === node.id ? null : node.id));
                          }}
                        >
                          <Icon className="bp-icon" size={17} aria-hidden />
                          <span className="bp-card-body">
                            <span className="bp-card-top">
                              <span className="bp-card-title">{node.label}</span>
                              {status && <span className={`bp-chip ${count ? "count" : node.status}`}>{status}</span>}
                            </span>
                            {(!compact || plain) && <span className="bp-card-sub">{subtitle}</span>}
                            {observed && <span className="bp-observed">Seen running</span>}
                          </span>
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
            {plural(blueprint.nodes.length, "area")}, {plural(fileCount, "file")}
          </div>
        ) : (
          blueprint.totalRepoNodes > blueprint.nodes.length && (
            <div className="bp-slice-note">
              {plain ? "Showing the parts around this change" : hasEdits
                ? `Showing ${plural(blueprint.nodes.length, "part")} around the latest work, of ${blueprint.totalRepoNodes} in the project`
                : `Showing ${blueprint.nodes.length} of ${plural(blueprint.totalRepoNodes, "part")} in the project`}
            </div>
          )
        )}
      </div>

      {/* Details of the chosen part, kept in view while the map scrolls */}
      <div className="code-peek-anchor">
        <AnimatePresence>
          {selectedNode && (
            <motion.div
              ref={peekRef}
              className="code-peek"
              role="group"
              aria-label={`About ${selectedNode.label}`}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            >
              <div className="code-peek-head">
                <DetailTitle>{selectedNode.label}</DetailTitle>
                {selectedNode.gitStatus && selectedNode.gitStatus !== "clean" && (
                  <span className="git-note">{selectedNode.gitStatus === "added" ? "New in Git" : "Modified"}</span>
                )}
                <button type="button" className="icon-btn" aria-label="Close details" onClick={closePeek}>
                  <X size={16} aria-hidden />
                </button>
              </div>

              {showCode ? (
                <div className="code-peek-path" title={peekFile ?? undefined}>
                  {peekFile}
                  {selectedNode.routePath ? ` · ${selectedNode.routePath}` : ""}
                </div>
              ) : <p>{selectedNode.subtitle}</p>}

              {selectedNode.observedLatencyMs != null && (
                <p className="code-peek-observed">Seen running, took {formatLatency(selectedNode.observedLatencyMs)}</p>
              )}

              {(connectedLabels.incoming.length > 0 || connectedLabels.outgoing.length > 0 || connectedLabels.possible.length > 0) && (
                <div className="code-peek-links">
                  {connectedLabels.incoming.length > 0 && (
                    <span>Used by {connectedLabels.incoming.join(", ")}</span>
                  )}
                  {connectedLabels.outgoing.length > 0 && (
                    <span>Uses {connectedLabels.outgoing.join(", ")}</span>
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
                <button type="button" className="btn" onClick={() => setShowCodeFor(selectedNode.id)}>
                  View code
                </button>
              ) : showsSnippet ? (
                <>
                  {replaying && <div className="code-peek-note">This is the file as it is today</div>}
                  <pre className={`code-snippet-box ${isStale ? "stale" : ""}`} aria-busy={isStale}
                    tabIndex={0} aria-label="Current code excerpt">
                    <code>{snippet.code}</code>
                  </pre>
                </>
              ) : loadingSnippet ? (
                <div className="code-snippet-box muted">Loading the file…</div>
              ) : (
                <p>{selectedNode.subtitle}</p>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
};
