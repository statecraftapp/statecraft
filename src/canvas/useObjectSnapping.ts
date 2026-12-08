// Figma-style alignment snapping for canvas frames.
//
// Pure geometry: given the bounding box of the frame(s) being dragged and the
// rects of every other frame, find the nearest edge/center alignment on each
// axis within a threshold and return the delta adjustment that snaps to it,
// plus the guide line segments to draw. Threshold is in world units (the caller
// divides a screen-pixel threshold by the canvas zoom scale).
//
// Not a hook, despite the filename. It is kept side-effect-free so it is
// trivially testable and callable from the drag loop on every pointermove.

export interface SnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// A guide line in world coordinates. axis:'x' is a vertical line at world x=pos
// spanning y in [start,end]; axis:'y' is a horizontal line at world y=pos
// spanning x in [start,end].
export interface SnapGuide {
  axis: 'x' | 'y';
  pos: number;
  start: number;
  end: number;
}

export interface SnapResult {
  adjustX: number;
  adjustY: number;
  guides: SnapGuide[];
}

// The three alignment anchors of a rect on one axis: near edge, center, far edge.
function anchors(near: number, size: number): [number, number, number] {
  return [near, near + size / 2, near + size];
}

export function computeSnap(
  moving: SnapRect,
  statics: SnapRect[],
  threshold: number,
): SnapResult {
  if (threshold <= 0 || statics.length === 0) {
    return { adjustX: 0, adjustY: 0, guides: [] };
  }

  const movingX = anchors(moving.x, moving.width);
  const movingY = anchors(moving.y, moving.height);

  let bestX: { adjust: number; pos: number; other: SnapRect } | null = null;
  let bestY: { adjust: number; pos: number; other: SnapRect } | null = null;

  for (const s of statics) {
    const sx = anchors(s.x, s.width);
    for (const m of movingX) {
      for (const v of sx) {
        const diff = v - m;
        if (Math.abs(diff) <= threshold && (!bestX || Math.abs(diff) < Math.abs(bestX.adjust))) {
          bestX = { adjust: diff, pos: v, other: s };
        }
      }
    }
    const sy = anchors(s.y, s.height);
    for (const m of movingY) {
      for (const v of sy) {
        const diff = v - m;
        if (Math.abs(diff) <= threshold && (!bestY || Math.abs(diff) < Math.abs(bestY.adjust))) {
          bestY = { adjust: diff, pos: v, other: s };
        }
      }
    }
  }

  const adjustX = bestX ? bestX.adjust : 0;
  const adjustY = bestY ? bestY.adjust : 0;
  const guides: SnapGuide[] = [];

  // Guides span the union extent of the snapped moving box and the matched
  // static rect, so the relationship reads clearly.
  if (bestX) {
    const top = Math.min(moving.y + adjustY, bestX.other.y);
    const bottom = Math.max(moving.y + adjustY + moving.height, bestX.other.y + bestX.other.height);
    guides.push({ axis: 'x', pos: bestX.pos, start: top, end: bottom });
  }
  if (bestY) {
    const left = Math.min(moving.x + adjustX, bestY.other.x);
    const right = Math.max(moving.x + adjustX + moving.width, bestY.other.x + bestY.other.width);
    guides.push({ axis: 'y', pos: bestY.pos, start: left, end: right });
  }

  return { adjustX, adjustY, guides };
}

// The eight Figma-style resize handles: four corners + four edge midpoints.
export type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

// Which box edges a given handle drags. A corner drags one horizontal and one
// vertical edge; an edge handle drags a single edge.
export interface ActiveEdges {
  left?: boolean;
  right?: boolean;
  top?: boolean;
  bottom?: boolean;
}

export function edgesForHandle(handle: ResizeHandle): ActiveEdges {
  return {
    left: handle === 'nw' || handle === 'w' || handle === 'sw',
    right: handle === 'ne' || handle === 'e' || handle === 'se',
    top: handle === 'nw' || handle === 'n' || handle === 'ne',
    bottom: handle === 'sw' || handle === 's' || handle === 'se',
  };
}

// Edge-aware sibling of computeSnap for resizing. Where computeSnap aligns the
// three anchors of a rigidly translating rect, this snaps only the edges the
// handle is dragging: the right/left edge against neighbours' x-anchors, the
// top/bottom edge against their y-anchors. It returns how far the moving edge
// must shift to land on the nearest anchor (adjustX/adjustY), which the caller
// folds back into the drag delta exactly like the move path does. The anchored
// (opposite) edge is never considered, so it cannot be dragged off its mark.
export function computeResizeSnap(
  box: SnapRect,
  active: ActiveEdges,
  statics: SnapRect[],
  threshold: number,
): SnapResult {
  if (threshold <= 0 || statics.length === 0) {
    return { adjustX: 0, adjustY: 0, guides: [] };
  }

  // The single moving edge per axis (left XOR right, top XOR bottom). null when
  // the handle doesn't drag that axis (e.g. a pure 'e' handle has no Y edge).
  const movingX = active.left ? box.x : active.right ? box.x + box.width : null;
  const movingY = active.top ? box.y : active.bottom ? box.y + box.height : null;

  let bestX: { adjust: number; pos: number; other: SnapRect } | null = null;
  let bestY: { adjust: number; pos: number; other: SnapRect } | null = null;

  for (const s of statics) {
    if (movingX != null) {
      for (const v of anchors(s.x, s.width)) {
        const diff = v - movingX;
        if (Math.abs(diff) <= threshold && (!bestX || Math.abs(diff) < Math.abs(bestX.adjust))) {
          bestX = { adjust: diff, pos: v, other: s };
        }
      }
    }
    if (movingY != null) {
      for (const v of anchors(s.y, s.height)) {
        const diff = v - movingY;
        if (Math.abs(diff) <= threshold && (!bestY || Math.abs(diff) < Math.abs(bestY.adjust))) {
          bestY = { adjust: diff, pos: v, other: s };
        }
      }
    }
  }

  const adjustX = bestX ? bestX.adjust : 0;
  const adjustY = bestY ? bestY.adjust : 0;
  const guides: SnapGuide[] = [];

  if (bestX) {
    const top = Math.min(box.y, bestX.other.y);
    const bottom = Math.max(box.y + box.height, bestX.other.y + bestX.other.height);
    guides.push({ axis: 'x', pos: bestX.pos, start: top, end: bottom });
  }
  if (bestY) {
    const left = Math.min(box.x, bestY.other.x);
    const right = Math.max(box.x + box.width, bestY.other.x + bestY.other.width);
    guides.push({ axis: 'y', pos: bestY.pos, start: left, end: right });
  }

  return { adjustX, adjustY, guides };
}
