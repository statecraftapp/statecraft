import { insertSnippetAtPosition, prepareFreshFrameCode, wrapMultiRootJsx } from './astUtils';
import {
    insertSnippetAtPosition as vueInsertSnippetAtPosition,
    prepareFreshFrameCode as vuePrepareFreshFrameCode,
} from './vueAstUtils';

export interface DropIndicatorInfo {
    rect: { left: number; top: number; width: number; height: number };
    position: 'before' | 'after' | 'inside';
    valid: boolean;
    // Layout axis of the target's parent. Determines whether before/after
    // siblings are stacked vertically or sit side-by-side (flex row / inline).
    axis?: 'vertical' | 'horizontal';
}

export interface StateFrameDragAPI {
    stateId: string;
    /**
     * The element we query and measure against. In legacy mode this is the
     * host wrapper div; in iframe mode it's the iframe's `<body>` (or any
     * element inside the iframe document) so `getBoundingClientRect` on
     * children matches the container's coord space.
     */
    container: HTMLElement;
    /**
     * Host-document element representing the frame (e.g. the wrapper div or
     * the `<iframe>`). Used for point-in-frame hit-testing from the host
     * document, which `container` cannot satisfy when it lives inside an
     * iframe. Defaults to `container` if the frame renders in-host.
     */
    hostContainer?: HTMLElement;
    /**
     * Same-origin iframe element that owns the rendered content, when the
     * frame is rendered inside an iframe. Lets cross-document consumers
     * descend via `iframe.contentDocument.elementsFromPoint`.
     */
    iframeEl?: HTMLIFrameElement;
    getCode: () => string;
    getRootElementId: () => string | null;
    /**
     * Host-viewport rect of the element carrying this durable `data-pid`, or
     * null when the pid isn't in the frame's DOM. Shadow-aware; converts out
     * of the frame iframe's local coord space. Lets cross-frame consumers
     * (e.g. the canvas's `scroll-to-element` handler) measure an element they
     * can't query themselves.
     */
    getElementRect?: (pid: string) => { left: number; top: number; width: number; height: number } | null;
    /**
     * Read style facts out of this frame's own document: computed values for
     * one element, and/or what a set of class names resolves to.
     *
     * The editor cannot do either itself. The Properties inspector runs
     * editor-side while the elements live in a cross-origin frame, so
     * `getComputedStyle` is out of reach and the frame's stylesheet is opaque
     * (`sheet.cssRules` throws on a cross-origin `<link>`). Both answers come
     * from inside, over the bridge.
     *
     * `found` is false when `elementId` isn't in this frame's DOM. That is a
     * routine, benign case while a frame is still rendering. Callers must not
     * read it as "the element has no styles".
     */
    readStyle?: (req: {
        elementId: string | null;
        properties: readonly string[];
        probeClasses: readonly string[];
    }) => {
        found: boolean;
        computed: Record<string, string>;
        probed: Record<string, Record<string, string>>;
    };
    setPreview: (code: string | null) => void;
    setIndicator: (indicator: DropIndicatorInfo | null) => void;
    commit: (code: string) => void;
    suppressNextClick: () => void;
    /**
     * Resolve a drop slot in this frame for an external drag (i.e. from
     * another state frame, or from a floating canvas element). Coordinates
     * are host-viewport. Skips sticky-parent and hover-to-descend, which are
     * source-frame drag-context concepts that don't apply when a drag enters
     * from outside. Returns null if no valid drop slot under the cursor.
     *
     * `kind: 'replace-empty'` is returned when the target frame has no JSX
     * yet, so the dropped snippet becomes the entire content of the frame.
     * In that case `targetId` and `position` are ignored on commit; the
     * indicator covers the full frame rect.
     */
    resolveExternalDropSlot?: (
        clientX: number,
        clientY: number,
    ) => ExternalDropSlot | null;
}

export interface ExternalDropSlot {
    kind: 'normal' | 'replace-empty';
    targetId: string;
    position: 'before' | 'after' | 'inside';
    indicatorRect: { left: number; top: number; width: number; height: number };
    axis: 'vertical' | 'horizontal';
}

const registry = new Map<string, StateFrameDragAPI>();

/**
 * Live preview rendered on the canvas during a drag that would spawn a
 * new floating canvas element. Canvas coords (same space the elements
 * themselves live in, so it pans/zooms with the transform layer). The
 * `code` field is the JSX snippet to render in the preview iframe — kept
 * stable across a single drag so the preview iframe reconciles on x/y
 * updates instead of recompiling the code on every pointermove.
 */
export interface CanvasDropPreview {
    x: number;
    y: number;
    width: number;
    height: number;
    code: string;
}

let canvasDropPreview: CanvasDropPreview | null = null;
const canvasDropPreviewListeners = new Set<(p: CanvasDropPreview | null) => void>();

export const setCanvasDropPreview = (p: CanvasDropPreview | null): void => {
    canvasDropPreview = p;
    canvasDropPreviewListeners.forEach(fn => fn(p));
};

/**
 * Subscribe to canvas-drop-preview changes. The callback fires immediately
 * with the current value so late subscribers (e.g. Canvas on mount) don't
 * miss an in-flight preview. Returns the unsubscribe function.
 */
export const subscribeCanvasDropPreview = (
    fn: (p: CanvasDropPreview | null) => void,
): (() => void) => {
    canvasDropPreviewListeners.add(fn);
    fn(canvasDropPreview);
    return () => { canvasDropPreviewListeners.delete(fn); };
};

/**
 * Host-viewport → canvas-local converter. Canvas.tsx registers its
 * clientToCanvas on mount so other drag surfaces (component palette,
 * future overlays) can map cursor coords into canvas space without a
 * prop-drilling chain.
 */
type ClientToCanvas = (clientX: number, clientY: number) => { x: number; y: number };
let clientToCanvasFn: ClientToCanvas | null = null;
export const registerCanvasConverter = (fn: ClientToCanvas | null): void => {
    clientToCanvasFn = fn;
};
export const clientToCanvas = (clientX: number, clientY: number): { x: number; y: number } | null => {
    return clientToCanvasFn ? clientToCanvasFn(clientX, clientY) : null;
};

export const registerStateFrame = (id: string, api: StateFrameDragAPI) => {
    registry.set(id, api);
};

export const unregisterStateFrame = (id: string) => {
    registry.delete(id);
};

export const getStateFrame = (id: string): StateFrameDragAPI | null => registry.get(id) ?? null;

/**
 * Mint a fresh frame (canvas element) id. Single source of truth for the
 * `cel-…` id format so every spawn site stays collision-safe and identical.
 */
export const newFrameId = (): string =>
    `cel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// Coordination flag for the image-paste vs element-paste race (issue #198).
// A Cmd-V fires both the canvas keydown element-paste (ref-based) and, on
// parent focus, the `paste` event that useImageDrop turns into an image insert.
// `onPaste` stamps this the instant it decides to handle an image; the keydown
// element-paste (deferred one animation frame) checks it and bails, so an image
// paste never also re-pastes a stale copied element. See Canvas.tsx / useImageDrop.
let lastImagePasteHandledAt = 0;
export const markImagePasteHandled = (): void => {
    lastImagePasteHandledAt = Date.now();
};
export const wasImagePasteRecentlyHandled = (windowMs = 200): boolean =>
    Date.now() - lastImagePasteHandledAt < windowMs;

export interface CommitTarget {
    kind: 'normal' | 'replace-empty';
    targetId: string;
    position: 'before' | 'after' | 'inside';
}

export interface CommitSnippetArgs {
    /** JSX (React) or `<template>` (Vue) snippet to insert. */
    snippet: string;
    /** Active project's framework — keeps Babel away from Vue source. */
    isVue: boolean;
    /** Frame under the drop, or null for an empty-canvas drop. */
    frame: StateFrameDragAPI | null;
    /** Resolved in-frame slot (ignored when `frame` is null). */
    target: CommitTarget | null;
    /** Canvas-local point for an empty-canvas drop that spawns a new frame. */
    canvasTarget: { x: number; y: number } | null;
    /** Canvas-side project context's frame creator (drop onto empty canvas). */
    addFrame: (frame: { id: string; x: number; y: number; code: string; order: number }) => void;
}

/**
 * Shared drop-commit helper: insert `snippet` at a resolved drop target. It
 * holds the framework dispatch and slot resolution, so the palette drag and
 * the image drop/paste path (issue #198) commit through the same machinery.
 *
 *   - frame + `replace-empty` slot → the snippet becomes the frame's content.
 *   - frame + `normal` slot → insert before/after/inside the target element
 *     (React multi-root results are Fragment-wrapped; Vue passes through).
 *   - no frame + canvas point → spawn a fresh frame containing the snippet.
 *
 * Clears the frame's indicator and suppresses the post-drop click. Returns
 * `true` when it committed something, `false` when there was nothing to commit,
 * which lets callers surface a hint or fall back.
 */
export const commitSnippetAtTarget = (args: CommitSnippetArgs): boolean => {
    const { snippet, isVue, frame, target, canvasTarget, addFrame } = args;

    const prepareFn = isVue ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
    const insertFn = isVue ? vueInsertSnippetAtPosition : insertSnippetAtPosition;

    if (frame) {
        frame.setIndicator(null);
        if (!target) return false;
        if (target.kind === 'replace-empty') {
            frame.suppressNextClick();
            frame.commit(prepareFn(snippet, { preservePids: false }));
            return true;
        }
        const code = frame.getCode();
        if (!code) return false;
        const result = insertFn(code, target.targetId, target.position, snippet, frame.stateId);
        if (!result) return false;
        frame.suppressNextClick();
        // A before/after drop on a top-level root yields multi-root source;
        // React stored source stays single-root (Fragment-wrapped, issue #91).
        // wrapMultiRootJsx no-ops on a single root; Vue source passes through.
        frame.commit(isVue ? result : wrapMultiRootJsx(result));
        return true;
    }

    // No frame under cursor → drop creates a new frame (a state). Auto-fit
    // sizes it from the rendered content.
    if (canvasTarget) {
        addFrame({
            id: newFrameId(),
            x: canvasTarget.x,
            y: canvasTarget.y,
            code: snippet,
            order: Date.now(),
        });
        return true;
    }
    return false;
};

/**
 * Detects whether an element's parent lays out its children horizontally
 * (flex row, single-row grid, inline-block, etc.) or vertically. First checks
 * the fast-path flex case by computed style, then falls back to measuring
 * tagged siblings to see if they share a visual row. Uses the element's
 * ownerDocument's window so it works correctly for nodes inside the iframe.
 *
 * Multi-row grids are reported as 'vertical' (the safe default) since a 2D
 * layout doesn't map cleanly to a single axis.
 */
export const detectParentAxis = (el: HTMLElement): 'vertical' | 'horizontal' => {
    const parent = el.parentElement;
    if (!parent) return 'vertical';
    const win = parent.ownerDocument?.defaultView;
    if (!win) return 'vertical';
    const style = win.getComputedStyle(parent);

    // Fast path: flex row is by far the most common horizontal case.
    if ((style.display === 'flex' || style.display === 'inline-flex') &&
        (style.flexDirection === 'row' || style.flexDirection === 'row-reverse')) {
        return 'horizontal';
    }

    // Generic path: measure tagged siblings. If they all share a visual row,
    // treat the parent as horizontal. Covers single-row grid, inline-block, etc.
    const isGridOrInline = style.display === 'grid'
        || style.display === 'inline-grid'
        || style.display === 'inline-block'
        || style.display === 'inline'
        || style.display === 'inline-flex';
    if (!isGridOrInline) return 'vertical';

    const kids = Array.from(parent.children) as HTMLElement[];
    const tagged = kids.filter(k => k.hasAttribute('data-element-id'));
    if (tagged.length < 2) return 'vertical';
    const rects = tagged.map(k => k.getBoundingClientRect());
    const firstCenterY = (rects[0].top + rects[0].bottom) / 2;
    // Tolerance scales with element height so tall items don't false-negative.
    const rowTolerance = Math.max(4, rects[0].height * 0.25);
    const allSameRow = rects.every(r => Math.abs((r.top + r.bottom) / 2 - firstCenterY) < rowTolerance);
    return allSameRow ? 'horizontal' : 'vertical';
};

/**
 * Given a host-viewport point, find the StateFrame API whose host footprint
 * contains the point. Matches against the API's `hostContainer` (or `container`
 * if none is registered) using the host document's `elementsFromPoint`.
 */
export const findStateFrameAtPoint = (clientX: number, clientY: number): StateFrameDragAPI | null => {
    const elements = document.elementsFromPoint(clientX, clientY);
    for (const el of elements) {
        for (const api of registry.values()) {
            const host = api.hostContainer ?? api.container;
            if (host === el || host.contains(el)) {
                return api;
            }
        }
    }
    return null;
};

/**
 * Walk up from `node` (staying inside `container`) to find the nearest ancestor that
 * has a DOM sibling in the given direction. Handles cases where the target element is
 * nested inside layout wrappers (e.g. Ant Design's <Space> wrapping each child in an
 * `ant-space-item` that carries the margin).
 */
const findLayoutSibling = (
    node: HTMLElement,
    container: HTMLElement,
    direction: 'prev' | 'next',
): HTMLElement | null => {
    let cur: HTMLElement | null = node;
    while (cur && cur !== container && container.contains(cur)) {
        const sib = (direction === 'prev' ? cur.previousElementSibling : cur.nextElementSibling) as HTMLElement | null;
        if (sib) return sib;
        cur = cur.parentElement;
    }
    return null;
};

/**
 * Compute the indicator rect in the container's local (pre-CSS-transform) coordinate
 * space. For 'before'/'after' positions, the top/bottom edge is snapped to the midpoint
 * of the gap between the target and its adjacent DOM sibling, so the line sits where the
 * dropped element will render rather than flush against the target's edge.
 */
export const computeIndicatorRect = (
    targetEl: HTMLElement,
    container: HTMLElement,
    position: 'before' | 'after' | 'inside',
    axis: 'vertical' | 'horizontal' = 'vertical'
): { left: number; top: number; width: number; height: number } => {
    const rect = targetEl.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const scale = container.offsetWidth > 0 ? containerRect.width / container.offsetWidth : 1;

    let leftPx = rect.left;
    let topPx = rect.top;
    let widthPx = rect.width;
    let heightPx = rect.height;

    if (axis === 'horizontal') {
        if (position === 'before') {
            const prev = findLayoutSibling(targetEl, container, 'prev');
            if (prev) {
                const prevRect = prev.getBoundingClientRect();
                leftPx = (prevRect.right + rect.left) / 2;
            }
            widthPx = rect.right - leftPx;
        } else if (position === 'after') {
            const next = findLayoutSibling(targetEl, container, 'next');
            if (next) {
                const nextRect = next.getBoundingClientRect();
                widthPx = (rect.right + nextRect.left) / 2 - rect.left;
            }
        }
    } else {
        if (position === 'before') {
            const prev = findLayoutSibling(targetEl, container, 'prev');
            if (prev) {
                const prevRect = prev.getBoundingClientRect();
                topPx = (prevRect.bottom + rect.top) / 2;
            }
            heightPx = rect.bottom - topPx;
        } else if (position === 'after') {
            const next = findLayoutSibling(targetEl, container, 'next');
            if (next) {
                const nextRect = next.getBoundingClientRect();
                heightPx = (rect.bottom + nextRect.top) / 2 - rect.top;
            }
        }
    }

    return {
        left: (leftPx - containerRect.left) / scale,
        top: (topPx - containerRect.top) / scale,
        width: widthPx / scale,
        height: heightPx / scale,
    };
};
