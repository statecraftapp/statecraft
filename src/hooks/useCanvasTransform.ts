import { useState, useCallback, useEffect, useRef, RefObject, MutableRefObject } from 'react';
import { useGesture } from '@use-gesture/react';

export interface CanvasTransform {
    x: number;
    y: number;
    scale: number;
}

export const MIN_SCALE = 0.1;
export const MAX_SCALE = 3.0;
const ZOOM_STEP = 0.1;

// WebKit (Safari) is the only engine that exposes native `GestureEvent`s. On
// WebKit a trackpad pinch dispatches both GestureEvents and ctrl+wheel events,
// and use-gesture drives `onPinch` from each, so we steer `onPinch` to trust
// only the clean gesture stream there. See `onPinch` below.
const SUPPORTS_GESTURE_EVENTS = typeof window !== 'undefined' && 'GestureEvent' in window;
// After a trackpad pinch ends, WebKit can emit a short tail of momentum
// ctrl+wheel events. Keep suppressing wheel-sourced pinch this long past the
// last gesture event so the tail doesn't drift the zoom after release.
const GESTURE_WHEEL_GRACE_MS = 250;

function clampScale(s: number): number {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, s));
}

interface UseCanvasTransformOptions {
    canvasAreaRef: RefObject<HTMLDivElement | null>;
    transformLayerRef: RefObject<HTMLDivElement | null>;
    isDraggingRef: MutableRefObject<boolean>;
    // Real extent of the laid-out content (frames + canvas elements), from the
    // graph layout. zoomToFit uses this instead of the transform layer's
    // scrollWidth/Height, which is unreliable: the layer carries
    // `minWidth/minHeight: 100%` so it stretches to fill the full-bleed canvas
    // area, making scrollWidth report the empty viewport rather than the content.
    contentBoundsRef?: RefObject<{ width: number; height: number } | null>;
}

export function useCanvasTransform({ canvasAreaRef, transformLayerRef, isDraggingRef, contentBoundsRef }: UseCanvasTransformOptions) {
    const [transform, setTransformState] = useState<CanvasTransform>({ x: 0, y: 0, scale: 1 });
    const [isAnimating, setIsAnimating] = useState(false);
    const [spaceHeld, setSpaceHeld] = useState(false);

    // Authoritative transform value, updated synchronously by gesture handlers.
    // React state (`transform`) is flushed from this at most once per animation frame.
    const transformRef = useRef<CanvasTransform>(transform);
    const rafFlushIdRef = useRef<number | null>(null);

    // WebKit pinch bookkeeping (see `onPinch`): whether a native gesture is
    // currently in progress, and the timestamp of the last gesture event, used
    // to tell a trackpad-pinch's companion wheel events (ignored, since the
    // gesture stream drives zoom) apart from a standalone mouse ctrl+scroll
    // (honored).
    const pinchGestureActiveRef = useRef(false);
    const lastGestureEventTsRef = useRef(Number.NEGATIVE_INFINITY);

    const writeDomTransform = useCallback((t: CanvasTransform) => {
        const layer = transformLayerRef.current;
        if (layer) {
            layer.style.transform = `translate(${t.x}px, ${t.y}px) scale(${t.scale})`;
        }
    }, [transformLayerRef]);

    // Schedule a React state flush so consumers observing `transform` (e.g. zoom
    // % indicator) stay in sync. Collapses multiple gesture events into one
    // state update per frame.
    const scheduleFlush = useCallback(() => {
        if (rafFlushIdRef.current != null) return;
        rafFlushIdRef.current = requestAnimationFrame(() => {
            rafFlushIdRef.current = null;
            setTransformState(transformRef.current);
        });
    }, []);

    const applyTransform = useCallback((updater: (prev: CanvasTransform) => CanvasTransform) => {
        const next = updater(transformRef.current);
        transformRef.current = next;
        writeDomTransform(next);
        scheduleFlush();
    }, [writeDomTransform, scheduleFlush]);

    // Animated setter. Goes through React state so the CSS transition applies.
    const setTransformAnimated = useCallback((next: CanvasTransform) => {
        transformRef.current = next;
        setIsAnimating(true);
        setTransformState(next);
        setTimeout(() => setIsAnimating(false), 300);
    }, []);

    // Public setter used by external callers (e.g. zoom-to-100% on comment click).
    // Non-animated; updates both ref, DOM, and React state immediately.
    const setTransform = useCallback((next: CanvasTransform) => {
        transformRef.current = next;
        writeDomTransform(next);
        setTransformState(next);
    }, [writeDomTransform]);

    useEffect(() => () => {
        if (rafFlushIdRef.current != null) cancelAnimationFrame(rafFlushIdRef.current);
    }, []);

    // Prevent browser zoom on Ctrl+wheel
    useEffect(() => {
        const el = canvasAreaRef.current;
        if (!el) return;
        const handler = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) e.preventDefault();
        };
        el.addEventListener('wheel', handler, { passive: false });
        return () => el.removeEventListener('wheel', handler);
    }, [canvasAreaRef]);

    // Track spacebar for space+drag panning
    useEffect(() => {
        const down = (e: KeyboardEvent) => {
            if (e.code === 'Space' && !e.repeat && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)) {
                e.preventDefault();
                setSpaceHeld(true);
            }
        };
        const up = (e: KeyboardEvent) => {
            if (e.code === 'Space') {
                setSpaceHeld(false);
            }
        };
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        return () => {
            window.removeEventListener('keydown', down);
            window.removeEventListener('keyup', up);
        };
    }, []);

    const zoomAtPoint = useCallback((cx: number, cy: number, delta: number) => {
        applyTransform(prev => {
            const newScale = clampScale(prev.scale + delta);
            const ratio = newScale / prev.scale;
            return {
                x: cx - (cx - prev.x) * ratio,
                y: cy - (cy - prev.y) * ratio,
                scale: newScale,
            };
        });
    }, [applyTransform]);

    const zoomByDelta = useCallback((delta: number) => {
        const canvas = canvasAreaRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        zoomAtPoint(rect.width / 2, rect.height / 2, delta);
    }, [canvasAreaRef, zoomAtPoint]);

    const zoomIn = useCallback(() => zoomByDelta(ZOOM_STEP), [zoomByDelta]);
    const zoomOut = useCallback(() => zoomByDelta(-ZOOM_STEP), [zoomByDelta]);

    const resetView = useCallback(() => {
        setTransformAnimated({ x: 0, y: 0, scale: 1 });
    }, [setTransformAnimated]);

    const zoomToFit = useCallback(() => {
        const canvas = canvasAreaRef.current;
        const layer = transformLayerRef.current;
        if (!canvas || !layer) return;

        const canvasRect = canvas.getBoundingClientRect();
        // Prefer the layout's true content bounds; fall back to scrollWidth/Height
        // only if bounds aren't available (the layer stretches to the viewport via
        // minWidth/minHeight:100%, so scrollWidth overreports the empty area).
        const bounds = contentBoundsRef?.current;
        const contentWidth = bounds && bounds.width > 0 ? bounds.width : layer.scrollWidth;
        const contentHeight = bounds && bounds.height > 0 ? bounds.height : layer.scrollHeight;

        if (contentWidth === 0 || contentHeight === 0) return;

        const padding = 64;
        const scaleX = (canvasRect.width - padding * 2) / contentWidth;
        const scaleY = (canvasRect.height - padding * 2) / contentHeight;
        const newScale = clampScale(Math.min(scaleX, scaleY, 1));

        const newX = (canvasRect.width - contentWidth * newScale) / 2;
        const newY = (canvasRect.height - contentHeight * newScale) / 2;

        setTransformAnimated({ x: newX, y: newY, scale: newScale });
    }, [canvasAreaRef, transformLayerRef, contentBoundsRef, setTransformAnimated]);

    const panToFrame = useCallback((frameId: string) => {
        const el = document.getElementById(`frame-${frameId}`);
        const canvas = canvasAreaRef.current;
        if (!el || !canvas) return;

        const canvasRect = canvas.getBoundingClientRect();
        const frameRect = el.getBoundingClientRect();

        const frameCenterX = frameRect.left - canvasRect.left + frameRect.width / 2;
        const frameCenterY = frameRect.top - canvasRect.top + frameRect.height / 2;

        const current = transformRef.current;
        const targetX = current.x + (canvasRect.width / 2 - frameCenterX);
        const targetY = current.y + (canvasRect.height / 2 - frameCenterY);

        setTransformAnimated({ ...current, x: targetX, y: targetY });
    }, [canvasAreaRef, setTransformAnimated]);

    // Animate scale and pan together so the given rect lands centered at the
    // target scale in one smooth motion. The rect is in host-viewport coords
    // (what getBoundingClientRect returns): we back out the current transform
    // to get layer-local coords, then recompute the translation for the target
    // scale. Works for any measurable thing on the canvas: a frame, or an
    // element inside a frame's iframe (see centerOnElement in Canvas.tsx).
    const centerOnRect = useCallback((
        rect: { left: number; top: number; width: number; height: number },
        targetScale?: number,
    ) => {
        const canvas = canvasAreaRef.current;
        if (!canvas) return;

        const canvasRect = canvas.getBoundingClientRect();
        const current = transformRef.current;
        const scale = clampScale(targetScale ?? current.scale);

        const centerViewportX = rect.left - canvasRect.left + rect.width / 2;
        const centerViewportY = rect.top - canvasRect.top + rect.height / 2;

        const localCenterX = (centerViewportX - current.x) / current.scale;
        const localCenterY = (centerViewportY - current.y) / current.scale;

        const targetX = canvasRect.width / 2 - localCenterX * scale;
        const targetY = canvasRect.height / 2 - localCenterY * scale;

        setTransformAnimated({ x: targetX, y: targetY, scale });
    }, [canvasAreaRef, setTransformAnimated]);

    const centerOnFrame = useCallback((frameId: string, targetScale?: number) => {
        const el = document.getElementById(`frame-${frameId}`);
        if (!el) return;
        centerOnRect(el.getBoundingClientRect(), targetScale);
    }, [centerOnRect]);

    // Keyboard shortcuts for zoom
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (!(e.metaKey || e.ctrlKey)) return;
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;

            const canvas = canvasAreaRef.current;
            if (!canvas) return;
            const rect = canvas.getBoundingClientRect();
            const cx = rect.width / 2;
            const cy = rect.height / 2;

            if (e.key === '=' || e.key === '+') {
                e.preventDefault();
                zoomAtPoint(cx, cy, ZOOM_STEP);
            } else if (e.key === '-') {
                e.preventDefault();
                zoomAtPoint(cx, cy, -ZOOM_STEP);
            } else if (e.key === '0') {
                e.preventDefault();
                resetView();
            } else if (e.key === '1') {
                e.preventDefault();
                zoomToFit();
            }
        };
        window.addEventListener('keydown', handler);
        return () => window.removeEventListener('keydown', handler);
    }, [canvasAreaRef, zoomAtPoint, resetView, zoomToFit]);

    const bind = useGesture(
        {
            onWheel: ({ event, delta: [dx, dy] }) => {
                if (isDraggingRef.current) return;

                // Zoom (ctrl/meta + wheel) is owned entirely by `onPinch`.
                // use-gesture's pinch recognizer consumes ctrl+wheel itself (see
                // the `pinch.pinchOnWheel` config below), so a second zoom writer
                // here would double-apply. `onWheel` only pans; it never touches
                // scale.
                if (event.ctrlKey || event.metaKey) return;

                // Own the wheel for panning. Without this, WebKit also runs its
                // native scroll on these deltas and, with nothing to scroll,
                // elastically rubber-bands the whole document (the "wiggle"); a
                // horizontal two-finger pan can even trigger Safari's back/
                // forward swipe. The wheel listener is bound passive:false (see
                // `wheel.eventOptions` below), so preventDefault is effective.
                event.preventDefault();

                applyTransform(prev => ({
                    ...prev,
                    x: prev.x - dx,
                    y: prev.y - dy,
                }));
            },
            onDrag: ({ delta: [dx, dy], buttons, event }) => {
                if (isDraggingRef.current) return;

                const isMiddleButton = buttons === 4;
                if (!isMiddleButton && !spaceHeld) return;

                event.preventDefault();
                applyTransform(prev => ({
                    ...prev,
                    x: prev.x + dx,
                    y: prev.y + dy,
                }));
            },
            onPinch: ({ offset: [scale], origin: [ox, oy], event, first, last }) => {
                if (isDraggingRef.current) return;

                // On WebKit a trackpad pinch fires both native GestureEvents and
                // ctrl+wheel, and use-gesture drives `onPinch` from each into one
                // shared offset. The gesture stream sets scale absolutely while the
                // wheel stream adds to it, and every gesture event discards the
                // wheel's delta, so honoring the wheel-sourced updates makes the
                // zoom inflate mid-pinch and snap back to the gesture value on
                // release. Trust only the gesture stream during a pinch. A
                // standalone mouse ctrl+scroll (no active gesture) is still
                // wheel-sourced and must be honored, so gate on an active or
                // just-ended gesture rather than on the event type alone.
                if (SUPPORTS_GESTURE_EVENTS && event) {
                    if (event.type === 'wheel') {
                        const inPinch = pinchGestureActiveRef.current
                            || (event.timeStamp - lastGestureEventTsRef.current) < GESTURE_WHEEL_GRACE_MS;
                        if (inPinch) return; // ignore the companion wheel of a trackpad pinch
                    } else {
                        if (first) pinchGestureActiveRef.current = true;
                        if (last) pinchGestureActiveRef.current = false;
                        lastGestureEventTsRef.current = event.timeStamp;
                    }
                }

                const canvas = canvasAreaRef.current;
                if (!canvas) return;
                const rect = canvas.getBoundingClientRect();
                const cx = ox - rect.left;
                const cy = oy - rect.top;

                applyTransform(prev => {
                    const newScale = clampScale(scale);
                    const ratio = newScale / prev.scale;
                    return {
                        x: cx - (cx - prev.x) * ratio,
                        y: cy - (cy - prev.y) * ratio,
                        scale: newScale,
                    };
                });
            },
        },
        {
            // Attach listeners directly to the canvas DOM element. React's
            // synthetic-event wheel handlers are passive, so `preventDefault()`
            // is a no-op and the browser still runs its own page-zoom on
            // ctrl+wheel (trackpad pinch). With `target` set, use-gesture
            // binds native listeners with `passive: false`, the only way to
            // actually intercept trackpad zoom. Also silences the dev-mode
            // "try using the `target` option" warning.
            target: canvasAreaRef,
            wheel: { eventOptions: { passive: false } },
            // buttons [1, 4] = primary + middle. Default is 1 (primary only), which
            // would drop middle-click drags before the onDrag handler ever saw them.
            drag: { filterTaps: true, pointer: { buttons: [1, 4] } },
            // `from` seeds the pinch offset at each gesture start from the live
            // scale. Without it, use-gesture keeps its own offset (default 1)
            // that never learns about programmatic zooms (zoomToFit on open,
            // restore), so the first pinch after a fit would snap from e.g.
            // 0.15 straight to 1.0. Reading transformRef keeps pinch continuous
            // from wherever the canvas currently sits.
            // `pinchOnWheel` stays at its default (true): use-gesture's wheel
            // listener calls `preventDefault()` on the ctrl+wheel events a
            // trackpad pinch emits, which suppresses Safari's native page-zoom.
            // Turning it off zooms the whole browser instead of the canvas. The
            // WebKit snap-back is handled inside `onPinch` instead.
            pinch: {
                scaleBounds: { min: MIN_SCALE, max: MAX_SCALE },
                from: () => [transformRef.current.scale, 0],
            },
        }
    );

    const transformStyle = `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`;
    const cursorStyle = spaceHeld ? 'grab' : 'default';

    return {
        transform,
        transformStyle,
        isAnimating,
        cursorStyle,
        spaceHeld,
        bind,
        panToFrame,
        centerOnFrame,
        centerOnRect,
        resetView,
        zoomToFit,
        zoomAtPoint,
        zoomIn,
        zoomOut,
        setTransform,
    };
}
