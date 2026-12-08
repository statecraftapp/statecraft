// Canvas-side controller for dragging a component out of the editor's palette
// (the "Components" tab in the right-hand properties panel) onto the canvas.
//
// The palette lives in the editor bundle; the canvas renders in an isolated
// cross-origin iframe. `canvasDragRegistry` is a module-level singleton, so the
// editor-bundle copy and the canvas-bundle copy are *different* instances —
// state frames only ever register in the canvas copy. That's why the palette
// can't hit-test frames itself. Instead the host forwards the drag over the
// command port (begin / move / end, pointer coords already translated into
// iframe-content space) and this hook runs the real drop machinery against the
// canvas-side registry, reusing exactly the path cross-frame element drag and
// floating-element promotion already use. Commits land via the canvas-side
// project context (frame `commit` → `updateStateCode`, or `addFrame` for a drop
// onto empty canvas), which sync back to the editor through the doc port like
// every other canvas edit — no extra return plumbing needed.

import { useEffect, useRef } from 'react';
import { useProject } from './contexts/CanvasProjectContext';
import { subscribeCanvasPortsCanvasSide } from '../bridge/canvasBridge';
import { onPortMessage, type CommandPortMessage } from '../bridge/protocol';
import {
    findStateFrameAtPoint,
    clientToCanvas,
    setCanvasDropPreview,
    commitSnippetAtTarget,
    type StateFrameDragAPI,
} from '../utils/canvasDragRegistry';

interface PaletteDragState {
    snippet: string;
    currentFrame: StateFrameDragAPI | null;
    lastKey: string;
    lastTarget: { kind: 'normal' | 'replace-empty'; targetId: string; position: 'before' | 'after' | 'inside' } | null;
    // When the cursor is over empty canvas (no frame under it), the drop
    // resolves to creating a new frame. Canvas-local coord.
    canvasTarget: { x: number; y: number } | null;
    // Last-processed quantized cursor + inside flag. WebKit keeps the palette's
    // pointer-capture move-pump running hot over the cross-origin canvas iframe
    // (Blink doesn't), flooding `move()` even while the cursor is stationary.
    // We dedup against these so an unchanged pointer does zero work — see the
    // guard in `move()`. NaN sentinels so the first move always processes.
    lastMoveX: number;
    lastMoveY: number;
    lastInside: boolean;
}

/**
 * Wire up the canvas-side half of palette drag-and-drop. Call once from inside
 * the `Canvas` component (it needs the canvas-side project context). No props —
 * the host drives it entirely over the command port.
 */
export function usePaletteDrag(): void {
    const { addFrame, isReadOnly, isVue } = useProject();

    // The command-port subscription is set up once; keep the live deps in a ref
    // so the long-lived handlers always read current values.
    const depsRef = useRef({ addFrame, isReadOnly, isVue });
    depsRef.current = { addFrame, isReadOnly, isVue };

    const dragRef = useRef<PaletteDragState | null>(null);

    useEffect(() => {
        const begin = (snippet: string) => {
            if (depsRef.current.isReadOnly) return;
            dragRef.current = {
                snippet,
                currentFrame: null,
                lastKey: '',
                lastTarget: null,
                canvasTarget: null,
                lastMoveX: NaN,
                lastMoveY: NaN,
                lastInside: false,
            };
        };

        const move = (clientX: number, clientY: number, inside: boolean) => {
            const ctx = dragRef.current;
            if (!ctx) return;

            // Coalesce redundant moves. Every tick here can run
            // `resolveExternalDropSlot` (a synchronous layout read) and a frame
            // re-render for the drop indicator. WebKit floods pointermove via
            // the palette's pointer capture over the cross-origin iframe (even
            // for a still cursor), so without this guard the flood saturates the
            // WebKit main thread and the whole app wedges the instant a
            // component is held over a frame. Quantize to integer px and bail
            // when neither the cursor nor the inside-flag changed.
            const qx = Math.round(clientX);
            const qy = Math.round(clientY);
            if (qx === ctx.lastMoveX && qy === ctx.lastMoveY && inside === ctx.lastInside) return;
            ctx.lastMoveX = qx;
            ctx.lastMoveY = qy;
            ctx.lastInside = inside;

            // Pointer is back over the editor chrome (properties panel, etc.) —
            // no drop target, clear any in-flight preview/indicator.
            if (!inside) {
                if (ctx.currentFrame) ctx.currentFrame.setIndicator(null);
                ctx.currentFrame = null;
                ctx.lastKey = '';
                ctx.lastTarget = null;
                ctx.canvasTarget = null;
                setCanvasDropPreview(null);
                return;
            }

            const frame = findStateFrameAtPoint(clientX, clientY);
            if (frame !== ctx.currentFrame) {
                if (ctx.currentFrame) ctx.currentFrame.setIndicator(null);
                ctx.currentFrame = frame;
                ctx.lastKey = '';
                ctx.lastTarget = null;
            }

            if (!frame) {
                // Empty canvas → drop creates a new frame. Show a static ghost
                // outline at the cursor (a live iframe preview here froze WebKit
                // — see CanvasDropPreviewGhost).
                const canvasPt = clientToCanvas(clientX, clientY);
                if (canvasPt) {
                    ctx.canvasTarget = canvasPt;
                    setCanvasDropPreview({
                        x: canvasPt.x,
                        y: canvasPt.y,
                        width: 240,
                        height: 120,
                        code: ctx.snippet,
                    });
                } else {
                    ctx.canvasTarget = null;
                    setCanvasDropPreview(null);
                }
                return;
            }

            // Over a frame — clear the canvas preview and defer to the shared
            // resolver (same path as cross-frame drag / floating promotion). It
            // returns a replace-empty slot for empty frames automatically.
            ctx.canvasTarget = null;
            setCanvasDropPreview(null);

            const slot = frame.resolveExternalDropSlot
                ? frame.resolveExternalDropSlot(clientX, clientY)
                : null;
            if (!slot) {
                frame.setIndicator(null);
                ctx.lastTarget = null;
                ctx.lastKey = '';
                return;
            }
            const key = `${slot.kind}:${slot.targetId}:${slot.position}`;
            ctx.lastTarget = { kind: slot.kind, targetId: slot.targetId, position: slot.position };
            // Only re-render the indicator when the resolved slot changes.
            // While positioning within a slot the key is stable, because the
            // indicator rect is anchored to the target element rather than the
            // cursor, so the frame re-renders at slot boundaries instead of on
            // every move tick. That is the main saving for a moving cursor over a
            // content-heavy frame.
            if (key !== ctx.lastKey) {
                ctx.lastKey = key;
                frame.setIndicator({ rect: slot.indicatorRect, position: slot.position, valid: true, axis: slot.axis });
            }
        };

        const end = (commit: boolean) => {
            const ctx = dragRef.current;
            if (!ctx) return;
            dragRef.current = null;
            setCanvasDropPreview(null);

            const { addFrame, isVue } = depsRef.current;
            const frame = ctx.currentFrame;

            // Cancelled (Escape / palette unmount): just clear the indicator.
            if (!commit) {
                frame?.setIndicator(null);
                return;
            }

            // Commit via the shared helper — the same path the image drop/paste
            // flow uses (issue #198). It owns framework dispatch, replace-empty
            // vs normal slots, and empty-canvas frame spawning.
            commitSnippetAtTarget({
                snippet: ctx.snippet,
                isVue,
                frame,
                target: ctx.lastTarget,
                canvasTarget: ctx.canvasTarget,
                addFrame,
            });
        };

        let stop: (() => void) | null = null;
        const unsub = subscribeCanvasPortsCanvasSide((ports) => {
            stop?.();
            stop = null;
            if (!ports) return;
            stop = onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
                if (msg.kind === 'begin-palette-drag') {
                    begin(msg.snippet);
                    move(msg.pointerX, msg.pointerY, false);
                } else if (msg.kind === 'palette-drag-move') {
                    move(msg.pointerX, msg.pointerY, msg.inside);
                } else if (msg.kind === 'palette-drag-end') {
                    end(msg.commit);
                }
            });
        });

        return () => {
            stop?.();
            unsub();
            // Clear any dangling preview if the canvas unmounts mid-drag.
            if (dragRef.current) {
                dragRef.current.currentFrame?.setIndicator(null);
                dragRef.current = null;
                setCanvasDropPreview(null);
            }
        };
    }, []);
}
