import type { BlueprintEdge, EvidenceLevel } from "../../shared/types";

export interface CardRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type EdgeHeading = "down" | "up" | "left" | "right";

export interface RoutedEdge {
  id: string;
  d: string;
  start: { x: number; y: number };
  end: { x: number; y: number };
  heading: EdgeHeading;
  active: boolean;
  evidence: EvidenceLevel;
}

type Side = "top" | "bottom" | "left" | "right";
type RailSide = "left" | "right";

interface Port {
  side: Side;
  sortKey: number;
  /** 0..1 position along the card side, assigned once every port on that side is known */
  at: number;
}

interface PlannedEdge {
  edge: BlueprintEdge;
  from: CardRect;
  to: CardRect;
  fromRow: number;
  toRow: number;
  rail: RailSide | null;
  lane: number;
  fromPort: Port;
  toPort: Port;
}

const START_GAP = 2;
const TIP_GAP = 3;
const FIRST_LANE = 10;
const LANE_STEP = 5;
const EDGE_TOLERANCE = 2;
const MIN_PORT_DISTANCE = 20;

const centerX = (r: CardRect) => r.left + r.width / 2;
const centerY = (r: CardRect) => r.top + r.height / 2;

/**
 * Orders ports along a card's left/right side so nested rails never cross:
 * links going up sit above links going down, and farther cards use the outer lane.
 */
function railSortKey(self: CardRect, other: CardRect): number {
  const distance = Math.abs(centerY(other) - centerY(self));
  return centerY(other) < centerY(self) ? distance - 1e6 : 1e6 - distance;
}

function spreadPorts(ports: Port[]) {
  ports.sort((a, b) => a.sortKey - b.sortKey);
  const vertical = ports[0].side === "left" || ports[0].side === "right";
  // Cards are short, so side anchors only fan out as far as their number needs
  const reach = vertical ? Math.min(0.3, 0.12 * (ports.length - 1)) : 0.22;
  const min = 0.5 - reach;
  const max = 0.5 + reach;
  ports.forEach((port, i) => {
    port.at = ports.length === 1 ? 0.5 : min + ((max - min) * i) / (ports.length - 1);
  });
}

function portPoint(rect: CardRect, port: Port, gap: number) {
  switch (port.side) {
    case "top":
      return { x: rect.left + rect.width * port.at, y: rect.top - gap };
    case "bottom":
      return { x: rect.left + rect.width * port.at, y: rect.top + rect.height + gap };
    case "left":
      return { x: rect.left - gap, y: rect.top + rect.height * port.at };
    case "right":
      return { x: rect.left + rect.width + gap, y: rect.top + rect.height * port.at };
  }
}

/** Lines a port of the wider card up with a single port opposite, so the link drops straight down. */
function straighten(planned: PlannedEdge[], groups: Map<string, Port[]>) {
  const groupOf = (id: string, port: Port) => groups.get(`${port.side}:${id}`)!;
  for (const { edge, from, to, fromRow, toRow, rail, fromPort, toPort } of planned) {
    if (rail || fromRow === toRow) continue;
    const fromWider = from.width >= to.width;
    const [wide, port, group] = fromWider ? [from, fromPort, groupOf(edge.from, fromPort)] : [to, toPort, groupOf(edge.to, toPort)];
    const [narrow, other, opposite] = fromWider ? [to, toPort, groupOf(edge.to, toPort)] : [from, fromPort, groupOf(edge.from, fromPort)];
    if (opposite.length !== 1) continue;
    const at = (narrow.left + narrow.width * other.at - wide.left) / wide.width;
    // Neighbours on the same side keep their order and some distance
    const i = group.indexOf(port);
    const gap = MIN_PORT_DISTANCE / wide.width;
    const min = i > 0 ? group[i - 1].at + gap : 0.08;
    const max = i < group.length - 1 ? group[i + 1].at - gap : 0.92;
    if (at >= min && at <= max) port.at = at;
  }
}

const HEADING_INTO: Record<Side, EdgeHeading> = {
  top: "down",
  bottom: "up",
  left: "right",
  right: "left",
};

/**
 * Routes every link between measured cards:
 * - neighbours in one row get a short straight link
 * - neighbouring rows get an S-curve with its own anchor on each card
 * - links that skip a row travel along the outer gutter, so they never cross a middle card
 */
export function routeEdges(
  edges: BlueprintEdge[],
  rects: Map<string, CardRect>,
  rowOf: Map<string, number>,
  gutterWidth: number
): RoutedEdge[] {
  const all = [...rects.values()];
  if (all.length === 0) return [];
  const minLeft = Math.min(...all.map((r) => r.left));
  const maxRight = Math.max(...all.map((r) => r.left + r.width));

  const rowTop = new Map<number, number>();
  const rowBottom = new Map<number, number>();
  for (const [id, rect] of rects) {
    const row = rowOf.get(id);
    if (row === undefined) continue;
    rowTop.set(row, Math.min(rowTop.get(row) ?? Infinity, rect.top));
    rowBottom.set(row, Math.max(rowBottom.get(row) ?? -Infinity, rect.top + rect.height));
  }

  const touches = (rect: CardRect, side: RailSide) =>
    side === "left"
      ? rect.left <= minLeft + EDGE_TOLERANCE
      : rect.left + rect.width >= maxRight - EDGE_TOLERANCE;

  const railUse: Record<RailSide, number> = { left: 0, right: 0 };
  const pickRail = (from: CardRect, to: CardRect): RailSide => {
    const reach = (side: RailSide) => Number(touches(from, side)) + Number(touches(to, side));
    const diff = reach("left") - reach("right");
    const side = diff > 0 ? "left" : diff < 0 ? "right" : railUse.left <= railUse.right ? "left" : "right";
    railUse[side] += 1;
    return side;
  };

  const planned: PlannedEdge[] = [];
  for (const edge of edges) {
    const from = rects.get(edge.from);
    const to = rects.get(edge.to);
    const fromRow = rowOf.get(edge.from);
    const toRow = rowOf.get(edge.to);
    if (!from || !to || fromRow === undefined || toRow === undefined || edge.from === edge.to) continue;

    const rowGap = toRow - fromRow;
    let rail: RailSide | null = null;
    let fromPort: Port;
    let toPort: Port;

    if (rowGap === 0) {
      const leftToRight = centerX(from) <= centerX(to);
      const order = planned.length;
      fromPort = { side: leftToRight ? "right" : "left", sortKey: order, at: 0.5 };
      toPort = { side: leftToRight ? "left" : "right", sortKey: order, at: 0.5 };
    } else {
      const down = rowGap > 0;
      fromPort = { side: down ? "bottom" : "top", sortKey: centerX(to), at: 0.5 };
      toPort = { side: down ? "top" : "bottom", sortKey: centerX(from), at: 0.5 };

      if (Math.abs(rowGap) > 1) {
        rail = pickRail(from, to);
        const railX = rail === "left" ? -1e6 : 1e6;
        fromPort = touches(from, rail)
          ? { side: rail, sortKey: railSortKey(from, to), at: 0.5 }
          : { ...fromPort, sortKey: railX };
        toPort = touches(to, rail)
          ? { side: rail, sortKey: railSortKey(to, from), at: 0.5 }
          : { ...toPort, sortKey: railX };
      }
    }

    planned.push({ edge, from, to, fromRow, toRow, rail, lane: 0, fromPort, toPort });
  }

  // Every link gets its own anchor on each side of a card, incoming and outgoing alike
  const portGroups = new Map<string, Port[]>();
  const addPort = (nodeId: string, port: Port) => {
    const key = `${port.side}:${nodeId}`;
    const group = portGroups.get(key);
    if (group) group.push(port);
    else portGroups.set(key, [port]);
  };
  for (const p of planned) {
    addPort(p.edge.from, p.fromPort);
    addPort(p.edge.to, p.toPort);
  }
  for (const group of portGroups.values()) spreadPorts(group);
  straighten(planned, portGroups);

  // Shorter rails take the inner lane; overlapping ones move outward
  const laneCount: Record<RailSide, number> = { left: 0, right: 0 };
  for (const side of ["left", "right"] as const) {
    const taken: Array<Array<[number, number]>> = [];
    const rails = planned
      .filter((p) => p.rail === side)
      .map((p) => {
        const a = centerY(p.from);
        const b = centerY(p.to);
        return { p, top: Math.min(a, b), bottom: Math.max(a, b) };
      })
      .sort((a, b) => a.bottom - a.top - (b.bottom - b.top));
    for (const { p, top, bottom } of rails) {
      let lane = 0;
      while (taken[lane]?.some(([t, b]) => top < b && bottom > t)) lane += 1;
      (taken[lane] ??= []).push([top, bottom]);
      p.lane = lane;
    }
    laneCount[side] = taken.length;
  }

  const laneX = (side: RailSide, lane: number) => {
    const spare = Math.max(0, gutterWidth - 3 - FIRST_LANE);
    const step = Math.min(LANE_STEP, spare / Math.max(1, laneCount[side] - 1));
    const offset = FIRST_LANE + lane * step;
    return side === "left" ? minLeft - offset : maxRight + offset;
  };

  return planned.map((p) => {
    const start = portPoint(p.from, p.fromPort, p.rail || p.fromRow !== p.toRow ? START_GAP : 0);
    const end = portPoint(p.to, p.toPort, TIP_GAP);
    const dir = p.toRow >= p.fromRow ? 1 : -1;
    let d: string;

    if (p.rail) {
      const x = laneX(p.rail, p.lane);
      const nextRowEdge = (row: number) => (dir > 0 ? rowTop : rowBottom).get(row);
      const prevRowEdge = (row: number) => (dir > 0 ? rowBottom : rowTop).get(row);
      const bend = Math.min(12, Math.abs(end.y - start.y) / 3);

      // Leave the card sideways into the gutter, or through the gap below/above it
      const railStart =
        p.fromPort.side === p.rail
          ? start.y + dir * bend
          : nextRowEdge(p.fromRow + dir) ?? start.y + dir * 28;
      const railEnd =
        p.toPort.side === p.rail
          ? end.y - dir * bend
          : prevRowEdge(p.toRow - dir) ?? end.y - dir * 28;

      const outPull = (railStart - start.y) * 0.6;
      const inPull = (end.y - railEnd) * 0.6;
      const out =
        p.fromPort.side === p.rail
          ? `C ${x} ${start.y}, ${x} ${start.y}, ${x} ${railStart}`
          : `C ${start.x} ${start.y + outPull}, ${x} ${railStart - outPull}, ${x} ${railStart}`;
      const back =
        p.toPort.side === p.rail
          ? `C ${x} ${end.y}, ${x} ${end.y}, ${end.x} ${end.y}`
          : `C ${x} ${railEnd + inPull}, ${end.x} ${end.y - inPull}, ${end.x} ${end.y}`;
      d = `M ${start.x} ${start.y} ${out} L ${x} ${railEnd} ${back}`;
    } else if (p.fromRow === p.toRow) {
      d = `M ${start.x} ${start.y} L ${end.x} ${end.y}`;
    } else {
      const pull = dir * Math.abs(end.y - start.y) * 0.55;
      d = `M ${start.x} ${start.y} C ${start.x} ${start.y + pull}, ${end.x} ${end.y - pull}, ${end.x} ${end.y}`;
    }

    return {
      id: p.edge.id,
      d,
      start,
      end,
      heading: HEADING_INTO[p.toPort.side],
      active: p.edge.active,
      evidence: p.edge.evidence,
    };
  });
}
