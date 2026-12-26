// Canvas-side controller for dragging components from the editor palette onto
// the canvas.
//
// Because the editor and canvas run in separate cross-origin bundles, they have
// separate `canvasDragRegistry` instances and only the canvas copy holds frame
// registrations. The host forwards drag events (begin / move / end) in
// iframe-content coordinates over the command port, and this hook runs hit-testing
// and drop commits through the canvas-side registry and project context.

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
    // Canvas-local coordinates when hovering empty canvas (creates a new frame on drop).
    canvasTarget: { x: number; y: number } | null;
    // Last processed quantized cursor + inside flag (NaN sentinels so the first
    // move runs). Used in `move()` to dedup WebKit's continuous pointermove flood
    // over cross-origin iframes.
    lastMoveX: number;
    lastMoveY: number;
    lastInside: boolean;
}

/**
 * Canvas-side handler for palette drag-and-drop. Driven by the host over the
 * command port; call once inside `Canvas`.
 */
export function usePaletteDrag(): void {
    const { addFrame, isReadOnly, isVue } = useProject();

    // Keep latest callbacks in a ref for the long-lived command-port listener.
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

            // Coalesce redundant moves. WebKit fires continuous pointermove events
            // over cross-origin iframes even when stationary, which would otherwise
            // saturate the main thread with layout reads (`resolveExternalDropSlot`)
            // and indicator re-renders.
            const qx = Math.round(clientX);
            const qy = Math.round(clientY);
            if (qx === ctx.lastMoveX && qy === ctx.lastMoveY && inside === ctx.lastInside) return;
            ctx.lastMoveX = qx;
            ctx.lastMoveY = qy;
            ctx.lastInside = inside;

            // Pointer is over editor chrome; clear any active drop preview/indicator.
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
                // Empty canvas: drop creates a new frame. Uses a static ghost outline
                // because a live iframe preview freezes WebKit (see CanvasDropPreviewGhost).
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

            // Over a frame: clear empty-canvas preview and resolve the drop slot
            // (handles empty frames via replace-empty automatically).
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
            // Only update the indicator when the resolved slot changes, since the
            // indicator rect is anchored to the target element, not the cursor.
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

            // Cancelled (Escape or palette unmount).
            if (!commit) {
                frame?.setIndicator(null);
                return;
            }

            // Shared commit helper used by palette drag and image drop/paste.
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
