// Deterministic placement for newly created floating canvas drafts.
//
// Agents spawn drafts blind to where things already are, so without help they
// pile up at the origin. This computes a clear spot at creation time from data
// the creator already has: the laid-out state frames (so drafts land to their
// right) and the existing drafts (so they don't overlap each other).
//
// A draft's footprint is unknown at creation (it hasn't rendered), but it is
// born at the project frame box and only ever tightens smaller (see
// FloatingCanvasElement). So the grid is spaced by that box, which
// over-estimates a tightened draft (a harmless extra gap) and is exact for
// fluid or full ones.
//
// The daemon (Rust) mirrors this logic for sync-folder drops. Keep the GUTTER
// / COLS / fallback constants in sync with `daemon/core/src/serializer.rs`
// (`next_canvas_draft_position`).

import type { State, Transition } from '../types';
import { computeGraphLayout } from '../hooks/useGraphLayout';

const GUTTER = 48; // canvas-space px between drafts and around the frame block
const COLS = 4; // columns before wrapping to a new row
// Box fallbacks when the project has no numeric frame size to inherit. They
// match the unsized-frame render fallbacks (`state.width || 320`,
// `state.height ?? 600`).
const FALLBACK_W = 320;
const FALLBACK_H = 600;

export interface PlacementRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface Box {
    width: number;
    height: number;
}

const intersects = (a: PlacementRect, b: PlacementRect): boolean =>
    a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

/**
 * The project's shared frame box, the size a new draft is born at. It mirrors
 * FloatingCanvasElement's `frameDefaultWidth`/`frameDefaultHeight`: first
 * numeric `state.width`/`state.height`, else the unsized-frame fallback.
 */
export function projectFrameBox(states: State[]): Box {
    const widths = states.map((s) => s.width).filter((w): w is number => typeof w === 'number');
    const heights = states.map((s) => s.height).filter((h): h is number => typeof h === 'number');
    return { width: widths[0] ?? FALLBACK_W, height: heights[0] ?? FALLBACK_H };
}

/**
 * Top-left of the region to place drafts in: just right of the laid-out state
 * frames. Returns `{ x: 0, y: 0 }` when there are no frames. In the LR layout
 * the right edge depends only on widths + graph structure, so this is exact
 * even though we pass no measured heights.
 */
export function draftRegionAnchor(states: State[], transitions: Transition[]): { x: number; y: number } {
    if (states.length === 0) return { x: 0, y: 0 };
    const { positions } = computeGraphLayout(states, transitions);
    let right = -Infinity;
    let top = Infinity;
    for (const p of positions.values()) {
        right = Math.max(right, p.x + p.width);
        top = Math.min(top, p.y);
    }
    if (!isFinite(right)) return { x: 0, y: 0 };
    return { x: right + GUTTER, y: top };
}

/**
 * First grid slot (anchored at the region's top-left, wrapping after COLS)
 * whose `box`-sized footprint doesn't overlap any occupied rect. Grid steps by
 * the box size so frame-sized drafts tile without overlapping.
 */
export function findFreeDraftSlot(
    anchor: { x: number; y: number },
    occupied: PlacementRect[],
    box: Box,
): { x: number; y: number } {
    const stepX = box.width + GUTTER;
    const stepY = box.height + GUTTER;
    for (let row = 0; row < 1000; row++) {
        for (let col = 0; col < COLS; col++) {
            const cand: PlacementRect = {
                x: anchor.x + col * stepX,
                y: anchor.y + row * stepY,
                width: box.width,
                height: box.height,
            };
            if (!occupied.some((r) => intersects(cand, r))) {
                return { x: cand.x, y: cand.y };
            }
        }
    }
    return { x: anchor.x, y: anchor.y };
}

/** An existing draft's rect, using its stored size or the project box when unmeasured. */
export const draftRect = (el: { x: number; y: number; width?: number; height?: number }, box: Box): PlacementRect => ({
    x: el.x,
    y: el.y,
    width: el.width ?? box.width,
    height: el.height ?? box.height,
});
