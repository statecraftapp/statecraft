import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FloatingWindowFrame } from '../../ui/Editor/Editor';
import { useDock, type PanelId, type WindowRect } from './DockContext';

interface FloatingWindowProps {
  panelId: PanelId;
  title: string;
  /** Optional compact controls rendered in the titlebar to the left of Close. */
  actions?: React.ReactNode;
  /** Used the first time the window opens, before a position is remembered. */
  defaultRect: WindowRect;
  minSize?: { w: number; h: number };
  children: React.ReactNode;
}

const MARGIN = 8;

type Dir = 'down' | 'up' | 'right' | 'left';
type Box = { left: number; right: number; top: number; bottom: number; prefer?: Dir };

// The fixed editor chrome a draggable window must not cover or be hidden by.
// Measured live from the DOM each gesture so the boxes track the details card
// expanding/collapsing, the toolbar's content-driven width, and viewport
// resizes. All are editor-side elements; the canvas's own bottom action bars
// (Undo/Redo, Add state/comment/sticky) live inside the cross-origin iframe and
// can't be measured here. They share the panel dock's `bottom: 0.75rem`, so the
// full-width strip below the dock fences them off too.
//
// `biasSideways` makes the side chrome (details card, properties inspector) push
// windows sideways rather than the least-move direction. It is used when that
// chrome appears under settled windows so they all slide the same way, out from
// under it (details right, inspector left), which reads more clearly than
// per-window minimal nudges. Off for drag/spawn, where least-move feels more
// natural under the pointer.
function chromeBoxes(vw: number, vh: number, biasSideways: boolean): Box[] {
  const boxes: Box[] = [];
  const padded = (sel: string): Box | null => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return { left: r.left - MARGIN, right: r.right + MARGIN, top: r.top - MARGIN, bottom: r.bottom + MARGIN };
  };

  // Top corners stay per-element so the free top-middle remains usable: the
  // top-left details card (z-order peer, but visually fixed) and the top-right
  // status toolbar (pinned above the stack, since sliding under it hides the
  // title bar, the only grab/close affordance).
  const details = padded('[data-editor-chrome="details-card"]');
  const toolbar = padded('[data-editor-chrome="status-toolbar"]');
  if (details) boxes.push(biasSideways ? { ...details, prefer: 'right' } : details);
  if (toolbar) boxes.push(toolbar);

  // The properties inspector hugs the right edge and spans nearly the full
  // height, so 'left' is the only roomy escape. Push windows out from under it
  // the same way the details card pushes right.
  const inspector = padded('.selection-inspector');
  if (inspector) boxes.push(biasSideways ? { ...inspector, prefer: 'left' } : inspector);

  // The whole bottom edge is occupied: the dock (center) plus the iframe's
  // Undo/Redo (left) and Add (right) bars, all at the same offset. Reserve one
  // full-width strip below the dock's top edge rather than three boxes, two of
  // them unreachable from this document.
  const dock = document.querySelector('[data-editor-chrome="dock"]');
  if (dock) {
    const r = dock.getBoundingClientRect();
    if (r.height > 0) boxes.push({ left: 0, right: vw, top: r.top - MARGIN, bottom: vh });
  }
  return boxes;
}

// Smallest single-axis nudge that lifts the window clear of `box`, or null if
// it doesn't overlap or no direction keeps it on-screen. In that case the
// window is left overlapping rather than flung off the viewport, which also
// covers the degenerate case of a box taller or wider than the free space (e.g.
// an expanded details card). A box's `prefer` direction wins when it's a
// feasible escape; otherwise the least-move direction is chosen.
function nudgeClear(x: number, y: number, w: number, h: number, box: Box, vw: number, vh: number): { x: number; y: number } | null {
  if (!(x < box.right && x + w > box.left && y < box.bottom && y + h > box.top)) return null;
  const fits = (nx: number, ny: number) =>
    nx >= MARGIN && nx <= vw - w - MARGIN && ny >= MARGIN && ny <= vh - h - MARGIN;
  const options = [
    { dir: 'down' as Dir, x, y: box.bottom, cost: box.bottom - y },
    { dir: 'up' as Dir, x, y: box.top - h, cost: y + h - box.top },
    { dir: 'right' as Dir, x: box.right, y, cost: box.right - x },
    { dir: 'left' as Dir, x: box.left - w, y, cost: x + w - box.left },
  ].filter((o) => fits(o.x, o.y));
  if (options.length === 0) return null;
  if (box.prefer) {
    const pref = options.find((o) => o.dir === box.prefer);
    if (pref) return { x: pref.x, y: pref.y };
  }
  const best = options.reduce((a, b) => (b.cost < a.cost ? b : a));
  return { x: best.x, y: best.y };
}

// Keep the title bar grabbable: clamp so the window stays on screen, then nudge
// it clear of every fixed chrome box. A few passes let a window that escapes one
// box but lands on another settle; boxes with no on-screen escape are skipped,
// so this always terminates.
function clampRect(rect: WindowRect, opts: { biasSideways?: boolean } = {}): WindowRect {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.max(180, Math.min(rect.w, vw - MARGIN * 2));
  const h = Math.max(120, Math.min(rect.h, vh - MARGIN * 2));
  let x = Math.max(MARGIN, Math.min(rect.x, vw - w - MARGIN));
  let y = Math.max(MARGIN, Math.min(rect.y, vh - h - MARGIN));

  const boxes = chromeBoxes(vw, vh, opts.biasSideways ?? false);
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (const box of boxes) {
      const next = nudgeClear(x, y, w, h, box, vw, vh);
      if (next) {
        x = next.x;
        y = next.y;
        moved = true;
      }
    }
    if (!moved) break;
  }
  return { x, y, w, h };
}

// A draggable, resizable floating panel. The dock owns open/close, so there is
// deliberately no close control here: only a grip + title for dragging and a
// bottom-right corner for resizing. Drag is raw pointer-event machinery (the
// codebase reserves @dnd-kit for sortable lists; free-floating drag is custom).
export const FloatingWindow: React.FC<FloatingWindowProps> = ({
  panelId,
  title,
  actions,
  defaultRect,
  minSize = { w: 240, h: 200 },
  children,
}) => {
  const { rects, setRect, bringToFront, zIndexOf, close, reflowToken } = useDock();
  const rect = rects[panelId] ?? defaultRect;
  const z = zIndexOf(panelId);

  // Mutable ref of the live rect during a drag/resize gesture so pointer-move
  // math doesn't lag a render behind committed state.
  const liveRect = useRef<WindowRect>(rect);
  liveRect.current = rect;

  // True only while a programmatic re-flow (not a user gesture) is sliding the
  // window, so the transition below applies to that move alone. Drag and resize
  // stay pinned to the pointer.
  const [animating, setAnimating] = useState(false);
  const animTimerRef = useRef<number | null>(null);
  const stopAnimating = useCallback(() => {
    if (animTimerRef.current) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    setAnimating(false);
  }, []);
  useEffect(() => () => stopAnimating(), [stopAnimating]);

  // Clamp into the current viewport on open (a persisted position from a wider
  // monitor must not strand off-screen) and on every later viewport resize.
  useEffect(() => {
    const clampNow = () => setRect(panelId, clampRect(liveRect.current));
    clampNow();
    window.addEventListener('resize', clampNow);
    return () => window.removeEventListener('resize', clampNow);
  }, [panelId, setRect]);

  // Side chrome appeared or grew (the details card expanding, the properties
  // inspector opening on a selection): slide clear of it. Unlike a drag, the
  // user didn't cause this move, so animate it and bias the push sideways to
  // make plain which window went where. Token 0 is the initial value (nothing
  // has reflowed yet), so load doesn't animate.
  useEffect(() => {
    if (reflowToken === 0) return;
    const cur = liveRect.current;
    const next = clampRect(cur, { biasSideways: true });
    if (next.x === cur.x && next.y === cur.y && next.w === cur.w && next.h === cur.h) return;
    setAnimating(true);
    setRect(panelId, next);
    if (animTimerRef.current) window.clearTimeout(animTimerRef.current);
    animTimerRef.current = window.setTimeout(() => setAnimating(false), 240);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reflowToken]);

  const startDrag = useCallback(
    (e: React.PointerEvent) => {
      // Ignore drags that originate on interactive header controls.
      if ((e.target as HTMLElement).closest('button, input, a, select')) return;
      e.preventDefault();
      stopAnimating();
      bringToFront(panelId);
      // Capture the pointer so the full-bleed cross-origin canvas iframe can't
      // swallow pointermove events when the cursor crosses over it mid-gesture
      // (otherwise dragging out over the canvas freezes the window).
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const startX = e.clientX;
      const startY = e.clientY;
      const origin = { ...liveRect.current };
      const onMove = (ev: PointerEvent) => {
        setRect(
          panelId,
          clampRect({
            ...origin,
            x: origin.x + (ev.clientX - startX),
            y: origin.y + (ev.clientY - startY),
          }),
        );
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [panelId, bringToFront, setRect, stopAnimating],
  );

  const startResize = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      stopAnimating();
      bringToFront(panelId);
      // Capture the pointer so the full-bleed cross-origin canvas iframe can't
      // swallow pointermove events. Enlarging drags the corner down-right out
      // over the canvas, and without capture the iframe eats the events so the
      // window only ever shrinks.
      e.currentTarget.setPointerCapture?.(e.pointerId);
      const startX = e.clientX;
      const startY = e.clientY;
      const origin = { ...liveRect.current };
      const onMove = (ev: PointerEvent) => {
        setRect(
          panelId,
          clampRect({
            ...origin,
            w: Math.max(minSize.w, origin.w + (ev.clientX - startX)),
            h: Math.max(minSize.h, origin.h + (ev.clientY - startY)),
          }),
        );
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [panelId, bringToFront, setRect, minSize.w, minSize.h, stopAnimating],
  );

  return (
    <FloatingWindowFrame
      title={title}
      actions={actions}
      closeLabel={`Close ${title}`}
      onClose={() => close(panelId)}
      x={rect.x}
      y={rect.y}
      width={rect.w}
      height={rect.h}
      zIndex={z}
      animating={animating}
      onPointerDown={() => bringToFront(panelId)}
      onTitlebarPointerDown={startDrag}
      onResizePointerDown={startResize}
    >
      {children}
    </FloatingWindowFrame>
  );
};
