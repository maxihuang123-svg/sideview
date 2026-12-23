import type { BlueprintEdge, BlueprintNode, NodeKind } from "../../shared/types.js";
import type { RepoGraphSnapshot, RepoNodeRecord } from "./index.js";

const LAYER_ORDER: Record<NodeKind, number> = {
  ui: 0,
  style: 1,
  api: 2,
  logic: 3,
  db: 4,
  external: 5,
};

/** How long after a save a file still counts as being worked on. */
export const RECENT_EDIT_MS = 2 * 60 * 1000;

/** Overview areas already come with their own wording; single files get theirs from the translator. */
export type SliceNode = RepoNodeRecord &
  Partial<Pick<BlueprintNode, "label" | "subtitle" | "memberFiles" | "memberCount">>;

export interface SlicedGraph {
  nodes: SliceNode[];
  edges: BlueprintEdge[];
  activeNodeIds: Set<string>;
  readingNodeIds: Set<string>;
}

/**
 * Selects the 1..maxNodes most meaningful nodes representing the feature currently
 * being built or investigated, avoiding giant repository spaghetti graphs in a narrow sidebar.
 */
export function selectActiveFeatureSlice(
  snapshot: RepoGraphSnapshot,
  options: {
    maxNodes?: number;
    focusFiles?: string[];
    now?: number;
  } = {}
): SlicedGraph {
  const maxNodes = options.maxNodes ?? 6;
  const now = options.now ?? Date.now();
  const focusFiles = new Set((options.focusFiles ?? []).map((f) => f.replace(/\\/g, "/")));

  // Exclude standalone style nodes from the architecture diagram unless they are the only nodes
  const nonStyleNodes = Array.from(snapshot.nodes.values()).filter((n) => n.kind !== "style");
  const pool = nonStyleNodes.length > 0 ? nonStyleNodes : Array.from(snapshot.nodes.values());

  if (pool.length === 0) {
    return { nodes: [], edges: [], activeNodeIds: new Set(), readingNodeIds: new Set() };
  }

  // Adjacency lists (undirected for neighborhood expansion)
  const neighbors = new Map<string, Set<string>>();
  for (const n of pool) neighbors.set(n.id, new Set());
  for (const e of snapshot.edges) {
    if (neighbors.has(e.from) && neighbors.has(e.to)) {
      neighbors.get(e.from)!.add(e.to);
      neighbors.get(e.to)!.add(e.from);
    }
  }

  // Identify recently edited nodes and passively read focus nodes
  const activeNodeIds = new Set<string>();
  const readingNodeIds = new Set<string>();

  for (const n of pool) {
    if (n.changeCount > 0 && now - n.lastChangedAt <= RECENT_EDIT_MS) {
      activeNodeIds.add(n.id);
    }
    if (focusFiles.has(n.filePath)) {
      readingNodeIds.add(n.id);
    }
  }

  // Build seed priority order
  const seedIds: string[] = [];
  const sortedByActivity = [...pool].sort((a, b) => {
    const aFocus = focusFiles.has(a.filePath) ? 1 : 0;
    const bFocus = focusFiles.has(b.filePath) ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    // The latest save always wins. Untouched files only carry an old disk date, which says nothing here
    const aEdited = a.changeCount > 0 ? 1 : 0;
    const bEdited = b.changeCount > 0 ? 1 : 0;
    if (aEdited !== bEdited) return bEdited - aEdited;
    if (aEdited && a.lastChangedAt !== b.lastChangedAt) return b.lastChangedAt - a.lastChangedAt;
    if (a.changeCount !== b.changeCount) return b.changeCount - a.changeCount;
    const degDiff = (neighbors.get(b.id)?.size ?? 0) - (neighbors.get(a.id)?.size ?? 0);
    if (degDiff !== 0) return degDiff;
    return LAYER_ORDER[a.kind] - LAYER_ORDER[b.kind];
  });

  for (const n of sortedByActivity) {
    if (activeNodeIds.has(n.id) || readingNodeIds.has(n.id)) {
      seedIds.push(n.id);
    }
  }
  if (seedIds.length === 0) {
    seedIds.push(sortedByActivity[0].id);
  }

  // BFS expansion from seeds favoring connected vertical architecture layers
  const selectedIds = new Set<string>();
  const kindCounts = new Map<NodeKind, number>();
  const addSelected = (id: string): boolean => {
    if (selectedIds.has(id) || selectedIds.size >= maxNodes) return false;
    const node = snapshot.nodes.get(id);
    if (!node) return false;
    selectedIds.add(id);
    kindCounts.set(node.kind, (kindCounts.get(node.kind) ?? 0) + 1);
    return true;
  };

  // 1) Add top seeds (up to 3 directly edited/focused nodes first)
  for (const id of seedIds.slice(0, 3)) {
    addSelected(id);
  }

  // 2) Expand connected neighbors (1-hop then 2-hop), strictly limiting duplicates per layer so the flow stays diverse
  const MAX_PER_KIND = 2;
  let frontier = Array.from(selectedIds);
  for (let hop = 0; hop < 3 && selectedIds.size < maxNodes && frontier.length > 0; hop++) {
    const candidates = new Set<string>();
    for (const id of frontier) {
      for (const nb of neighbors.get(id) ?? []) {
        if (!selectedIds.has(nb)) candidates.add(nb);
      }
    }
    const rankedCandidates = Array.from(candidates)
      .map((id) => snapshot.nodes.get(id)!)
      .sort((a, b) => {
        // Prefer missing architectural layers (e.g. connect UI -> API -> Logic -> DB)
        const aLayerCount = kindCounts.get(a.kind) ?? 0;
        const bLayerCount = kindCounts.get(b.kind) ?? 0;
        if (aLayerCount !== bLayerCount) return aLayerCount - bLayerCount;
        // Then recency
        if (a.lastChangedAt !== b.lastChangedAt) return b.lastChangedAt - a.lastChangedAt;
        // Then degree
        return (neighbors.get(b.id)?.size ?? 0) - (neighbors.get(a.id)?.size ?? 0);
      });

    const nextFrontier: string[] = [];
    for (const cand of rankedCandidates) {
      if ((kindCounts.get(cand.kind) ?? 0) >= MAX_PER_KIND) continue;
      if (addSelected(cand.id)) {
        nextFrontier.push(cand.id);
      }
      if (selectedIds.size >= maxNodes) break;
    }
    frontier = nextFrontier;
  }

  // A project that fits on one drawing is shown completely
  if (pool.length <= maxNodes) for (const n of sortedByActivity) addSelected(n.id);

  // 3) If graph is still sparse (e.g. disconnected frontend/backend pieces), fill remaining slots with diverse layers
  if (selectedIds.size < Math.min(4, maxNodes)) {
    for (const cand of sortedByActivity) {
      if (selectedIds.size >= maxNodes) break;
      if ((kindCounts.get(cand.kind) ?? 0) >= MAX_PER_KIND) continue;
      addSelected(cand.id);
    }
  }

  // Sort strictly top-to-bottom by architectural layer (UI -> API -> Logic -> DB)
  const selectedNodes = Array.from(selectedIds)
    .map((id) => snapshot.nodes.get(id)!)
    .sort((a, b) => {
      const layerDiff = LAYER_ORDER[a.kind] - LAYER_ORDER[b.kind];
      if (layerDiff !== 0) return layerDiff;
      if (a.lastChangedAt !== b.lastChangedAt) return b.lastChangedAt - a.lastChangedAt;
      return a.id.localeCompare(b.id);
    });

  // Keep edges between selected nodes, orienting visual flow top-down if needed
  const edges: BlueprintEdge[] = snapshot.edges
    .filter((e) => selectedIds.has(e.from) && selectedIds.has(e.to))
    .map((e) => ({
      ...e,
      active: activeNodeIds.has(e.from) || activeNodeIds.has(e.to),
    }));

  return {
    nodes: selectedNodes,
    edges,
    activeNodeIds,
    readingNodeIds,
  };
}
