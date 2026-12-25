// Canvas-bundle overlay drawing transition arrows between state frames.
import React, { RefObject, useMemo } from "react";
import { useFramePositions, FrameRect } from "../hooks/useFramePositions";
import { Transition, State } from "../types";
import { useProjectSelector } from "./contexts/CanvasProjectContext";
import { TransitionLayer } from "../ui/Canvas/Canvas";

interface TransitionOverlayProps {
  transitions: Transition[];
  states: State[];
  transformLayerRef: RefObject<HTMLDivElement | null>;
  activeStateId: string | null | undefined;
  // Changes when frames move without resizing (live drag / re-pin) so the
  // arrow geometry re-measures and tracks the frames in real time.
  measureToken?: unknown;
}

const LANE_BASE = 30;
const LANE_STEP = 22;
const LABEL_OFFSET = 24;
const ANCHOR_SPREAD = 30; // horizontal spread between anchors sharing a frame edge
const JOG_GAP = 24; // distance to jog sideways out of a column when a column-mate blocks the direct ascent/descent
const TARGET_RAIL_EXTRA = 16; // push target rails further from the frame than source rails so they don't collide in a shared column-mate corridor
const JOG_PER_LANE = 12; // additional X offset per lane index on column-jog passing verticals
const JOG_NEAR_EDGE = 36; // how close to source/target edge the jog Y sits when there's room — sets the straight approach length before the arrowhead enters the frame

interface ArrowData {
  transition: Transition;
  path: string;
  labelX: number;
  labelY: number;
  labelText: string;
  labelAnchor: "start" | "end" | "middle";
}

/**
 * Self-loop path: routes below the source frame from one anchor on the bottom
 * edge to another, with rounded corners.
 */
function selfLoopPath(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  laneY: number,
): string {
  return roundedPath(
    [
      { x: sx, y: sy },
      { x: sx, y: laneY },
      { x: ex, y: laneY },
      { x: ex, y: ey },
    ],
    BEND_RADIUS,
  );
}

interface Pt {
  x: number;
  y: number;
}

// Corner radius for transition bends, in world units. The overlay lives in the
// zoom/pan transform layer, so this scales with everything else and matches the
// app's rounded corners (≈ --r-card: 11px).
const BEND_RADIUS = 11;

/**
 * Turn a polyline of corner points into an SVG path with rounded bends. Each
 * interior corner is replaced by a quadratic curve: stop `r` short of the
 * corner along the incoming segment, arc through the corner, resume `r` along
 * the outgoing segment. `r` is clamped per-corner to half the shorter adjacent
 * segment so tight jogs never overshoot. Endpoints are untouched, so arrowheads
 * (marker-end) and entry tangents stay exactly where they were.
 */
function roundedPath(pts: Pt[], radius: number): string {
  if (pts.length < 2) return "";
  if (pts.length === 2) {
    return `M ${pts[0].x} ${pts[0].y} L ${pts[1].x} ${pts[1].y}`;
  }
  const along = (from: Pt, to: Pt, r: number): Pt => {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len = Math.hypot(dx, dy) || 1;
    return { x: from.x + (dx / len) * r, y: from.y + (dy / len) * r };
  };
  const parts: string[] = [`M ${pts[0].x} ${pts[0].y}`];
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    const r = Math.min(
      radius,
      Math.hypot(curr.x - prev.x, curr.y - prev.y) / 2,
      Math.hypot(next.x - curr.x, next.y - curr.y) / 2,
    );
    const entry = along(curr, prev, r);
    const exit = along(curr, next, r);
    parts.push(`L ${entry.x} ${entry.y}`);
    parts.push(`Q ${curr.x} ${curr.y} ${exit.x} ${exit.y}`);
  }
  const last = pts[pts.length - 1];
  parts.push(`L ${last.x} ${last.y}`);
  return parts.join(" ");
}

/**
 * Build an SVG path from a polyline of corner points with rounded joins.
 * Consecutive collinear (and duplicate) points are skipped so a straight-
 * through join doesn't emit a redundant vertex (or a stray curve).
 */
function orthogonalPolyline(pts: Pt[]): string {
  // Drop collinear duplicates so a "no-jog" segment that happens to share an
  // X or Y with the previous point doesn't render two stacked corners.
  const points: Pt[] = [];
  for (const p of pts) {
    if (points.length === 0) {
      points.push(p);
      continue;
    }
    const last = points[points.length - 1];
    if (last.x === p.x && last.y === p.y) continue;
    if (points.length >= 2) {
      const prev = points[points.length - 2];
      const collinear =
        (prev.x === last.x && last.x === p.x) ||
        (prev.y === last.y && last.y === p.y);
      if (collinear) {
        points[points.length - 1] = p;
        continue;
      }
    }
    points.push(p);
  }
  if (points.length < 2) return "";
  return roundedPath(points, BEND_RADIUS);
}

/**
 * X of the column-gap edge on one side of `rect`, accounting for every frame
 * whose X-span overlaps `rect`'s X-span. The jog rail must sit outside the
 * widest frame in the column, not just outside the endpoint frame.
 */
function columnEdgeX(
  rect: FrameRect,
  positions: Map<string, FrameRect>,
  side: 1 | -1,
): number {
  let edge = side === 1 ? rect.left + rect.width : rect.left;
  for (const [, r] of positions) {
    const overlapsCol =
      r.left < rect.left + rect.width && r.left + r.width > rect.left;
    if (!overlapsCol) continue;
    if (side === 1) {
      const right = r.left + r.width;
      if (right > edge) edge = right;
    } else {
      if (r.left < edge) edge = r.left;
    }
  }
  return edge;
}

/**
 * Closest column-mate that actually obstructs the vertical run from `rect`'s
 * edge to `laneY`: it X-overlaps `rect`, sits on the relevant side (above for
 * `direction = -1`, below for `+1`), and its near edge falls inside the
 * [edge, laneY] band the arrow's vertical segment traverses. A frame on the
 * far side of the lane (for example a whole separate row above the inter-row
 * gap the lane sits in) is not an obstacle and is ignored. Returns that
 * mate's relevant edge Y (its bottom for above, its top for below), or null
 * if none.
 */
function columnMateEdgeY(
  rect: FrameRect,
  positions: Map<string, FrameRect>,
  excludeId: string,
  direction: -1 | 1,
  laneY: number,
): number | null {
  let best: number | null = null;
  for (const [id, r] of positions) {
    if (id === excludeId) continue;
    const overlapsCol =
      r.left < rect.left + rect.width && r.left + r.width > rect.left;
    if (!overlapsCol) continue;
    if (direction === -1) {
      // above, and dipping below the lane (inside the ascent band)
      const rBottom = r.top + r.height;
      if (rBottom <= rect.top && rBottom > laneY) {
        if (best === null || rBottom > best) best = rBottom;
      }
    } else {
      // below, and rising above the lane (inside the descent band)
      if (r.top >= rect.top + rect.height && r.top < laneY) {
        if (best === null || r.top < best) best = r.top;
      }
    }
  }
  return best;
}

/**
 * Lane Y for a top-or-bottom lane spanning `[xMin, xMax]`: just past the nearer
 * frame edge (`start`), pushed further only by frames the lane would actually
 * cross. A frame whose body lies entirely on the far side of `start` (already
 * clear of the lane) is skipped, so a lane never routes up-and-over a separate
 * row that merely X-overlaps the corridor.
 */
function computeLaneY(
  positions: Map<string, FrameRect>,
  xMin: number,
  xMax: number,
  sy: number,
  ty: number,
  direction: -1 | 1,
  laneIdx: number,
): number {
  const start = direction === -1 ? Math.min(sy, ty) : Math.max(sy, ty);
  let extreme = start;
  for (const [, rect] of positions) {
    const rectRight = rect.left + rect.width;
    if (rectRight < xMin || rect.left > xMax) continue;
    if (direction === -1) {
      if (rect.top + rect.height <= start) continue; // entirely above the ascent start
      extreme = Math.min(extreme, rect.top);
    } else {
      if (rect.top >= start) continue; // entirely below the descent start
      extreme = Math.max(extreme, rect.top + rect.height);
    }
  }
  return extreme + direction * (LANE_BASE + laneIdx * LANE_STEP);
}

function computeArrows(
  transitions: Transition[],
  positions: Map<string, FrameRect>,
): ArrowData[] {
  if (positions.size === 0) return [];

  const selfLoops: Transition[] = [];
  const forward: Transition[] = [];
  const backward: Transition[] = [];

  for (const t of transitions) {
    const fr = positions.get(t.fromStateId);
    const tr = positions.get(t.toStateId);
    if (!fr || !tr) continue;
    if (t.fromStateId === t.toStateId) {
      selfLoops.push(t);
      continue;
    }
    const isForward = tr.left + tr.width / 2 >= fr.left + fr.width / 2;
    if (isForward) forward.push(t);
    else backward.push(t);
  }

  // Group by which edge the arrow uses on each frame, so we can spread anchors
  // and assign lane indices for parallel arrows.
  //   - source-top  (forward arrows leaving source)   -> sortedKey = target X
  //   - target-top  (forward arrows entering target)  -> sortedKey = source X
  //   - source-bot  (backward arrows leaving source)  -> sortedKey = target X
  //   - target-bot  (backward arrows entering target) -> sortedKey = source X
  function buildLaneMap(
    list: Transition[],
    sideKey: (t: Transition) => string,
    sortKey: (t: Transition) => number,
  ): { laneOf: Map<string, number>; countOf: Map<string, number> } {
    const groups = new Map<string, Transition[]>();
    for (const t of list) {
      const k = sideKey(t);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k)!.push(t);
    }
    const laneOf = new Map<string, number>();
    const countOf = new Map<string, number>();
    for (const [k, group] of groups) {
      const sorted = [...group].sort((a, b) => sortKey(a) - sortKey(b));
      sorted.forEach((t, i) => laneOf.set(t.id, i));
      countOf.set(k, group.length);
    }
    return { laneOf, countOf };
  }

  // Forward source-top
  const fwdSource = buildLaneMap(
    forward,
    (t) => t.fromStateId,
    (t) => positions.get(t.toStateId)!.left,
  );
  // Forward target-top
  const fwdTarget = buildLaneMap(
    forward,
    (t) => t.toStateId,
    (t) => positions.get(t.fromStateId)!.left,
  );
  // Backward source-bottom
  const backSource = buildLaneMap(
    backward,
    (t) => t.fromStateId,
    (t) => positions.get(t.toStateId)!.left,
  );
  // Backward target-bottom
  const backTarget = buildLaneMap(
    backward,
    (t) => t.toStateId,
    (t) => positions.get(t.fromStateId)!.left,
  );

  const arrows: ArrowData[] = [];

  // Self-loops: keep the existing below-frame routing.
  selfLoops.forEach((t, i) => {
    const fromRect = positions.get(t.fromStateId)!;
    const laneY = fromRect.top + fromRect.height + LANE_BASE + i * LANE_STEP;
    const sx = fromRect.left + fromRect.width * (1 / 3);
    const ex = fromRect.left + fromRect.width * (2 / 3);
    const sy = fromRect.top + fromRect.height;
    arrows.push({
      transition: t,
      path: selfLoopPath(sx, sy, ex, sy, laneY),
      labelX: sx + LABEL_OFFSET,
      labelY: laneY,
      labelText: t.label,
      labelAnchor: "start",
    });
  });

  function spread(idx: number, count: number): number {
    return (idx - (count - 1) / 2) * ANCHOR_SPREAD;
  }

  /**
   * Build a top-or-bottom-lane Z path with optional sideways jogs through
   * the column gap on either end when a column-mate would block the direct
   * vertical from the frame edge to the lane.
   *
   * `direction = -1` for forward (top lane, jogs go above the frame).
   * `direction = +1` for backward (bottom lane, jogs go below the frame).
   */
  function buildLanedPath(opts: {
    fromRect: FrameRect;
    toRect: FrameRect;
    sx: number;
    tx: number;
    sy: number;
    ty: number;
    sLane: number;
    tLane: number;
    sourceId: string;
    targetId: string;
    isForward: boolean;
    direction: -1 | 1;
    laneIdxOverride?: number;
  }): { path: string; laneY: number; labelX: number } {
    const {
      fromRect,
      toRect,
      sx,
      tx,
      sy,
      ty,
      sLane,
      tLane,
      sourceId,
      targetId,
      isForward,
      direction,
      laneIdxOverride,
    } = opts;

    const laneIdx = laneIdxOverride ?? Math.max(sLane, tLane);

    // Provisional lane Y from the jog-free corridor. The jog decision needs to
    // know roughly where the lane sits so it only detours around frames that
    // actually fall between the frame edge and the lane — not a separate row
    // that merely X-overlaps the corridor.
    const provLaneY = computeLaneY(
      positions,
      Math.min(sx, tx),
      Math.max(sx, tx),
      sy,
      ty,
      direction,
      laneIdx,
    );

    // Detect in-band column-mates on the relevant side (above for forward,
    // below for backward) using the provisional lane.
    const sourceMateEdge = columnMateEdgeY(
      fromRect,
      positions,
      sourceId,
      direction,
      provLaneY,
    );
    const targetMateEdge = columnMateEdgeY(
      toRect,
      positions,
      targetId,
      direction,
      provLaneY,
    );

    // Source-side rail: only when an in-band column-mate must be detoured
    // around. Without a mate, ANCHOR_SPREAD + per-lane laneY already fan the
    // verticals naturally, so a rail there would just add a redundant jog.
    let sourceJogY: number | null = null;
    let sourceJogX: number | null = null;
    if (sourceMateEdge !== null) {
      const gap = direction === -1 ? sy - sourceMateEdge : sourceMateEdge - sy;
      const bias = Math.min(JOG_NEAR_EDGE, gap / 2);
      sourceJogY = sy + direction * bias;
      // Rail X sits in the column gap on the downstream side (right for
      // forward, left for backward) and fans out by lane index.
      const sideSign = isForward ? 1 : -1;
      const baseX = columnEdgeX(fromRect, positions, sideSign) + sideSign * JOG_GAP;
      sourceJogX = baseX + sideSign * sLane * JOG_PER_LANE;
    }

    // Target-side rail: same gating on the entry side.
    let targetJogY: number | null = null;
    let targetJogX: number | null = null;
    if (targetMateEdge !== null) {
      const gap = direction === -1 ? ty - targetMateEdge : targetMateEdge - ty;
      const bias = Math.min(JOG_NEAR_EDGE, gap / 2);
      targetJogY = ty + direction * bias;
      // Approach from upstream side (left of target for forward, right for backward).
      // Target rails sit further out than source rails (TARGET_RAIL_EXTRA) so
      // that when an arrow enters one column-mate and another arrow exits the
      // other column-mate, their rails don't share the same X in the corridor.
      const sideSign = isForward ? -1 : 1;
      const baseX =
        columnEdgeX(toRect, positions, sideSign) +
        sideSign * (JOG_GAP + TARGET_RAIL_EXTRA);
      targetJogX = baseX + sideSign * tLane * JOG_PER_LANE;
    }

    // Final lane Y. A rail widens the corridor into the column gap, so if either
    // end jogged, re-clear against the widened span; otherwise the provisional
    // value already holds.
    const sourceLaneEntryX = sourceJogX !== null ? sourceJogX : sx;
    const targetLaneExitX = targetJogX !== null ? targetJogX : tx;
    const laneY =
      sourceJogX !== null || targetJogX !== null
        ? computeLaneY(
            positions,
            Math.min(sourceLaneEntryX, targetLaneExitX),
            Math.max(sourceLaneEntryX, targetLaneExitX),
            sy,
            ty,
            direction,
            laneIdx,
          )
        : provLaneY;

    // Clamp jog levels so they never sit beyond the lane. When JOG_NEAR_EDGE
    // exceeds the effective LANE_BASE (or when the lane is pushed close by a
    // nearby frame), an unclamped jogY would cause the rail to go past the
    // lane and then curve back — visible as a needless bump before entering
    // the lane/frame.
    if (direction === -1) {
      if (sourceJogY !== null) sourceJogY = Math.max(sourceJogY, laneY);
      if (targetJogY !== null) targetJogY = Math.max(targetJogY, laneY);
    } else {
      if (sourceJogY !== null) sourceJogY = Math.min(sourceJogY, laneY);
      if (targetJogY !== null) targetJogY = Math.min(targetJogY, laneY);
    }

    // Build the polyline.
    const points: Pt[] = [{ x: sx, y: sy }];
    if (sourceJogY !== null && sourceJogX !== null) {
      points.push({ x: sx, y: sourceJogY });
      points.push({ x: sourceJogX, y: sourceJogY });
      points.push({ x: sourceJogX, y: laneY });
    } else {
      points.push({ x: sx, y: laneY });
    }
    if (targetJogY !== null && targetJogX !== null) {
      points.push({ x: targetJogX, y: laneY });
      points.push({ x: targetJogX, y: targetJogY });
      points.push({ x: tx, y: targetJogY });
      points.push({ x: tx, y: ty });
    } else {
      points.push({ x: tx, y: laneY });
      points.push({ x: tx, y: ty });
    }

    return {
      path: orthogonalPolyline(points),
      laneY,
      labelX: (sourceLaneEntryX + targetLaneExitX) / 2,
    };
  }

  /**
   * Corridor X-range an arrow's lane occupies, matching the logic inside
   * `buildLanedPath`. Used to resolve lane-index collisions between arrows
   * whose corridors overlap horizontally.
   */
  function corridorRange(
    fromRect: FrameRect,
    toRect: FrameRect,
    sx: number,
    tx: number,
    sourceId: string,
    targetId: string,
    isForward: boolean,
    direction: -1 | 1,
    sLane: number,
    tLane: number,
  ): [number, number] {
    // Mirror buildLanedPath's in-band jog test so resolveLanes packs lanes for
    // exactly the jogs that will be drawn. Use a provisional lane Y from the
    // jog-free corridor and the tentative lane index.
    const sy = direction === -1 ? fromRect.top : fromRect.top + fromRect.height;
    const ty = direction === -1 ? toRect.top : toRect.top + toRect.height;
    const provLaneY = computeLaneY(
      positions,
      Math.min(sx, tx),
      Math.max(sx, tx),
      sy,
      ty,
      direction,
      Math.max(sLane, tLane),
    );
    let sEntryX = sx;
    if (columnMateEdgeY(fromRect, positions, sourceId, direction, provLaneY) !== null) {
      const sign = isForward ? 1 : -1;
      sEntryX =
        columnEdgeX(fromRect, positions, sign) +
        sign * JOG_GAP +
        sign * sLane * JOG_PER_LANE;
    }
    let tExitX = tx;
    if (columnMateEdgeY(toRect, positions, targetId, direction, provLaneY) !== null) {
      const sign = isForward ? -1 : 1;
      tExitX =
        columnEdgeX(toRect, positions, sign) +
        sign * (JOG_GAP + TARGET_RAIL_EXTRA) +
        sign * tLane * JOG_PER_LANE;
    }
    return [Math.min(sEntryX, tExitX), Math.max(sEntryX, tExitX)];
  }

  interface PreparedArrow {
    t: Transition;
    fromRect: FrameRect;
    toRect: FrameRect;
    sx: number;
    tx: number;
    sy: number;
    ty: number;
    sLane: number;
    tLane: number;
    xMin: number;
    xMax: number;
    tentative: number;
    isForward: boolean;
    direction: -1 | 1;
  }

  /**
   * Greedy lane assignment: within a direction, any two arrows whose corridors
   * overlap must end up on different lane indices so they don't collapse onto
   * the same lane Y. Starts from each arrow's tentative (max(sLane,tLane)) and
   * bumps later arrivals to the next free index.
   */
  function resolveLanes(items: PreparedArrow[]): Map<string, number> {
    const sorted = [...items].sort(
      (a, b) => a.tentative - b.tentative || a.xMin - b.xMin || a.xMax - b.xMax,
    );
    const placed: { item: PreparedArrow; lane: number }[] = [];
    const out = new Map<string, number>();
    for (const item of sorted) {
      let lane = item.tentative;
      for (;;) {
        const clash = placed.some(
          (p) =>
            p.lane === lane &&
            !(p.item.xMax < item.xMin || item.xMax < p.item.xMin),
        );
        if (!clash) break;
        lane++;
      }
      placed.push({ item, lane });
      out.set(item.t.id, lane);
    }
    return out;
  }

  const forwardPrep: PreparedArrow[] = forward.map((t) => {
    const fromRect = positions.get(t.fromStateId)!;
    const toRect = positions.get(t.toStateId)!;
    const sLane = fwdSource.laneOf.get(t.id) ?? 0;
    const tLane = fwdTarget.laneOf.get(t.id) ?? 0;
    const sCount = fwdSource.countOf.get(t.fromStateId) ?? 1;
    const tCount = fwdTarget.countOf.get(t.toStateId) ?? 1;
    const sx = fromRect.left + fromRect.width * (2 / 3) + spread(sLane, sCount);
    const tx = toRect.left + toRect.width * (1 / 3) + spread(tLane, tCount);
    const [xMin, xMax] = corridorRange(
      fromRect, toRect, sx, tx, t.fromStateId, t.toStateId, true, -1, sLane, tLane,
    );
    return {
      t, fromRect, toRect, sx, tx,
      sy: fromRect.top, ty: toRect.top,
      sLane, tLane, xMin, xMax,
      tentative: Math.max(sLane, tLane),
      isForward: true, direction: -1,
    };
  });
  const fwdLaneIdx = resolveLanes(forwardPrep);

  for (const p of forwardPrep) {
    const { t, fromRect, toRect, sx, tx, sy, ty, sLane, tLane } = p;
    const { path, laneY, labelX } = buildLanedPath({
      fromRect,
      toRect,
      sx,
      tx,
      sy,
      ty,
      sLane,
      tLane,
      sourceId: t.fromStateId,
      targetId: t.toStateId,
      isForward: true,
      direction: -1,
      laneIdxOverride: fwdLaneIdx.get(t.id),
    });
    arrows.push({
      transition: t,
      path,
      labelX,
      labelY: laneY,
      labelText: t.label,
      labelAnchor: "middle",
    });
  }

  const backwardPrep: PreparedArrow[] = backward.map((t) => {
    const fromRect = positions.get(t.fromStateId)!;
    const toRect = positions.get(t.toStateId)!;
    const sLane = backSource.laneOf.get(t.id) ?? 0;
    const tLane = backTarget.laneOf.get(t.id) ?? 0;
    const sCount = backSource.countOf.get(t.fromStateId) ?? 1;
    const tCount = backTarget.countOf.get(t.toStateId) ?? 1;
    const sx = fromRect.left + fromRect.width * (1 / 3) + spread(sLane, sCount);
    const tx = toRect.left + toRect.width * (2 / 3) + spread(tLane, tCount);
    const [xMin, xMax] = corridorRange(
      fromRect, toRect, sx, tx, t.fromStateId, t.toStateId, false, 1, sLane, tLane,
    );
    return {
      t, fromRect, toRect, sx, tx,
      sy: fromRect.top + fromRect.height,
      ty: toRect.top + toRect.height,
      sLane, tLane, xMin, xMax,
      tentative: Math.max(sLane, tLane),
      isForward: false, direction: 1,
    };
  });
  const backLaneIdx = resolveLanes(backwardPrep);

  for (const p of backwardPrep) {
    const { t, fromRect, toRect, sx, tx, sy, ty, sLane, tLane } = p;
    const { path, laneY, labelX } = buildLanedPath({
      fromRect,
      toRect,
      sx,
      tx,
      sy,
      ty,
      sLane,
      tLane,
      sourceId: t.fromStateId,
      targetId: t.toStateId,
      isForward: false,
      direction: 1,
      laneIdxOverride: backLaneIdx.get(t.id),
    });
    arrows.push({
      transition: t,
      path,
      labelX,
      labelY: laneY,
      labelText: t.label,
      labelAnchor: "middle",
    });
  }

  return arrows;
}

export const TransitionOverlay: React.FC<TransitionOverlayProps> = React.memo(({
  transitions,
  states,
  transformLayerRef,
  activeStateId,
  measureToken,
}) => {
  const stateIds = useMemo(() => states.map((s) => s.id), [states]);
  const positions = useFramePositions(stateIds, transformLayerRef, measureToken);
  const selectedTransitionId = useProjectSelector((s) => s.selectedTransitionId);
  const setSelectedTransitionId = useProjectSelector((s) => s.setSelectedTransitionId);

  const arrows = useMemo(
    () => computeArrows(transitions, positions),
    [transitions, positions],
  );

  if (arrows.length === 0) return null;

  const layer = transformLayerRef.current;
  const svgWidth = layer ? layer.scrollWidth : 0;
  const svgHeight = layer ? layer.scrollHeight : 0;

  return (
    <TransitionLayer width={svgWidth} height={svgHeight}>
      <defs>
        <marker
          id="transition-arrowhead"
          markerWidth="10"
          markerHeight="7"
          refX="9"
          refY="3.5"
          orient="auto"
        >
          <polygon points="0 0, 10 3.5, 0 7" fill="var(--accent)" />
        </marker>
        <marker
          id="transition-arrowhead-muted"
          markerWidth="10"
          markerHeight="7"
          refX="9"
          refY="3.5"
          orient="auto"
        >
          <polygon
            points="0 0, 10 3.5, 0 7"
            fill="var(--text-3)"
            opacity={0.45}
          />
        </marker>
      </defs>
      {arrows.map((arrow) => {
        const t = arrow.transition;
        const isSelected = selectedTransitionId === t.id;
        const isConnected =
          !activeStateId ||
          t.fromStateId === activeStateId ||
          t.toStateId === activeStateId;
        const strokeColor = isSelected
          ? "var(--accent)"
          : isConnected
            ? "var(--accent)"
            : "var(--text-3)";
        const strokeOpacity = isConnected ? 1 : 0.35;
        const textColor = isConnected
          ? "var(--text-2)"
          : "var(--text-3)";
        const markerUrl = isConnected
          ? "url(#transition-arrowhead)"
          : "url(#transition-arrowhead-muted)";

        const labelW = arrow.labelText.length * 6.5 + 12;
        const labelH = 18;
        const anchor = arrow.labelAnchor;
        const rectX =
          anchor === "start"
            ? arrow.labelX
            : anchor === "end"
              ? arrow.labelX - labelW
              : arrow.labelX - labelW / 2;
        const textX = rectX + labelW / 2;
        const onSelect = (e: React.MouseEvent) => {
          e.stopPropagation();
          setSelectedTransitionId(t.id);
        };
        return (
          <g key={arrow.transition.id} opacity={isConnected ? 1 : 0.7}>
            {/* Invisible wide hit-path for easy clicking on the arrow line */}
            <path
              d={arrow.path}
              fill="none"
              stroke="transparent"
              strokeWidth={12}
              pointerEvents="stroke"
              cursor="pointer"
              onClick={onSelect}
            />
            <path
              d={arrow.path}
              fill="none"
              stroke={strokeColor}
              strokeWidth={isSelected ? 2.5 : 1.5}
              opacity={strokeOpacity}
              markerEnd={markerUrl}
            />
            <rect
              x={rectX}
              y={arrow.labelY - labelH / 2}
              width={labelW}
              height={labelH}
              rx={4}
              fill={isSelected ? "var(--accent)" : "var(--ink-2)"}
              stroke={isSelected ? "var(--accent)" : "var(--border-muted)"}
              strokeWidth={isSelected ? 1.5 : 1}
              pointerEvents="auto"
              cursor="pointer"
              onClick={onSelect}
            />
            <text
              x={textX}
              y={arrow.labelY}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={11}
              fontFamily="inherit"
              fill={isSelected ? "#fff" : textColor}
              pointerEvents="auto"
              cursor="pointer"
              onClick={onSelect}
            >
              {arrow.labelText}
            </text>
          </g>
        );
      })}
    </TransitionLayer>
  );
});
