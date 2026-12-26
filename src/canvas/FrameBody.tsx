// Renders a single state frame's iframe and inline editing chrome (canvas bundle).
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LiveProvider } from 'react-live';
import { CanvasRouterIsolation } from './routerIsolation';
import { shallowEqual, useProjectSelector } from './contexts/CanvasProjectContext';
import { useDesignSystem } from './contexts/CanvasDesignSystemContext';
import { Comment, State } from '../types';
import { PreviewOrError, ReportLiveError } from '../components/DebouncedLiveError';
import { useRuntimeError } from '../utils/runtimeErrorStore';
import { isDivToolSnippet, isTextToolSnippet } from '../utils/textRoles';
import { AdapterStatusCard } from '../components/AdapterStatusCard';
import { IframeStateFrame, IframeReadyPayload } from './IframeStateFrame';
import {
    acquireCanvasMountSlot,
    promoteCanvasMountSlot,
    setCanvasMountPriority,
    CanvasMountToken,
} from './canvasMountQueue';
import { toFrameLocalCoords, toHostCoords } from '../components/frameHost/frameCoords';
import { closestDeep, queryAllDeep, queryDeep } from '../utils/stampElementIds';
import { Stack } from '../ui';
import { DropIndicator, ElementOutline, FloatingAnchor, FrameHitLayer } from '../ui/Canvas/Canvas';
import { CommentPin } from '../components/CommentPin';
import { CommentThread } from '../components/CommentThread';
import {
    injectElementIds as vueInjectElementIds,
    getElementTree as vueGetElementTree,
    insertChildElement as vueInsertChildElement,
    prepareFreshFrameCode as vuePrepareFreshFrameCode,
    findTextOccurrencesInSubtree as vueFindTextOccurrencesInSubtree,
    updateTextOccurrence as vueUpdateTextOccurrence,
    addMarkerToElement as vueAddMarkerToElement,
    moveElement as vueMoveElement,
    moveElements as vueMoveElements,
    getElementSource as vueGetElementSource,
    insertSnippetAtPosition as vueInsertSnippetAtPosition,
    insertSnippetsAtPosition as vueInsertSnippetsAtPosition,
    removeElement as vueRemoveElement,
    removeElements as vueRemoveElements,
    filterToTopmost as vueFilterToTopmost,
    getPidForElementId as vueGetPidForElementId,
    getElementIdForPid as vueGetElementIdForPid,
    ensurePersistentIds as vueEnsurePersistentIds,
    getPidsInCode as vueGetPidsInCode,
    getElementInfo as vueGetElementInfo,
} from '../utils/vueAstUtils';
import {
    injectElementIds,
    wrapMultiRootJsx,
    insertChildElement,
    getElementInfo,
    getPidsInCode,
    getElementIdForPid,
    getPidForElementId,
    ensurePersistentIds,
    addMarkerToElement,
    moveElement,
    moveElements,
    getElementTree,
    getElementSource,
    insertSnippetAtPosition,
    insertSnippetsAtPosition,
    prepareFreshFrameCode,
    removeElement,
    removeElements,
    filterToTopmost,
    findTextOccurrencesInSubtree,
    updateTextOccurrence,
    getAncestorChain,
    getTreeNode,
    TextOccurrence,
    ElementTreeItem,
} from '../utils/astUtils';
import {
    registerStateFrame,
    unregisterStateFrame,
    DropIndicatorInfo,
    computeIndicatorRect,
    detectParentAxis,
    getStateFrame,
    findStateFrameAtPoint,
    setCanvasDropPreview,
} from '../utils/canvasDragRegistry';

/**
 * Shared frame body (iframe, pointer overlay, drag controller, inline text edit,
 * selection, comment pins) used by `StateFrame` and `FloatingCanvasElement`.
 * Size-agnostic (`100% × 100%`); callers size the wrapper and writes go through `updateStateCode`.
 */
interface Props {
    /** Accepts a `State` or a synthetic state derived from a `CanvasElement`. */
    state: Pick<State, 'id' | 'code' | 'name'>;
    isActive: boolean;
    isViewerMode: boolean;
    showComments: boolean;
    snapshotComments?: Comment[];
    /** Scale factor for host-local-to-canvas math during a drag. */
    canvasScale?: number;
    /** Host-viewport to canvas-local transform, used when dropping onto empty canvas. */
    clientToCanvas?: (clientX: number, clientY: number) => { x: number; y: number };
    /** Signals when the iframe content is ready (for the canvas loading overlay). */
    onReadyChange?: (frameId: string, ready: boolean) => void;
    /** Fires when the iframe's contentDocument is ready or resets to null. */
    onIframeReady?: (handle: IframeReadyPayload | null) => void;
    /**
     * Fires on pointer-down in empty iframe space. Unset for state frames;
     * floating elements use it for reposition drags and to enable dragging the root
     * element into another frame.
     */
    onEmptyPointerDown?: (e: React.PointerEvent) => void;
    /**
     * Object-level (not-entered) pointer-down on the frame body. Wired to frame move;
     * a sub-threshold press falls through to select the frame.
     */
    onFrameMoveStart?: (e: React.PointerEvent) => void;
    /** Authoring framework for `state.code`. Defaults to 'react'. */
    framework?: 'react' | 'vue';
    /** Artboard background for empty frames; defaults to white. */
    frameBackground?: string;
    /** Drives boot-queue priority (`'visible'` vs `'offscreen'`); defaults to `true`. */
    isVisible?: boolean;
}

const collectPids = (code: string): Set<string> => {
    const out = new Set<string>();
    for (const m of code.matchAll(/data-pid="([^"]+)"/g)) out.add(m[1]);
    return out;
};

// Applied with `!important` to the throwaway inline-edit host span in `runInlineEdit`
// so design-system rules like `.btn > span { margin-inline-start: 8px }` don't shift text mid-edit.
const EDIT_HOST_STYLE: Record<string, string> = {
    display: 'inline',
    margin: '0',
    padding: '0',
    border: '0',
    outline: 'none',
    background: 'transparent',
    font: 'inherit',
    color: 'inherit',
    'letter-spacing': 'inherit',
    'text-transform': 'inherit',
    'white-space': 'inherit',
    'vertical-align': 'baseline',
    cursor: 'text',
    'user-select': 'text',
    '-webkit-user-select': 'text',
};

const EMPTY_ELEMENT_IDS: string[] = [];

export const FrameBody: React.FC<Props> = React.memo(({
    state, isActive, isViewerMode, showComments, snapshotComments = [], canvasScale = 1, clientToCanvas, onReadyChange, onIframeReady, onEmptyPointerDown, onFrameMoveStart, framework = 'react', frameBackground, isVisible = true,
}) => {
    const elementPrefix = `${state.id}-el-`;
    // Scoped array slice with its own shallowEqual comparator so selecting
    // elements in another frame returns the same EMPTY_ELEMENT_IDS reference
    // and never re-renders this FrameBody.
    const selectedElementIds = useProjectSelector(
        (s) => {
            const mine = s.selectedElementIds.filter((id) => id.startsWith(elementPrefix));
            return mine.length > 0 ? mine : EMPTY_ELEMENT_IDS;
        },
        shallowEqual,
    );
    const {
        isEditingThisFrame,
        isEntered,
        activeElementId,
        enteredContainerId,
        focusedCommentTargetId,
        placementSnippet,
        commentPlacementMode,
        pickElementForTransitionId,
        pickStateForTransitionId,
        setActiveStateId,
        updateStateCode,
        updateTwoStateCodes,
        createFrameFromElement,
        createFramesFromElements,
        resolveComment,
        addComment,
        setSelectedElementIds,
        setActiveElementId,
        toggleElementSelection,
        setEnteredContainerId,
        setEnteredFrameId,
        setEditingElementId,
        setPlacementSnippet,
        setCommentPlacementMode,
        setPickElementForTransitionId,
        attachTransitionToElement,
        setPickStateForTransitionId,
        updateTransition,
        setFocusedCommentTarget,
    } = useProjectSelector(
        (s) => ({
            isEditingThisFrame: !!s.editingElementId && s.editingElementId.startsWith(elementPrefix),
            // Only enter element-editing mode when this frame is the entered frame.
            isEntered: s.enteredFrameId === state.id,
            activeElementId: s.activeElementId && s.activeElementId.startsWith(elementPrefix) ? s.activeElementId : null,
            enteredContainerId: s.enteredContainerId && s.enteredContainerId.startsWith(elementPrefix) ? s.enteredContainerId : null,
            focusedCommentTargetId: s.focusedCommentTarget?.stateId === state.id ? s.focusedCommentTarget.targetId : null,
            placementSnippet: s.placementSnippet,
            commentPlacementMode: s.commentPlacementMode,
            pickElementForTransitionId: s.pickElementForTransitionId,
            pickStateForTransitionId: s.pickStateForTransitionId,
            setActiveStateId: s.setActiveStateId,
            updateStateCode: s.updateStateCode,
            updateTwoStateCodes: s.updateTwoStateCodes,
            createFrameFromElement: s.createFrameFromElement,
            createFramesFromElements: s.createFramesFromElements,
            resolveComment: s.resolveComment,
            addComment: s.addComment,
            setSelectedElementIds: s.setSelectedElementIds,
            setActiveElementId: s.setActiveElementId,
            toggleElementSelection: s.toggleElementSelection,
            setEnteredContainerId: s.setEnteredContainerId,
            setEnteredFrameId: s.setEnteredFrameId,
            setEditingElementId: s.setEditingElementId,
            setPlacementSnippet: s.setPlacementSnippet,
            setCommentPlacementMode: s.setCommentPlacementMode,
            setPickElementForTransitionId: s.setPickElementForTransitionId,
            attachTransitionToElement: s.attachTransitionToElement,
            setPickStateForTransitionId: s.setPickStateForTransitionId,
            updateTransition: s.updateTransition,
            setFocusedCommentTarget: s.setFocusedCommentTarget,
        }),
        shallowEqual,
    );
    const runtimeError = useRuntimeError(state.id);
    const editRef = useRef<{
        textNode: Text;
        parent: HTMLElement;
        target: TextOccurrence;
        originalText: string;
        elementId: string;
        cancelled: boolean;
        cleanup: () => void;
        // Drops the wrapper (if any) and restores the original text without committing.
        abort: () => void;
    } | null>(null);
    // Pid of a just-dropped Text-tool element awaiting auto-enter inline edit once painted.
    const [pendingTextEditPid, setPendingTextEditPid] = useState<string | null>(null);
    // Pid of a just-dropped Div-tool element awaiting auto-select once painted.
    const [pendingSelectPid, setPendingSelectPid] = useState<string | null>(null);
    const { activeAdapter, activeAdapterStatus, iframeFrames } = useDesignSystem();
    // Vue always renders in an iframe (no createPortal equivalent).
    const useIframe = iframeFrames || framework === 'vue';

    // Framework-dispatched AST helpers (framework is constant per FrameBody).
    const isVue = framework === 'vue';
    const astAddMarkerToElement = isVue ? vueAddMarkerToElement : addMarkerToElement;
    const astMoveElement = isVue ? vueMoveElement : moveElement;
    const astMoveElements = isVue ? vueMoveElements : moveElements;
    const astGetElementSource = isVue ? vueGetElementSource : getElementSource;
    const astInsertSnippetAtPosition = isVue ? vueInsertSnippetAtPosition : insertSnippetAtPosition;
    const astInsertSnippetsAtPosition = isVue ? vueInsertSnippetsAtPosition : insertSnippetsAtPosition;
    const astRemoveElement = isVue ? vueRemoveElement : removeElement;
    const astRemoveElements = isVue ? vueRemoveElements : removeElements;
    const astFilterToTopmost = isVue ? vueFilterToTopmost : filterToTopmost;
    const astGetPidForElementId = isVue ? vueGetPidForElementId : getPidForElementId;
    const astGetElementIdForPid = isVue ? vueGetElementIdForPid : getElementIdForPid;
    const astGetElementTree = isVue ? vueGetElementTree : getElementTree;
    const astPrepareFreshFrameCode = isVue ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
    const astInsertChildElement = isVue ? vueInsertChildElement : insertChildElement;

    const [iframeHandle, setIframeHandle] = useState<IframeReadyPayload | null>(null);
    const bootReleaseRef = useRef<null | (() => void)>(null);
    const releaseBootSlot = useCallback(() => {
        if (bootReleaseRef.current) {
            bootReleaseRef.current();
            bootReleaseRef.current = null;
        }
    }, []);
    const handleIframeReady = useCallback((h: IframeReadyPayload | null) => {
        setIframeHandle(h);
        onIframeReady?.(h);
        // Release the boot slot once the doc resolves instead of waiting on fonts.
        if (h) releaseBootSlot();
    }, [onIframeReady, releaseBootSlot]);

    /**
     * Signal canvas-level readiness once the iframe has resolved, its fonts
     * have settled (or hit the timeout), and one animation frame has painted.
     */
    const hasCode = !!state.code;

    // Cap concurrent iframe boots; in-DOM LiveProvider frames stay ungated.
    const adapterRenderable = activeAdapterStatus.kind === 'ready' || activeAdapterStatus.kind === 'none';
    const wantsIframe = hasCode && useIframe && adapterRenderable;
    const isVisibleRef = useRef(isVisible);
    isVisibleRef.current = isVisible;
    const mountSlotTokenRef = useRef<CanvasMountToken | null>(null);
    const [bootSlotGranted, setBootSlotGranted] = useState(false);
    useEffect(() => {
        if (!wantsIframe) { setBootSlotGranted(false); return; }
        let cancelled = false;
        let watchdog: ReturnType<typeof setTimeout> | null = null;
        const token: CanvasMountToken = {};
        mountSlotTokenRef.current = token;
        acquireCanvasMountSlot(isVisibleRef.current ? 'visible' : 'offscreen', token).then((release) => {
            if (mountSlotTokenRef.current === token) mountSlotTokenRef.current = null;
            if (cancelled) { release(); return; }
            bootReleaseRef.current = release;
            setBootSlotGranted(true);
            // Release after 8s so a broken bundle cannot stall the boot queue.
            watchdog = setTimeout(() => releaseBootSlot(), 8000);
        });
        return () => {
            cancelled = true;
            if (mountSlotTokenRef.current === token) mountSlotTokenRef.current = null;
            if (watchdog) clearTimeout(watchdog);
            releaseBootSlot();
            setBootSlotGranted(false);
        };
    }, [wantsIframe, releaseBootSlot]);

    // Update boot-queue priority if visibility changes while waiting for a slot.
    useEffect(() => {
        const token = mountSlotTokenRef.current;
        if (!token) return;
        if (isVisible) {
            promoteCanvasMountSlot(token);
        } else {
            setCanvasMountPriority(token, 'offscreen');
        }
    }, [isVisible]);

    useEffect(() => {
        if (!onReadyChange) return;
        if (!useIframe) {
            onReadyChange(state.id, true);
            return () => onReadyChange(state.id, false);
        }
        if (!hasCode) {
            onReadyChange(state.id, true);
            return () => onReadyChange(state.id, false);
        }
        if (!iframeHandle) {
            onReadyChange(state.id, false);
            return;
        }
        let cancelled = false;
        const doc = iframeHandle.innerDocument as Document & { fonts?: FontFaceSet };
        const finish = () => {
            if (cancelled) return;
            requestAnimationFrame(() => { if (!cancelled) onReadyChange(state.id, true); });
        };
        // Race `doc.fonts.ready` against a 500ms cap so cold CDN font loads
        // don't block readiness (fonts load with `display=swap`).
        let cap: ReturnType<typeof setTimeout> | null = null;
        if (doc.fonts && typeof doc.fonts.ready?.then === 'function') {
            cap = setTimeout(() => { cap = null; finish(); }, 500);
            const settle = () => { if (cap !== null) { clearTimeout(cap); cap = null; } finish(); };
            doc.fonts.ready.then(settle, settle);
        } else {
            finish();
        }
        return () => {
            cancelled = true;
            if (cap !== null) clearTimeout(cap);
            onReadyChange(state.id, false);
        };
    }, [useIframe, iframeHandle, onReadyChange, state.id, hasCode]);

    const getDomFrame = useCallback(() => {
        if (useIframe && iframeHandle) {
            const iframe = iframeHandle.iframe;
            return {
                queryRoot: iframeHandle.innerDocument as ParentNode,
                doc: iframeHandle.innerDocument,
                containsNode: (n: Node | null | undefined) => !!n && iframeHandle.innerDocument.contains(n),
                toLocal: (cx: number, cy: number) => toFrameLocalCoords(iframe, cx, cy),
                iframeEl: iframe as HTMLElement | null,
            };
        }
        const host = frameRef.current;
        return {
            queryRoot: host as ParentNode | null,
            doc: document,
            containsNode: (n: Node | null | undefined) => !!n && !!host && host.contains(n),
            toLocal: (cx: number, cy: number) => ({ x: cx, y: cy }),
            iframeEl: null as HTMLElement | null,
        };
    }, [useIframe, iframeHandle]);

    // Host-viewport rect of the element carrying `pid`, converting iframe-local
    // coords via `toHostCoords`. Published on the drag registry so the canvas
    // can center on an element it cannot query directly.
    const getElementRect = useCallback((pid: string) => {
        const frame = getDomFrame();
        const el = queryDeep(frame.queryRoot, `[data-pid="${pid}"]`);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (!frame.iframeEl) {
            return { left: r.left, top: r.top, width: r.width, height: r.height };
        }
        const iframe = frame.iframeEl as HTMLIFrameElement;
        const tl = toHostCoords(iframe, r.left, r.top);
        const br = toHostCoords(iframe, r.right, r.bottom);
        return { left: tl.x, top: tl.y, width: br.x - tl.x, height: br.y - tl.y };
    }, [getDomFrame]);

    /**
     * Reads computed styles for `elementId` (shadow-aware) and measures `probeClasses`
     * via throwaway DOM elements in a single style flush (origin-independent, since
     * cross-origin `sheet.cssRules` throws). Probes mount off-screen on `doc.body`
     * outside rendered content so `stampElementIds`'s MutationObserver doesn't stamp
     * ghosts, avoiding `display: none` which would zero out lengths.
     */
    const readStyle = useCallback((req: {
        elementId: string | null;
        properties: readonly string[];
        probeClasses: readonly string[];
    }) => {
        const empty = { found: false, computed: {}, probed: {} };
        const frame = getDomFrame();
        const doc = frame.doc;
        const view = doc.defaultView;
        // No live view means the frame is torn down or not yet booted; there is
        // nothing to measure and `getComputedStyle` would throw.
        if (!view) return empty;

        const computed: Record<string, string> = {};
        let found = false;
        if (req.elementId) {
            const el = queryDeep(frame.queryRoot, `[data-element-id="${req.elementId}"]`);
            if (el) {
                found = true;
                const cs = view.getComputedStyle(el);
                for (const prop of req.properties) {
                    computed[prop] = cs.getPropertyValue(prop);
                }
            }
        }

        const probed: Record<string, Record<string, string>> = {};
        if (req.probeClasses.length > 0 && doc.body) {
            const host = doc.createElement('div');
            host.setAttribute('data-statecraft-probe', '');
            host.setAttribute('aria-hidden', 'true');
            host.style.cssText =
                'position:fixed;left:-99999px;top:0;width:1000px;height:1000px;' +
                'contain:strict;pointer-events:none;visibility:hidden';
            const nodes: Array<[string, HTMLElement]> = [];
            for (const cls of req.probeClasses) {
                const probe = doc.createElement('div');
                // Use `className =` instead of `classList.add` so malformed candidates don't throw.
                probe.className = cls;
                host.appendChild(probe);
                nodes.push([cls, probe]);
            }
            doc.body.appendChild(host);
            try {
                // Single read pass after insertion flushes styles once for the whole batch.
                for (const [cls, node] of nodes) {
                    const cs = view.getComputedStyle(node);
                    const values: Record<string, string> = {};
                    for (const prop of req.properties) {
                        values[prop] = cs.getPropertyValue(prop);
                    }
                    probed[cls] = values;
                }
            } finally {
                host.remove();
            }
        }

        return { found, computed, probed };
    }, [getDomFrame]);

    const candidateComments = useMemo(
        () => snapshotComments.filter(c =>
            !c.resolved &&
            c.stateId === state.id &&
            c.targetType === 'element' &&
            !c.parentId &&
            c.targetId
        ),
        [snapshotComments, state.id]
    );
    const pidsInState = useMemo(
        () => {
            if (candidateComments.length === 0 || !state.code) return null;
            return framework === 'vue'
                ? vueGetPidsInCode(state.code)
                : getPidsInCode(state.code);
        },
        [state.code, candidateComments.length, framework]
    );
    const elementComments = useMemo(
        () => pidsInState ? candidateComments.filter(c => pidsInState.has(c.targetId!)) : [],
        [candidateComments, pidsInState]
    );
    const commentsByElement = useMemo(
        () => elementComments.reduce<Record<string, Comment[]>>((acc, c) => {
            const key = c.targetId || '';
            if (!acc[key]) acc[key] = [];
            acc[key].push(c);
            return acc;
        }, {}),
        [elementComments]
    );
    const [commentingElementId, setCommentingElementId] = useState<string | null>(null);

    useEffect(() => {
        if (focusedCommentTargetId) {
            setCommentingElementId(focusedCommentTargetId);
            setFocusedCommentTarget(null);
        }
    }, [focusedCommentTargetId, setFocusedCommentTarget]);

    const [pinPositions, setPinPositions] = useState<{ elementId: string; x: number; y: number }[]>([]);
    const threadRef = useRef<HTMLDivElement>(null);
    const [highlightRect, setHighlightRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
    const [hoveredElementId, setHoveredElementId] = useState<string | null>(null);
    const [previewCode, setPreviewCode] = useState<string | null>(null);
    const [dropIndicator, setDropIndicator] = useState<DropIndicatorInfo | null>(null);
    const [descentCandidate, setDescentCandidate] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
    const dragRef = useRef<{
        phase: 'pending' | 'active';
        sourceId: string;
        sourcePid: string | null;
        sourceParentId: string | null;
        // Rendered size of the source element at drag start (unscaled iframe-local px).
        sourceSize: { width: number; height: number };
        // Captured once at drag start so the preview iframe's `code` prop stays stable.
        sourceSnippet: string;
        // Topmost selected elements participating in the drag; `offsetX/Y` is relative
        // to the dragged element's rect so canvas drops preserve relative layout.
        multiSelection: Array<{
            id: string;
            pid: string | null;
            offsetX: number;
            offsetY: number;
            size: { width: number; height: number };
        }>;
        startX: number;
        startY: number;
        // Grab point inside the source element (canvas units), subtracted on canvas drop.
        grabOffsetX: number;
        grabOffsetY: number;
        lastTarget:
            | { kind: 'frame'; frameId: string; targetId: string; position: 'before' | 'after' | 'inside'; replaceEmpty?: boolean }
            | { kind: 'canvas'; x: number; y: number }
            | null;
        crossTargetFrameId: string | null;
        mode: 'move' | 'copy';
        lastX: number;
        lastY: number;
        rafId: number | null;
        descendedContainerId: string | null;
        hoverCandidateId: string | null;
        hoverTimer: number | null;
        onMove: (e: PointerEvent) => void;
        onUp: (e: PointerEvent) => void;
        onKey: (e: KeyboardEvent) => void;
        captureTarget: HTMLElement | null;
        pointerId: number | null;
    } | null>(null);
    const suppressClickRef = useRef(false);
    const frameRef = useRef<HTMLDivElement>(null);

    const sourceOfTruth = previewCode ?? state.code;
    const codeToRender = useMemo(
        () => {
            if (!sourceOfTruth) return '';
            // Vue splices `data-element-id` directly into source via @vue/compiler-dom.
            if (framework === 'vue') return vueInjectElementIds(sourceOfTruth, state.id);
            return injectElementIds(wrapMultiRootJsx(sourceOfTruth), state.id);
        },
        [sourceOfTruth, state.id, framework]
    );

    const elementTree = useMemo<ElementTreeItem[]>(
        () => {
            if (!sourceOfTruth) return [];
            return framework === 'vue'
                ? vueGetElementTree(sourceOfTruth, state.id)
                : getElementTree(sourceOfTruth, state.id);
        },
        [sourceOfTruth, state.id, framework]
    );

    const resolveScopedTarget = (deepestId: string, altKey: boolean): string => {
        if (altKey) return deepestId;
        const chain = getAncestorChain(elementTree, deepestId);
        if (chain.length === 0) return deepestId;
        if (enteredContainerId && chain.includes(enteredContainerId)) {
            const idx = chain.indexOf(enteredContainerId);
            return chain[idx + 1] ?? chain[idx];
        }
        return chain[0];
    };

    useEffect(() => {
        setPreviewCode(null);
        setDropIndicator(null);
    }, [state.code]);

    const elementIdsWithComments = useMemo(
        () => Object.keys(commentsByElement).sort().join(','),
        [commentsByElement]
    );

    useEffect(() => {
        if (!showComments || !elementIdsWithComments) {
            setPinPositions([]);
            return;
        }
        const ids = elementIdsWithComments.split(',');
        const computePositions = () => {
            const frame = getDomFrame();
            const root = frame.queryRoot;
            if (!root) return;
            // CommentPin is 24x24 with `translate(-4, -24)`. Clamp inside the
            // wrapper's `overflow: hidden` bounds so pins on top-left elements aren't clipped.
            const PIN_INSET_LEFT = 4;
            const PIN_INSET_TOP = 24;
            const positions: { elementId: string; x: number; y: number }[] = [];
            if (useIframe && iframeHandle) {
                for (const pid of ids) {
                    const el = queryDeep(root, `[data-pid="${pid}"]`);
                    if (!el) continue;
                    const elRect = el.getBoundingClientRect();
                    positions.push({
                        elementId: pid,
                        x: Math.max(PIN_INSET_LEFT, elRect.left),
                        y: Math.max(PIN_INSET_TOP, elRect.top),
                    });
                }
            } else {
                const container = frameRef.current;
                if (!container) return;
                const containerRect = container.getBoundingClientRect();
                const scale = container.offsetWidth > 0 ? containerRect.width / container.offsetWidth : 1;
                for (const pid of ids) {
                    const el = queryDeep(root, `[data-pid="${pid}"]`);
                    if (!el) continue;
                    const elRect = el.getBoundingClientRect();
                    const x = (elRect.left - containerRect.left) / scale;
                    const y = (elRect.top - containerRect.top) / scale;
                    positions.push({
                        elementId: pid,
                        x: Math.max(PIN_INSET_LEFT, x),
                        y: Math.max(PIN_INSET_TOP, y),
                    });
                }
            }
            setPinPositions(positions);
        };
        requestAnimationFrame(computePositions);
    }, [showComments, elementIdsWithComments, codeToRender, useIframe, iframeHandle, getDomFrame]);

    useLayoutEffect(() => {
        if (!commentingElementId) return;
        let rafId = 0;
        const tick = () => {
            const threadEl = threadRef.current;
            const frame = getDomFrame();
            const root = frame.queryRoot;
            const el = queryDeep(root, `[data-pid="${commentingElementId}"]`) as HTMLElement | null;
            if (el && threadEl) {
                const elRect = el.getBoundingClientRect();
                let hostLeft = elRect.left;
                let hostTop = elRect.top;
                let hostRight = elRect.right;
                if (frame.iframeEl) {
                    const iframe = frame.iframeEl as HTMLIFrameElement;
                    const tl = toHostCoords(iframe, elRect.left, elRect.top);
                    const br = toHostCoords(iframe, elRect.right, elRect.bottom);
                    hostLeft = tl.x;
                    hostTop = tl.y;
                    hostRight = br.x;
                }
                const threadRect = threadEl.getBoundingClientRect();
                const gap = 12;
                const vw = window.innerWidth;
                const vh = window.innerHeight;
                const flipX = hostRight + gap + threadRect.width > vw;
                const left = flipX
                    ? Math.max(8, hostLeft - gap - threadRect.width)
                    : Math.min(vw - threadRect.width - 8, hostRight + gap);
                const top = Math.max(8, Math.min(vh - threadRect.height - 8, hostTop));
                threadEl.style.left = `${left}px`;
                threadEl.style.top = `${top}px`;
                threadEl.style.visibility = 'visible';
            }
            rafId = requestAnimationFrame(tick);
        };
        tick();
        return () => cancelAnimationFrame(rafId);
    }, [commentingElementId, getDomFrame]);

    useEffect(() => {
        if (!commentingElementId) {
            setHighlightRect(null);
            return;
        }
        let rafId = 0;
        const setRectIfChanged = (left: number, top: number, width: number, height: number) => {
            setHighlightRect((prev) =>
                prev &&
                prev.left === left &&
                prev.top === top &&
                prev.width === width &&
                prev.height === height
                    ? prev
                    : { left, top, width, height }
            );
        };
        const tick = () => {
            const frame = getDomFrame();
            const root = frame.queryRoot;
            const el = queryDeep(root, `[data-pid="${commentingElementId}"]`) as HTMLElement | null;
            if (el) {
                const elRect = el.getBoundingClientRect();
                if (useIframe && iframeHandle) {
                    setRectIfChanged(elRect.left, elRect.top, elRect.width, elRect.height);
                } else {
                    const container = frameRef.current;
                    if (container) {
                        const containerRect = container.getBoundingClientRect();
                        const scale = container.offsetWidth > 0 ? containerRect.width / container.offsetWidth : 1;
                        setRectIfChanged(
                            (elRect.left - containerRect.left) / scale,
                            (elRect.top - containerRect.top) / scale,
                            elRect.width / scale,
                            elRect.height / scale,
                        );
                    }
                }
            } else {
                setHighlightRect(null);
            }
            rafId = requestAnimationFrame(tick);
        };
        tick();
        return () => cancelAnimationFrame(rafId);
    }, [commentingElementId, useIframe, iframeHandle, getDomFrame]);

    /**
     * Resolves `data-pid` for a hit-tested element, falling back to the AST
     * (and backfilling missing pids) when a component didn't forward `data-pid`.
     */
    const resolvePid = useCallback((el: Element): string | null => {
        const fromDom = el.getAttribute('data-pid');
        if (fromDom) return fromDom;

        const elementId = el.getAttribute('data-element-id');
        if (!elementId || !state.code) return null;

        // Freshly-typed elements may not have a pid yet; backfill and persist.
        const backfilled = isVue
            ? vueEnsurePersistentIds(state.code)
            : ensurePersistentIds(state.code);
        if (backfilled !== state.code) updateStateCode(state.id, backfilled);
        return astGetPidForElementId(backfilled, elementId, state.id);
    }, [state.code, state.id, isVue, updateStateCode, astGetPidForElementId]);

    const findElementAtPoint = (clientX: number, clientY: number): HTMLElement | null => {
        const frame = getDomFrame();
        const root = frame.queryRoot;
        if (!root) return null;
        const { x, y } = frame.toLocal(clientX, clientY);
        const candidates = queryAllDeep(root, '[data-element-id]');
        let best: HTMLElement | null = null;
        let bestArea = Infinity;
        for (const el of candidates) {
            const r = el.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
                const area = r.width * r.height;
                if (area < bestArea) { best = el as HTMLElement; bestArea = area; }
            }
        }
        return best;
    };

    const handlePreviewClick = (e: React.MouseEvent) => {
        if (suppressClickRef.current) {
            suppressClickRef.current = false;
            e.stopPropagation();
            e.preventDefault();
            return;
        }
        if (isEditingThisFrame) return;
        if (isViewerMode) return;

        const elementWithId = findElementAtPoint(e.clientX, e.clientY);

        if (pickStateForTransitionId) {
            e.stopPropagation();
            e.preventDefault();
            updateTransition(pickStateForTransitionId, { toStateId: state.id });
            setPickStateForTransitionId(null);
            return;
        }

        if (pickElementForTransitionId) {
            e.stopPropagation();
            e.preventDefault();
            if (!elementWithId) {
                setPickElementForTransitionId(null);
                return;
            }
            const pid = resolvePid(elementWithId);
            if (pid) attachTransitionToElement(pickElementForTransitionId, pid);
            setPickElementForTransitionId(null);
            return;
        }

        if (commentPlacementMode) {
            e.stopPropagation();
            e.preventDefault();
            if (!elementWithId) {
                setCommentPlacementMode(false);
                return;
            }
            const pid = resolvePid(elementWithId);
            if (pid) {
                setCommentingElementId(pid);
            }
            setCommentPlacementMode(false);
            return;
        }

        if (placementSnippet) {
            e.stopPropagation();
            e.preventDefault();
            const wantsTextEdit = isTextToolSnippet(placementSnippet);
            const wantsDivSelect = isDivToolSnippet(placementSnippet);
            const before = state.code ?? '';
            let committedCode: string | null = null;
            if (!state.code || !state.code.trim()) {
                // Empty frame: placement snippet becomes the frame's content.
                if (!isActive) setActiveStateId(state.id);
                committedCode = astPrepareFreshFrameCode(placementSnippet, { preservePids: false });
                updateStateCode(state.id, committedCode);
            } else if (elementWithId) {
                const targetId = elementWithId.getAttribute('data-element-id');
                if (targetId) {
                    const newCode = astInsertChildElement(state.code, targetId, state.id, placementSnippet);
                    if (newCode) {
                        committedCode = newCode;
                        updateStateCode(state.id, newCode);
                    }
                }
            } else if (elementTree.length > 0) {
                // Empty space inside a non-empty frame: append as a top-level sibling.
                if (!isActive) setActiveStateId(state.id);
                const lastRootId = elementTree[elementTree.length - 1].id;
                const inserted = astInsertSnippetAtPosition(
                    state.code,
                    lastRootId,
                    'after',
                    placementSnippet,
                    state.id,
                );
                if (inserted) {
                    // Wrap multi-root React source in a Fragment; Vue templates are natively multi-root.
                    committedCode = isVue ? inserted : wrapMultiRootJsx(inserted);
                    updateStateCode(state.id, committedCode);
                }
            }
            // Identify the newly inserted element by pid diff so the effect below
            // can auto-enter inline edit (Text tool) or select it (Div tool) once painted.
            if (wantsTextEdit && committedCode) {
                const beforePids = collectPids(before);
                const newPids = [...collectPids(committedCode)].filter(p => !beforePids.has(p));
                if (newPids.length === 1) {
                    if (!isActive) setActiveStateId(state.id);
                    setEnteredFrameId(state.id);
                    setPendingTextEditPid(newPids[0]);
                }
            }
            if (wantsDivSelect && committedCode) {
                const beforePids = collectPids(before);
                const newPids = [...collectPids(committedCode)].filter(p => !beforePids.has(p));
                if (newPids.length === 1) {
                    if (!isActive) setActiveStateId(state.id);
                    setEnteredFrameId(state.id);
                    setPendingSelectPid(newPids[0]);
                }
            }
            setPlacementSnippet(null);
            return;
        }

        // Object level (not entered): single click selects the frame, double-click steps inside.
        // Element level (entered): single click selects elements, double-click drills or edits text.
        if (e.detail >= 2 && !e.altKey && state.code) {
            if (!isEntered) {
                e.stopPropagation();
                e.preventDefault();
                setEnteredFrameId(state.id);
                if (!isActive) setActiveStateId(state.id);
                setEnteredContainerId(null);
                const deepestId = elementWithId?.getAttribute('data-element-id') ?? null;
                const chain = deepestId ? getAncestorChain(elementTree, deepestId) : [];
                setActiveElementId(chain.length > 0 ? chain[0] : deepestId);
                return;
            }
            handleDrillClick(e);
            return;
        }

        if (!isEntered) {
            e.stopPropagation();
            e.preventDefault();
            setEnteredFrameId(null);
            if (!isActive) setActiveStateId(state.id);
            setActiveElementId(null);
            setEnteredContainerId(null);
            return;
        }

        if (!elementWithId) {
            if (!isActive) setActiveStateId(state.id);
            if (!e.shiftKey) {
                setActiveElementId(null);
                setEnteredContainerId(null);
            }
            return;
        }

        e.stopPropagation();
        e.preventDefault();
        const deepestId = elementWithId.getAttribute('data-element-id');
        if (!deepestId) return;
        if (!isActive) setActiveStateId(state.id);

        if (e.altKey) {
            if (e.shiftKey) toggleElementSelection(deepestId);
            else setActiveElementId(deepestId);
            return;
        }

        const chain = getAncestorChain(elementTree, deepestId);
        if (chain.length === 0) {
            if (e.shiftKey) toggleElementSelection(deepestId);
            else setActiveElementId(deepestId);
            return;
        }

        let target: string;
        if (enteredContainerId && chain.includes(enteredContainerId)) {
            const idx = chain.indexOf(enteredContainerId);
            target = chain[idx + 1] ?? chain[idx];
        } else {
            if (enteredContainerId) setEnteredContainerId(null);
            target = chain[0];
        }

        if (e.shiftKey) toggleElementSelection(target);
        else setActiveElementId(target);
    };

    const textNodeAtPoint = (clientX: number, clientY: number, shield?: HTMLElement | null): Text | null => {
        const prevDisplay = shield?.style.display;
        if (shield) shield.style.display = 'none';
        try {
            const frame = getDomFrame();
            const { x, y } = frame.toLocal(clientX, clientY);
            const doc = frame.doc as Document & {
                caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
            };
            if (doc.caretPositionFromPoint) {
                const pos = doc.caretPositionFromPoint(x, y);
                if (pos && pos.offsetNode && pos.offsetNode.nodeType === Node.TEXT_NODE) {
                    return pos.offsetNode as Text;
                }
            }
            if (doc.caretRangeFromPoint) {
                const range = doc.caretRangeFromPoint(x, y);
                if (range && range.startContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
                    return range.startContainer as Text;
                }
            }
            return null;
        } finally {
            if (shield) shield.style.display = prevDisplay ?? '';
        }
    };

    const handleDrillClick = (e: React.MouseEvent) => {
        if (editRef.current) return;
        if (!state.code) return;

        const deepest = findElementAtPoint(e.clientX, e.clientY);
        if (!deepest) return;
        const deepestId = deepest.getAttribute('data-element-id');
        if (!deepestId) return;

        // Second double-click on an already-active element's text enters inline edit
        // (including mixed-content non-leaf containers).
        const textHit = textNodeAtPoint(e.clientX, e.clientY, e.currentTarget as HTMLElement);
        if (textHit) {
            const textParentId = textHit.parentElement?.getAttribute('data-element-id');
            if (textParentId === deepestId && deepestId === activeElementId) {
                startInlineEdit(e, deepestId);
                return;
            }
        }

        const chain = getAncestorChain(elementTree, deepestId);
        if (chain.length === 0) return;

        const enterIdx = enteredContainerId ? chain.indexOf(enteredContainerId) : -1;
        const scopedTarget = enterIdx >= 0 ? (chain[enterIdx + 1] ?? chain[enterIdx]) : chain[0];
        const node = getTreeNode(elementTree, scopedTarget);
        const isLeaf = !!node && node.children.length === 0;

        if (scopedTarget !== activeElementId || !isLeaf) {
            e.stopPropagation();
            e.preventDefault();
            window.getSelection()?.removeAllRanges();
            if (!isActive) setActiveStateId(state.id);
            setEnteredContainerId(scopedTarget);
            const targetIdx = chain.indexOf(scopedTarget);
            const deeper = chain[targetIdx + 1];
            const newTarget = deeper ?? scopedTarget;
            if (e.shiftKey) {
                const next = selectedElementIds.filter(id => id !== scopedTarget);
                next.push(newTarget);
                setSelectedElementIds(next);
                setActiveElementId(newTarget);
            } else {
                setActiveElementId(newTarget);
            }
            return;
        }

        startInlineEdit(e, deepestId);
    };

    const startInlineEdit = (e: React.MouseEvent, elementId: string) => {
        if (!state.code) return;
        const shield = (e.currentTarget as HTMLElement);
        const textNode = textNodeAtPoint(e.clientX, e.clientY, shield);
        if (!textNode) return;
        runInlineEdit(textNode, elementId, e);
    };

    const firstEditableTextNode = (elementId: string): Text | null => {
        const frame = getDomFrame();
        const host = frame.queryRoot;
        if (!host) return null;
        const elementHost = (host as ParentNode).querySelector(`[data-element-id="${elementId}"]`);
        if (!elementHost) return null;
        const walker = frame.doc.createTreeWalker(elementHost, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.nodeValue && n.nodeValue.trim().length > 0)
                ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
        });
        return (walker.nextNode() as Text | null) ?? null;
    };

    // Programmatic inline edit entry; returns false if the element isn't painted yet.
    const triggerInlineEditForElement = (elementId: string): boolean => {
        const textNode = firstEditableTextNode(elementId);
        if (!textNode) return false;
        runInlineEdit(textNode, elementId);
        return true;
    };

    const runInlineEdit = (
        textNode: Text,
        elementId: string,
        ev?: { stopPropagation: () => void; preventDefault: () => void },
    ) => {
        if (!state.code) return;
        // Guard against re-entry from programmatic triggers so an active edit's
        // wrapper and listeners are never stranded.
        if (editRef.current) return;
        const frame = getDomFrame();
        const host = frame.queryRoot;
        if (!host) return;
        // Scope the walker to the clicked element's subtree so <style> text and
        // sibling text nodes don't shift `domIndex` relative to `occurrences`.
        const elementHost = (host as ParentNode).querySelector(`[data-element-id="${elementId}"]`);
        if (!elementHost) return;
        const walker = frame.doc.createTreeWalker(elementHost, NodeFilter.SHOW_TEXT, {
            acceptNode: (n) => (n.nodeValue && n.nodeValue.trim().length > 0)
                ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
        });
        let domIndex = -1;
        let i = 0;
        const domTexts = new Set<string>();
        let cur: Node | null;
        while ((cur = walker.nextNode())) {
            domTexts.add((cur.nodeValue ?? '').trim());
            if (cur === textNode) { domIndex = i; }
            i++;
        }
        if (domIndex < 0) return;

        // Trim both sides: JSX `o.text` only strips newline-adjacent whitespace.
        const findFn = framework === 'vue' ? vueFindTextOccurrencesInSubtree : findTextOccurrencesInSubtree;
        const occurrences = findFn(state.code, elementId, state.id)
            .filter(o => domTexts.has(o.text.trim()));
        const target = occurrences[domIndex];
        if (!target) return;

        ev?.stopPropagation();
        ev?.preventDefault();

        const parent = textNode.parentElement;
        if (!parent) return;
        const editDoc = parent.ownerDocument ?? document;
        const editWin = editDoc.defaultView ?? window;
        // Preserve any pre-existing contenteditable attribute on user components.
        const priorContentEditable = parent.getAttribute('contenteditable');
        const originalText = textNode.nodeValue ?? '';
        const frozenCode = state.code;
        let cancelled = false;

        // Split off template indentation so editing only replaces visible text.
        const trimmedText = originalText.replace(/^\s+/, '').replace(/\s+$/, '');
        const trimmedStart = trimmedText.length > 0 ? originalText.indexOf(trimmedText) : 0;
        const trimmedEnd = trimmedStart + trimmedText.length;
        const leadingWS = originalText.slice(0, trimmedStart);
        const trailingWS = originalText.slice(trimmedEnd);

        // Anchor on surrounding element siblings: contenteditable often detaches
        // and recreates text nodes when typing over a selection, while element
        // siblings remain stable for reading the edited range on blur.
        let prevElSibling: Node | null = textNode.previousSibling;
        while (prevElSibling && prevElSibling.nodeType !== Node.ELEMENT_NODE) {
            prevElSibling = prevElSibling.previousSibling;
        }
        let nextElSibling: Node | null = textNode.nextSibling;
        while (nextElSibling && nextElSibling.nodeType !== Node.ELEMENT_NODE) {
            nextElSibling = nextElSibling.nextSibling;
        }

        // Key the inline-edit outline off `data-sc-editing` on `parent` rather than
        // bare `contenteditable` (which user components may set).
        parent.setAttribute('data-sc-editing', 'true');
        const restoreParentAttrs = () => {
            parent.removeAttribute('data-sc-editing');
            if (priorContentEditable === null) {
                parent.removeAttribute('contenteditable');
            } else {
                parent.setAttribute('contenteditable', priorContentEditable);
            }
        };

        // WebKit refuses to focus `<button contenteditable>` (fires a spurious blur).
        // Check `activeElement === el` before attaching blur listeners (blur doesn't bubble).
        const focusLanded = (el: Element): boolean => editDoc.activeElement === el;

        parent.setAttribute('contenteditable', 'true');
        parent.focus();

        let editHost: HTMLElement = parent;
        let wrapper: HTMLSpanElement | null = null;
        let editText: Text = textNode;

        if (!focusLanded(parent)) {
            // `parent` cannot host editing. Leave the framework-owned text node in
            // place (emptied) and render a throwaway span beside it so React/Vue
            // commit-phase `insertBefore`/`removeChild` won't throw.
            if (priorContentEditable === null) {
                parent.removeAttribute('contenteditable');
            } else {
                parent.setAttribute('contenteditable', priorContentEditable);
            }
            wrapper = editDoc.createElement('span');
            wrapper.setAttribute('data-sc-edit-host', 'true');
            wrapper.setAttribute('contenteditable', 'true');
            wrapper.spellcheck = false;
            for (const [prop, value] of Object.entries(EDIT_HOST_STYLE)) {
                wrapper.style.setProperty(prop, value, 'important');
            }
            editText = editDoc.createTextNode(originalText);
            wrapper.appendChild(editText);
            parent.insertBefore(wrapper, textNode.nextSibling);
            textNode.nodeValue = '';
            wrapper.focus();
            if (!focusLanded(wrapper)) {
                // Bail out cleanly without setting `editingElementId` (which hides the click shield).
                wrapper.remove();
                textNode.nodeValue = originalText;
                parent.removeAttribute('data-sc-editing');
                return;
            }
            editHost = wrapper;
        }

        const unwrap = (finalText: string) => {
            if (!wrapper) return;
            wrapper.remove();
            wrapper = null;
            if (textNode.isConnected) textNode.nodeValue = finalText;
        };

        const readEditedText = (): string => {
            if (wrapper) return wrapper.textContent ?? '';
            let text = '';
            let cur: Node | null = prevElSibling ? prevElSibling.nextSibling : parent.firstChild;
            while (cur && cur !== nextElSibling) {
                if (cur.nodeType === Node.TEXT_NODE) text += cur.nodeValue ?? '';
                cur = cur.nextSibling;
            }
            return text;
        };

        const onKeyDown = (ke: KeyboardEvent) => {
            if (ke.key === 'Enter' && !ke.shiftKey) {
                ke.preventDefault();
                editHost.blur();
            } else if (ke.key === 'Escape') {
                ke.preventDefault();
                cancelled = true;
                if (!wrapper && textNode.isConnected) textNode.nodeValue = originalText;
                editHost.blur();
            } else if (ke.key === ' ') {
                ke.preventDefault();
                ke.stopPropagation();
                editDoc.execCommand('insertText', false, ' ');
            } else {
                ke.stopPropagation();
            }
        };
        const onBlur = () => {
            cleanup();
            const fullNew = readEditedText();
            let newText = fullNew;
            if (leadingWS.length > 0 && newText.startsWith(leadingWS)) {
                newText = newText.slice(leadingWS.length);
            }
            if (trailingWS.length > 0 && newText.endsWith(trailingWS)) {
                newText = newText.slice(0, newText.length - trailingWS.length);
            }
            // WebKit contenteditable inserts U+00A0 for trailing typed spaces.
            // Normalize back to regular spaces unless the source already had nbsp.
            if (!trimmedText.includes('\u00A0')) {
                newText = newText.replace(/\u00A0/g, ' ');
            }
            const commit = !cancelled && newText !== trimmedText;
            // Restore framework-owned DOM before React/Vue can re-render.
            unwrap(commit ? leadingWS + newText + trailingWS : originalText);
            restoreParentAttrs();
            editRef.current = null;
            setEditingElementId(null);
            if (!commit) return;
            const updateFn = framework === 'vue' ? vueUpdateTextOccurrence : updateTextOccurrence;
            const newCode = updateFn(frozenCode, target.start, target.end, newText, target.kind);
            if (newCode) {
                updateStateCode(state.id, newCode);
            } else if (textNode.isConnected) {
                textNode.nodeValue = originalText;
            }
        };
        const cleanup = () => {
            editHost.removeEventListener('keydown', onKeyDown);
            editHost.removeEventListener('blur', onBlur);
        };

        const range = editDoc.createRange();
        if (trimmedText.length > 0) {
            range.setStart(editText, trimmedStart);
            range.setEnd(editText, trimmedEnd);
        } else {
            range.selectNodeContents(editText);
        }
        const sel = editWin.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);

        // `blur` doesn't bubble, so bind directly to `editHost`.
        editHost.addEventListener('keydown', onKeyDown);
        editHost.addEventListener('blur', onBlur);

        editRef.current = {
            textNode, parent, target, originalText, elementId, cancelled, cleanup,
            abort: () => { unwrap(originalText); restoreParentAttrs(); },
        };
        setActiveElementId(elementId);
        setEditingElementId(elementId);
    };

    // Discard any in-flight inline edit on unmount so `editingElementId` and
    // any wrapper span aren't left behind.
    useEffect(() => () => {
        const edit = editRef.current;
        if (!edit) return;
        edit.cleanup();
        edit.abort();
        editRef.current = null;
        setEditingElementId(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Poll until a just-dropped Text-tool element is painted, then enter inline edit.
    useEffect(() => {
        if (!pendingTextEditPid || !state.code) return;
        let cancelled = false;
        let tries = 0;
        const attempt = () => {
            if (cancelled) return;
            const elementId = astGetElementIdForPid(state.code!, pendingTextEditPid, state.id);
            if (elementId && triggerInlineEditForElement(elementId)) {
                setPendingTextEditPid(null);
                return;
            }
            if (tries++ < 30) {
                requestAnimationFrame(attempt);
            } else {
                setPendingTextEditPid(null);
            }
        };
        requestAnimationFrame(attempt);
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingTextEditPid, state.code]);

    // Poll until a just-dropped Div-tool element appears in `state.code`, then select it.
    useEffect(() => {
        if (!pendingSelectPid || !state.code) return;
        let cancelled = false;
        let tries = 0;
        const attempt = () => {
            if (cancelled) return;
            const elementId = astGetElementIdForPid(state.code!, pendingSelectPid, state.id);
            if (elementId) {
                setActiveElementId(elementId);
                setSelectedElementIds([elementId]);
                setPendingSelectPid(null);
                return;
            }
            if (tries++ < 30) {
                requestAnimationFrame(attempt);
            } else {
                setPendingSelectPid(null);
            }
        };
        requestAnimationFrame(attempt);
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingSelectPid, state.code]);

    const DRAG_MARKER = 'data-dragging';
    const DRAG_THRESHOLD = 5;
    const HOVER_TO_DESCEND_MS = 500;

    const finishDrag = (commit: boolean) => {
        const ctx = dragRef.current;
        if (!ctx) return;
        window.removeEventListener('pointermove', ctx.onMove);
        window.removeEventListener('pointerup', ctx.onUp);
        window.removeEventListener('keydown', ctx.onKey);
        window.removeEventListener('keyup', ctx.onKey);
        if (ctx.captureTarget && ctx.pointerId != null) {
            try { ctx.captureTarget.releasePointerCapture(ctx.pointerId); } catch { /* no-op */ }
        }
        if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
        if (ctx.hoverTimer != null) clearTimeout(ctx.hoverTimer);
        const wasActive = ctx.phase === 'active';
        const target = ctx.lastTarget;
        const sourceId = ctx.sourceId;
        const sourcePid = ctx.sourcePid;
        const sourceSize = ctx.sourceSize;
        const mode = ctx.mode;
        const crossFrameId = ctx.crossTargetFrameId;
        const multiSelection = ctx.multiSelection;
        const isMulti = multiSelection.length > 1;
        dragRef.current = null;
        setDropIndicator(null);
        setDescentCandidate(null);
        setCanvasDropPreview(null);
        // Clear `previewCode` here because copy-to-other-frame / copy-to-canvas
        // never mutates this frame's `state.code` and would leave the source dimmed.
        setPreviewCode(null);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        if (crossFrameId && crossFrameId !== state.id) {
            const prev = getStateFrame(crossFrameId);
            prev?.setIndicator(null);
        }

        if (commit && wasActive && target && state.code) {
            const code = state.code;

            if (target.kind === 'canvas') {
                // Pin the new frame to the source's measured rect so auto-fit converges
                // on the preview size instead of the 240px fallback.
                if (isMulti) {
                    const sources = multiSelection.map(m => ({
                        elementId: m.id,
                        x: target.x + m.offsetX,
                        y: target.y + m.offsetY,
                        size: m.size,
                    }));
                    const newIds = createFramesFromElements(state.id, sources, mode);
                    if (newIds && newIds.length > 0) {
                        suppressClickRef.current = true;
                        setSelectedElementIds([]);
                        return;
                    }
                    setPreviewCode(null);
                    return;
                }
                const newId = createFrameFromElement(state.id, sourceId, target.x, target.y, mode, sourceSize);
                if (newId) {
                    suppressClickRef.current = true;
                    setSelectedElementIds([]);
                    return;
                }
                setPreviewCode(null);
                return;
            }

            const isCrossFrame = target.frameId !== state.id;

            if (isCrossFrame) {
                const targetFrame = getStateFrame(target.frameId);
                if (!targetFrame) { setPreviewCode(null); return; }
                const targetCode = targetFrame.getCode();
                const isReplaceEmpty = target.replaceEmpty === true;
                if (!isReplaceEmpty && !targetCode) { setPreviewCode(null); return; }

                // Order ids by document index in the source frame so the
                // resulting target sequence matches visual / source order.
                const idxOf = (id: string): number => {
                    const m = /-el-(\d+)$/.exec(id);
                    return m ? Number(m[1]) : -1;
                };
                const orderedIds = isMulti
                    ? [...multiSelection.map(m => m.id)].sort((a, b) => idxOf(a) - idxOf(b))
                    : [sourceId];
                const orderedPids = orderedIds.map(id => astGetPidForElementId(code, id, state.id));

                const snippets: string[] = [];
                for (const id of orderedIds) {
                    const snip = astGetElementSource(code, id, state.id);
                    if (!snip) { setPreviewCode(null); return; }
                    snippets.push(snip);
                }

                if (mode === 'copy') {
                    const newTargetCode = isReplaceEmpty
                        ? snippets.map(s => astPrepareFreshFrameCode(s, { preservePids: false })).join('\n')
                        : isMulti
                            ? astInsertSnippetsAtPosition(
                                targetCode, target.targetId, target.position, snippets, target.frameId,
                              )
                            : astInsertSnippetAtPosition(
                                targetCode, target.targetId, target.position, snippets[0], target.frameId,
                              );
                    if (!newTargetCode) { setPreviewCode(null); return; }
                    targetFrame.suppressNextClick();
                    suppressClickRef.current = true;
                    // React stored source must stay single-root (Fragment-wrapped);
                    // `wrapMultiRootJsx` no-ops on a single root.
                    updateStateCode(target.frameId, isVue ? newTargetCode : wrapMultiRootJsx(newTargetCode));
                    setPreviewCode(null);
                    return;
                }

                const newSourceCode = isMulti
                    ? astRemoveElements(code, orderedIds, state.id)
                    : astRemoveElement(code, sourceId, state.id);
                if (newSourceCode == null) { setPreviewCode(null); return; }
                const newTargetCode = isReplaceEmpty
                    ? snippets.map(s => astPrepareFreshFrameCode(s, { preservePids: true })).join('\n')
                    : isMulti
                        ? astInsertSnippetsAtPosition(
                            targetCode, target.targetId, target.position, snippets, target.frameId,
                            { preservePids: true },
                          )
                        : astInsertSnippetAtPosition(
                            targetCode, target.targetId, target.position, snippets[0], target.frameId,
                            { preservePids: true },
                          );
                if (!newTargetCode) { setPreviewCode(null); return; }

                targetFrame.suppressNextClick();
                suppressClickRef.current = true;
                // Atomic two-frame write (source removal + target insert); wrap
                // multi-root React targets in a Fragment.
                updateTwoStateCodes(state.id, newSourceCode, target.frameId, isVue ? newTargetCode : wrapMultiRootJsx(newTargetCode));

                if (isMulti) {
                    setActiveStateId(target.frameId);
                    const newIds: string[] = [];
                    for (const pid of orderedPids) {
                        if (!pid) continue;
                        const newId = astGetElementIdForPid(newTargetCode, pid, target.frameId);
                        if (newId) newIds.push(newId);
                    }
                    setSelectedElementIds(newIds);
                } else if (sourcePid) {
                    setActiveStateId(target.frameId);
                    const newId = astGetElementIdForPid(newTargetCode, sourcePid, target.frameId);
                    setSelectedElementIds(newId ? [newId] : []);
                }
                return;
            }

            // --- Same-frame branch ---
            if (mode === 'copy') {
                if (isMulti) {
                    const idxOf = (id: string): number => {
                        const m = /-el-(\d+)$/.exec(id);
                        return m ? Number(m[1]) : -1;
                    };
                    const orderedIds = [...multiSelection.map(m => m.id)]
                        .sort((a, b) => idxOf(a) - idxOf(b));
                    const snippets: string[] = [];
                    for (const id of orderedIds) {
                        const snip = astGetElementSource(code, id, state.id);
                        if (!snip) { setPreviewCode(null); return; }
                        snippets.push(snip);
                    }
                    const inserted = astInsertSnippetsAtPosition(
                        code, target.targetId, target.position, snippets, state.id,
                    );
                    if (!inserted) { setPreviewCode(null); return; }
                    suppressClickRef.current = true;
                    updateStateCode(state.id, inserted);
                    return;
                }
                const snippet = astGetElementSource(code, sourceId, state.id);
                if (!snippet) { setPreviewCode(null); return; }
                const inserted = astInsertSnippetAtPosition(
                    code, target.targetId, target.position, snippet, state.id,
                );
                if (!inserted) { setPreviewCode(null); return; }
                suppressClickRef.current = true;
                updateStateCode(state.id, inserted);
                return;
            }

            if (selectedElementIds.length > 1 && selectedElementIds.includes(sourceId)) {
                const result = astMoveElements(code, selectedElementIds, target.targetId, target.position, state.id);
                if (result) {
                    suppressClickRef.current = true;
                    setSelectedElementIds(result.selectedIds);
                    updateStateCode(state.id, result.code);
                    return;
                }
                setPreviewCode(null);
                return;
            }

            const moved = astMoveElement(code, sourceId, target.targetId, target.position, state.id);
            if (moved) {
                suppressClickRef.current = true;
                if (selectedElementIds.length > 0) {
                    const remapped: string[] = [];
                    for (const oldId of selectedElementIds) {
                        const pid = astGetPidForElementId(code, oldId, state.id);
                        if (!pid) continue;
                        const newId = astGetElementIdForPid(moved, pid, state.id);
                        if (newId) remapped.push(newId);
                    }
                    const changed = remapped.length !== selectedElementIds.length
                        || remapped.some((id, i) => id !== selectedElementIds[i]);
                    if (changed) setSelectedElementIds(remapped);
                }
                updateStateCode(state.id, moved);
                return;
            }
        }
        setPreviewCode(null);
    };

    const resolveDropSlot = (
        clientX: number,
        clientY: number,
    ): {
        targetId: string;
        position: 'before' | 'after' | 'inside';
        indicatorRect: { left: number; top: number; width: number; height: number };
        axis: 'vertical' | 'horizontal';
        descentCandidateId: string | null;
        descentCandidateRect: { left: number; top: number; width: number; height: number } | null;
    } | null => {
        const ctx = dragRef.current;
        if (!ctx) return null;
        const frame = getDomFrame();
        const container = (useIframe && iframeHandle)
            ? (iframeHandle.innerDocument.body as HTMLElement)
            : frameRef.current;
        if (!container) return null;
        const { x: localX, y: localY } = frame.toLocal(clientX, clientY);
        const cx = (useIframe && iframeHandle) ? localX : clientX;
        const cy = (useIframe && iframeHandle) ? localY : clientY;

        const elementsAtPoint = (useIframe && iframeHandle)
            ? iframeHandle.innerDocument.elementsFromPoint(localX, localY)
            : document.elementsFromPoint(clientX, clientY);
        let hit: HTMLElement | null = null;
        for (const el of elementsAtPoint) {
            if (!container.contains(el)) continue;
            const withId = (el as HTMLElement).closest('[data-element-id]') as HTMLElement | null;
            if (!withId || !container.contains(withId)) continue;
            if (withId.closest(`[${DRAG_MARKER}="true"]`)) continue;
            hit = withId;
            break;
        }
        let naturalContainer: HTMLElement | null = null;
        if (hit) {
            let candidate: HTMLElement | null = hit;
            while (candidate && container.contains(candidate)) {
                if (candidate.querySelector('[data-element-id]')) {
                    naturalContainer = candidate;
                    break;
                }
                const parent = candidate.parentElement;
                if (!parent) break;
                const nextUp = parent.closest('[data-element-id]') as HTMLElement | null;
                if (!nextUp || nextUp === candidate || !container.contains(nextUp)) break;
                candidate = nextUp;
            }
        }

        let descendedContainer: HTMLElement | null = null;
        if (ctx.descendedContainerId) {
            const el = container.querySelector(
                `[data-element-id="${ctx.descendedContainerId}"]`
            ) as HTMLElement | null;
            if (el) {
                const r = el.getBoundingClientRect();
                if (cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom) {
                    descendedContainer = el;
                } else {
                    ctx.descendedContainerId = null;
                }
            } else {
                ctx.descendedContainerId = null;
            }
        }

        let stickyContainer: HTMLElement | null = null;
        if (!descendedContainer && ctx.sourceParentId) {
            const parentEl = container.querySelector(
                `[data-element-id="${ctx.sourceParentId}"]`
            ) as HTMLElement | null;
            if (parentEl) {
                const pr = parentEl.getBoundingClientRect();
                if (cx >= pr.left && cx <= pr.right && cy >= pr.top && cy <= pr.bottom) {
                    stickyContainer = parentEl;
                }
            }
        }

        const containerEl: HTMLElement | null = descendedContainer ?? stickyContainer ?? naturalContainer;
        if (!containerEl) return null;

        const containerId = containerEl.getAttribute('data-element-id');
        if (!containerId) return null;

        let descentCandidateId: string | null = null;
        let descentCandidateRect: { left: number; top: number; width: number; height: number } | null = null;
        if (naturalContainer && naturalContainer !== containerEl) {
            const candId = naturalContainer.getAttribute('data-element-id');
            if (candId && candId !== containerId) {
                descentCandidateId = candId;
                descentCandidateRect = computeIndicatorRect(naturalContainer, container, 'inside', 'vertical');
            }
        }

        const containerNode = getTreeNode(elementTree, containerId);
        const astChildren = containerNode?.children ?? [];
        const childEls: HTMLElement[] = [];
        for (const child of astChildren) {
            const el = container.querySelector(
                `[data-element-id="${child.id}"]`
            ) as HTMLElement | null;
            if (!el) continue;
            if (el.hasAttribute(DRAG_MARKER) || el.querySelector(`[${DRAG_MARKER}="true"]`)) continue;
            childEls.push(el);
        }

        if (childEls.length === 0) {
            return {
                targetId: containerId,
                position: 'inside',
                indicatorRect: computeIndicatorRect(containerEl, container, 'inside', 'vertical'),
                axis: 'vertical',
                descentCandidateId,
                descentCandidateRect,
            };
        }

        const axis: 'vertical' | 'horizontal' = detectParentAxis(childEls[0]);
        const containerRect = containerEl.getBoundingClientRect();

        type Slot = { targetId: string; position: 'before' | 'after'; coord: number };
        const slots: Slot[] = [];
        for (let i = 0; i < childEls.length; i++) {
            const childEl = childEls[i];
            const id = childEl.getAttribute('data-element-id');
            if (!id) continue;
            const r = childEl.getBoundingClientRect();
            const prev = i > 0 ? childEls[i - 1].getBoundingClientRect() : null;
            const beforeCoord = axis === 'vertical'
                ? (prev ? (prev.bottom + r.top) / 2 : (containerRect.top + r.top) / 2)
                : (prev ? (prev.right + r.left) / 2 : (containerRect.left + r.left) / 2);
            slots.push({ targetId: id, position: 'before', coord: beforeCoord });
            if (i === childEls.length - 1) {
                const afterCoord = axis === 'vertical'
                    ? (r.bottom + containerRect.bottom) / 2
                    : (r.right + containerRect.right) / 2;
                slots.push({ targetId: id, position: 'after', coord: afterCoord });
            }
        }

        if (slots.length === 0) return null;

        const cursorCoord = axis === 'vertical' ? cy : cx;
        let best = slots[0];
        let bestDist = Math.abs(cursorCoord - best.coord);
        for (let i = 1; i < slots.length; i++) {
            const d = Math.abs(cursorCoord - slots[i].coord);
            if (d < bestDist) { best = slots[i]; bestDist = d; }
        }

        const targetEl = container.querySelector(
            `[data-element-id="${best.targetId}"]`
        ) as HTMLElement | null;
        if (!targetEl) return null;
        return {
            targetId: best.targetId,
            position: best.position,
            indicatorRect: computeIndicatorRect(targetEl, container, best.position, axis),
            axis,
            descentCandidateId,
            descentCandidateRect,
        };
    };

    const clearHoverDescent = () => {
        const ctx = dragRef.current;
        if (ctx) {
            if (ctx.hoverTimer != null) {
                clearTimeout(ctx.hoverTimer);
                ctx.hoverTimer = null;
            }
            ctx.hoverCandidateId = null;
        }
        setDescentCandidate(null);
    };

    const resolveExternalDropSlot = useCallback((
        clientX: number,
        clientY: number,
    ): {
        kind: 'normal' | 'replace-empty';
        targetId: string;
        position: 'before' | 'after' | 'inside';
        indicatorRect: { left: number; top: number; width: number; height: number };
        axis: 'vertical' | 'horizontal';
    } | null => {
        // Empty frame: no iframe is mounted, so the drop replaces the frame's content.
        if (!state.code || !state.code.trim()) {
            const wrapper = frameRef.current;
            if (!wrapper) return null;
            return {
                kind: 'replace-empty',
                targetId: state.id,
                position: 'inside',
                indicatorRect: { left: 0, top: 0, width: wrapper.offsetWidth, height: wrapper.offsetHeight },
                axis: 'vertical',
            };
        }

        const container = (useIframe && iframeHandle)
            ? (iframeHandle.innerDocument.body as HTMLElement)
            : frameRef.current;
        if (!container) return null;
        const localCoords = (useIframe && iframeHandle)
            ? toFrameLocalCoords(iframeHandle.iframe, clientX, clientY)
            : { x: clientX, y: clientY };
        const cx = localCoords.x;
        const cy = localCoords.y;

        const elementsAtPoint = (useIframe && iframeHandle)
            ? iframeHandle.innerDocument.elementsFromPoint(cx, cy)
            : document.elementsFromPoint(clientX, clientY);
        let hit: HTMLElement | null = null;
        for (const el of elementsAtPoint) {
            if (!container.contains(el)) continue;
            const withId = (el as HTMLElement).closest('[data-element-id]') as HTMLElement | null;
            if (!withId || !container.contains(withId)) continue;
            hit = withId;
            break;
        }
        let naturalContainer: HTMLElement | null = null;
        if (hit) {
            let candidate: HTMLElement | null = hit;
            while (candidate && container.contains(candidate)) {
                if (candidate.querySelector('[data-element-id]')) {
                    naturalContainer = candidate;
                    break;
                }
                const parent = candidate.parentElement;
                if (!parent) break;
                const nextUp = parent.closest('[data-element-id]') as HTMLElement | null;
                if (!nextUp || nextUp === candidate || !container.contains(nextUp)) break;
                candidate = nextUp;
            }
        }
        if (!naturalContainer) {
            // If we hit a top-level leaf root, use it directly instead of falling back to the first root.
            if (hit) {
                const hitId = hit.getAttribute('data-element-id');
                if (hitId && elementTree.some(n => n.id === hitId)) {
                    naturalContainer = hit;
                }
            }
            if (!naturalContainer) {
                const rootId = elementTree[0]?.id;
                if (!rootId) return null;
                const rootEl = container.querySelector(`[data-element-id="${rootId}"]`) as HTMLElement | null;
                if (!rootEl) return null;
                naturalContainer = rootEl;
            }
        }

        const containerEl = naturalContainer;
        const containerId = containerEl.getAttribute('data-element-id');
        if (!containerId) return null;

        const containerNode = getTreeNode(elementTree, containerId);
        const astChildren = containerNode?.children ?? [];
        const childEls: HTMLElement[] = [];
        for (const child of astChildren) {
            const el = container.querySelector(`[data-element-id="${child.id}"]`) as HTMLElement | null;
            if (!el) continue;
            childEls.push(el);
        }

        if (childEls.length === 0) {
            // A top-level root with text/untagged content (e.g. a lone `<Button>`) takes
            // drops as a sibling (before/after); an empty container takes drops `'inside'`.
            const isTopLevelRoot = elementTree.some(n => n.id === containerId);
            const hasContent = !!containerEl.textContent?.trim() || containerEl.children.length > 0;
            if (isTopLevelRoot && hasContent) {
                const r = containerEl.getBoundingClientRect();
                const siblingAxis = detectParentAxis(containerEl);
                const mid = siblingAxis === 'vertical' ? (r.top + r.bottom) / 2 : (r.left + r.right) / 2;
                const cursor = siblingAxis === 'vertical' ? cy : cx;
                const position: 'before' | 'after' = cursor < mid ? 'before' : 'after';
                return {
                    kind: 'normal',
                    targetId: containerId,
                    position,
                    indicatorRect: computeIndicatorRect(containerEl, container, position, siblingAxis),
                    axis: siblingAxis,
                };
            }
            return {
                kind: 'normal',
                targetId: containerId,
                position: 'inside',
                indicatorRect: computeIndicatorRect(containerEl, container, 'inside', 'vertical'),
                axis: 'vertical',
            };
        }

        const axis: 'vertical' | 'horizontal' = detectParentAxis(childEls[0]);
        const containerRect = containerEl.getBoundingClientRect();

        type Slot = { targetId: string; position: 'before' | 'after'; coord: number };
        const slots: Slot[] = [];
        for (let i = 0; i < childEls.length; i++) {
            const childEl = childEls[i];
            const id = childEl.getAttribute('data-element-id');
            if (!id) continue;
            const r = childEl.getBoundingClientRect();
            const prev = i > 0 ? childEls[i - 1].getBoundingClientRect() : null;
            const beforeCoord = axis === 'vertical'
                ? (prev ? (prev.bottom + r.top) / 2 : (containerRect.top + r.top) / 2)
                : (prev ? (prev.right + r.left) / 2 : (containerRect.left + r.left) / 2);
            slots.push({ targetId: id, position: 'before', coord: beforeCoord });
            if (i === childEls.length - 1) {
                const afterCoord = axis === 'vertical'
                    ? (r.bottom + containerRect.bottom) / 2
                    : (r.right + containerRect.right) / 2;
                slots.push({ targetId: id, position: 'after', coord: afterCoord });
            }
        }
        if (slots.length === 0) return null;

        const cursorCoord = axis === 'vertical' ? cy : cx;
        let best = slots[0];
        let bestDist = Math.abs(cursorCoord - best.coord);
        for (let i = 1; i < slots.length; i++) {
            const d = Math.abs(cursorCoord - slots[i].coord);
            if (d < bestDist) { best = slots[i]; bestDist = d; }
        }
        const targetEl = container.querySelector(`[data-element-id="${best.targetId}"]`) as HTMLElement | null;
        if (!targetEl) return null;
        return {
            kind: 'normal',
            targetId: best.targetId,
            position: best.position,
            indicatorRect: computeIndicatorRect(targetEl, container, best.position, axis),
            axis,
        };
    }, [useIframe, iframeHandle, elementTree, state.code, state.id]);

    const processDragMove = (clientX: number, clientY: number) => {
        const ctx = dragRef.current;
        if (!ctx || ctx.phase !== 'active') return;

        const cursorFrame = findStateFrameAtPoint(clientX, clientY);

        if (ctx.crossTargetFrameId
            && (!cursorFrame || cursorFrame.stateId !== ctx.crossTargetFrameId)) {
            const prev = getStateFrame(ctx.crossTargetFrameId);
            prev?.setIndicator(null);
            ctx.crossTargetFrameId = null;
        }

        if (!cursorFrame) {
            setDropIndicator(null);
            clearHoverDescent();
            const canvasPt = clientToCanvas
                ? clientToCanvas(clientX, clientY)
                : { x: clientX, y: clientY };
            const dropX = canvasPt.x - ctx.grabOffsetX;
            const dropY = canvasPt.y - ctx.grabOffsetY;
            ctx.lastTarget = { kind: 'canvas', x: dropX, y: dropY };
            setCanvasDropPreview({
                x: dropX,
                y: dropY,
                width: ctx.sourceSize.width,
                height: ctx.sourceSize.height,
                code: ctx.sourceSnippet,
            });
            document.body.style.cursor = ctx.mode === 'copy' ? 'copy' : 'grabbing';
            return;
        }

        setCanvasDropPreview(null);

        if (cursorFrame.stateId !== state.id) {
            setDropIndicator(null);
            clearHoverDescent();

            const slot = cursorFrame.resolveExternalDropSlot
                ? cursorFrame.resolveExternalDropSlot(clientX, clientY)
                : null;
            if (!slot) {
                ctx.lastTarget = null;
                return;
            }
            ctx.lastTarget = {
                kind: 'frame',
                frameId: cursorFrame.stateId,
                targetId: slot.targetId,
                position: slot.position,
                replaceEmpty: slot.kind === 'replace-empty',
            };
            ctx.crossTargetFrameId = cursorFrame.stateId;
            cursorFrame.setIndicator({
                rect: slot.indicatorRect,
                position: slot.position,
                valid: true,
                axis: slot.axis,
            });
            document.body.style.cursor = ctx.mode === 'copy' ? 'copy' : '';
            return;
        }

        document.body.style.cursor = ctx.mode === 'copy' ? 'copy' : '';
        const slot = resolveDropSlot(clientX, clientY);
        if (!slot) {
            ctx.lastTarget = null;
            setDropIndicator(null);
            clearHoverDescent();
            return;
        }
        ctx.lastTarget = { kind: 'frame', frameId: state.id, targetId: slot.targetId, position: slot.position };
        setDropIndicator(prev => {
            if (prev
                && prev.position === slot.position
                && prev.axis === slot.axis
                && prev.rect.left === slot.indicatorRect.left
                && prev.rect.top === slot.indicatorRect.top
                && prev.rect.width === slot.indicatorRect.width
                && prev.rect.height === slot.indicatorRect.height) {
                return prev;
            }
            return { rect: slot.indicatorRect, position: slot.position, valid: true, axis: slot.axis };
        });

        if (slot.descentCandidateId && slot.descentCandidateRect) {
            if (ctx.hoverCandidateId !== slot.descentCandidateId) {
                if (ctx.hoverTimer != null) clearTimeout(ctx.hoverTimer);
                ctx.hoverCandidateId = slot.descentCandidateId;
                ctx.hoverTimer = window.setTimeout(() => {
                    const cur = dragRef.current;
                    if (!cur || cur.hoverCandidateId == null) return;
                    cur.descendedContainerId = cur.hoverCandidateId;
                    cur.hoverCandidateId = null;
                    cur.hoverTimer = null;
                    setDescentCandidate(null);
                    processDragMove(cur.lastX, cur.lastY);
                }, HOVER_TO_DESCEND_MS);
            }
            const r = slot.descentCandidateRect;
            setDescentCandidate(prev => {
                if (prev
                    && prev.left === r.left
                    && prev.top === r.top
                    && prev.width === r.width
                    && prev.height === r.height) {
                    return prev;
                }
                return r;
            });
        } else {
            clearHoverDescent();
        }
    };

    const handleFramePointerDown = (e: React.PointerEvent) => {
        if (isViewerMode) return;
        if (placementSnippet) return;
        if (isEditingThisFrame) return;
        if (e.button !== 0) return;
        // Runs before the `state.code` guard so empty frames can still be moved.
        if (!isEntered) { onFrameMoveStart?.(e); return; }
        if (!state.code) return;
        const elementWithId = findElementAtPoint(e.clientX, e.clientY);
        if (!elementWithId) {
            onEmptyPointerDown?.(e);
            return;
        }
        const deepestId = elementWithId.getAttribute('data-element-id');
        if (!deepestId) return;

        let sourceId = deepestId;
        if (selectedElementIds.length > 0) {
            const chain = getAncestorChain(elementTree, deepestId);
            for (let i = chain.length - 1; i >= 0; i--) {
                if (selectedElementIds.includes(chain[i])) { sourceId = chain[i]; break; }
            }
        }

        const tree = astGetElementTree(state.code, state.id);
        const rootId = tree[0]?.id;
        if (!rootId) return;
        // State frames ignore root drags; floating elements (where `onEmptyPointerDown`
        // is set) allow dragging their root into another frame or onto the canvas.
        if (sourceId === rootId && !onEmptyPointerDown) return;

        const captureTarget = e.currentTarget as HTMLElement;
        const pointerId = e.pointerId;
        try { captureTarget.setPointerCapture(pointerId); } catch { /* unsupported */ }

        const onMove = (pe: PointerEvent) => {
            const ctx = dragRef.current;
            if (!ctx) return;
            ctx.lastX = pe.clientX;
            ctx.lastY = pe.clientY;
            const newMode: 'move' | 'copy' = pe.altKey ? 'copy' : 'move';
            if (ctx.mode !== newMode) {
                ctx.mode = newMode;
                document.body.style.cursor = newMode === 'copy' ? 'copy' : '';
            }

            if (ctx.phase === 'pending') {
                const dx = pe.clientX - ctx.startX;
                const dy = pe.clientY - ctx.startY;
                if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
                const dimIds = (selectedElementIds.length > 1 && selectedElementIds.includes(ctx.sourceId))
                    ? selectedElementIds
                    : [ctx.sourceId];
                let marked: string | null = state.code || '';
                for (const id of dimIds) {
                    if (!marked) break;
                    const next = astAddMarkerToElement(marked, id, state.id, DRAG_MARKER);
                    if (next) marked = next;
                }
                if (!marked || marked === (state.code || '')) {
                    finishDrag(false);
                    return;
                }
                ctx.phase = 'active';
                document.body.style.userSelect = 'none';
                window.getSelection()?.removeAllRanges();
                setPreviewCode(marked);
            }

            if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
            ctx.rafId = requestAnimationFrame(() => {
                if (!dragRef.current) return;
                dragRef.current.rafId = null;
                processDragMove(dragRef.current.lastX, dragRef.current.lastY);
            });
        };
        const onUp = () => finishDrag(true);
        const onKey = (ke: KeyboardEvent) => {
            if (ke.key === 'Escape' && ke.type === 'keydown') {
                ke.stopPropagation();
                finishDrag(false);
                return;
            }
            if (ke.key === 'Alt' || ke.key === 'AltGraph') {
                const ctx = dragRef.current;
                if (!ctx) return;
                const newMode: 'move' | 'copy' = ke.type === 'keydown' ? 'copy' : 'move';
                if (ctx.mode !== newMode) {
                    ctx.mode = newMode;
                    document.body.style.cursor = newMode === 'copy' ? 'copy' : '';
                }
            }
        };

        const sourceChain = getAncestorChain(elementTree, sourceId);
        const sourceParentId = sourceChain.length >= 2 ? sourceChain[sourceChain.length - 2] : null;
        const sourcePid = state.code ? astGetPidForElementId(state.code, sourceId, state.id) : null;
        // Measure `sourceId` (not `elementWithId`, which may be a descendant of the selected element).
        const sourceContainer = useIframe && iframeHandle
            ? (iframeHandle.innerDocument.body as HTMLElement)
            : frameRef.current;
        const sourceEl = (sourceContainer?.querySelector(
            `[data-element-id="${sourceId}"]`,
        ) as HTMLElement | null) ?? elementWithId;
        const sourceRect = sourceEl.getBoundingClientRect();
        const sourceSize = useIframe
            ? { width: sourceRect.width, height: sourceRect.height }
            : { width: sourceRect.width / canvasScale, height: sourceRect.height / canvasScale };
        const grabLocal = getDomFrame().toLocal(e.clientX, e.clientY);
        const grabOffsetX = useIframe
            ? grabLocal.x - sourceRect.left
            : (grabLocal.x - sourceRect.left) / canvasScale;
        const grabOffsetY = useIframe
            ? grabLocal.y - sourceRect.top
            : (grabLocal.y - sourceRect.top) / canvasScale;
        const sourceSnippet = state.code
            ? astGetElementSource(state.code, sourceId, state.id) ?? ''
            : '';

        // Snapshot topmost selected elements' rects up front for multi-element drops.
        const isMultiDrag = selectedElementIds.length > 1
            && selectedElementIds.includes(sourceId)
            && state.code != null;
        const multiIds = isMultiDrag
            ? astFilterToTopmost(state.code as string, selectedElementIds, state.id)
            : [sourceId];
        const multiSelection = multiIds.map(id => {
            const el = (sourceContainer?.querySelector(
                `[data-element-id="${id}"]`,
            ) as HTMLElement | null);
            const rect = el ? el.getBoundingClientRect() : sourceRect;
            const norm = useIframe
                ? { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
                : {
                    x: rect.left / canvasScale,
                    y: rect.top / canvasScale,
                    w: rect.width / canvasScale,
                    h: rect.height / canvasScale,
                };
            const anchor = useIframe
                ? { x: sourceRect.left, y: sourceRect.top }
                : { x: sourceRect.left / canvasScale, y: sourceRect.top / canvasScale };
            const pid = state.code ? astGetPidForElementId(state.code, id, state.id) : null;
            return {
                id,
                pid,
                offsetX: norm.x - anchor.x,
                offsetY: norm.y - anchor.y,
                size: { width: norm.w, height: norm.h },
            };
        });

        dragRef.current = {
            phase: 'pending',
            sourceId,
            sourcePid,
            sourceParentId,
            sourceSize,
            sourceSnippet,
            multiSelection,
            startX: e.clientX,
            startY: e.clientY,
            grabOffsetX,
            grabOffsetY,
            lastTarget: null,
            crossTargetFrameId: null,
            mode: e.altKey ? 'copy' : 'move',
            lastX: e.clientX,
            lastY: e.clientY,
            rafId: null,
            descendedContainerId: null,
            hoverCandidateId: null,
            hoverTimer: null,
            onMove,
            onUp,
            onKey,
            captureTarget,
            pointerId,
        };
        if (e.altKey) document.body.style.cursor = 'copy';
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('keydown', onKey);
        window.addEventListener('keyup', onKey);
    };

    useEffect(() => {
        return () => {
            const ctx = dragRef.current;
            if (!ctx) return;
            window.removeEventListener('pointermove', ctx.onMove);
            window.removeEventListener('pointerup', ctx.onUp);
            window.removeEventListener('keydown', ctx.onKey);
            window.removeEventListener('keyup', ctx.onKey);
            if (ctx.captureTarget && ctx.pointerId != null) {
                try { ctx.captureTarget.releasePointerCapture(ctx.pointerId); } catch { /* no-op */ }
            }
            if (ctx.crossTargetFrameId && ctx.crossTargetFrameId !== state.id) {
                getStateFrame(ctx.crossTargetFrameId)?.setIndicator(null);
            }
            setCanvasDropPreview(null);
            document.body.style.cursor = '';
            if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
            dragRef.current = null;
        };
    }, [state.id]);

    useEffect(() => {
        const wrapper = frameRef.current;
        if (!wrapper || isViewerMode) return;
        const innerBody = (useIframe && iframeHandle)
            ? (iframeHandle.innerDocument.body as HTMLElement)
            : null;
        const container = innerBody ?? wrapper;
        registerStateFrame(state.id, {
            stateId: state.id,
            container,
            hostContainer: wrapper,
            iframeEl: iframeHandle?.iframe,
            getCode: () => state.code || '',
            getRootElementId: () => {
                if (!state.code) return null;
                const tree = astGetElementTree(state.code, state.id);
                return tree[0]?.id || null;
            },
            getElementRect,
            readStyle,
            setPreview: (code) => setPreviewCode(code),
            setIndicator: (indicator) => setDropIndicator(indicator),
            commit: (code) => {
                suppressClickRef.current = true;
                updateStateCode(state.id, code);
            },
            suppressNextClick: () => { suppressClickRef.current = true; },
            resolveExternalDropSlot,
        });
        return () => unregisterStateFrame(state.id);
    }, [state.id, state.code, isViewerMode, updateStateCode, useIframe, iframeHandle, resolveExternalDropSlot, astGetElementTree, getElementRect, readStyle]);

    return (
        <div
            ref={frameRef}
            data-state-id={state.id}
            style={{ position: 'relative', width: '100%', height: '100%', background: frameBackground || '#fff' }}
        >
            <Stack height="100%">
                {!state.code ? (
                    <div style={{ width: '100%', height: '100%', background: frameBackground || '#fff' }} />
                ) : activeAdapterStatus.kind !== 'ready' && activeAdapterStatus.kind !== 'none' ? (
                    <Stack padding={4} height="100%">
                        <AdapterStatusCard status={activeAdapterStatus} />
                    </Stack>
                ) : useIframe ? (
                    bootSlotGranted ? (
                        <IframeStateFrame
                            codeToRender={codeToRender}
                            stateId={state.id}
                            adapter={activeAdapter}
                            selectedElementIds={selectedElementIds}
                            hoveredElementId={hoveredElementId}
                            onReady={handleIframeReady}
                            framework={framework}
                        />
                    ) : (
                        // `data-sc-boot-placeholder` tells Canvas.tsx's ResizeObserver to
                        // ignore this wrapper so an unmounted frame keeps its last height
                        // instead of collapsing and triggering a remount loop.
                        <div data-sc-boot-placeholder style={{ width: '100%', height: '100%', background: frameBackground || '#fff' }} />
                    )
                ) : (() => {
                    const Wrapper = activeAdapter.ThemeWrapper;
                    const liveContent = (
                        // Key on adapter id so adapter transitions remount LiveProvider and clear cached errors.
                        <LiveProvider key={activeAdapter.id} code={codeToRender} scope={activeAdapter.scope}>
                            <style>{`
                                ${selectedElementIds.map(id => `[data-element-id="${id}"]`).join(', ') || '[data-element-id="__none__"]'} {
                                    outline: 2px solid var(--sc-selection) !important;
                                    outline-offset: 2px;
                                    position: relative;
                                    z-index: 10;
                                }
                                [data-element-id="${hoveredElementId}"] {
                                    outline: 1px dashed var(--sc-selection);
                                    outline-offset: 1px;
                                }
                                [data-dragging="true"] {
                                    opacity: 0.4 !important;
                                }
                                [data-sc-editing="true"],
                                [data-sc-editing="true"]:hover {
                                    outline: 2px solid var(--sc-selection) !important;
                                    outline-offset: 2px;
                                    cursor: text !important;
                                    user-select: text;
                                }
                            `}</style>
                            <CanvasRouterIsolation>
                                <PreviewOrError scope={activeAdapter.scope} />
                            </CanvasRouterIsolation>
                            <ReportLiveError stateId={state.id} />
                        </LiveProvider>
                    );
                    return Wrapper ? <Wrapper>{liveContent}</Wrapper> : <div style={{ minHeight: '100%', padding: '1rem', background: frameBackground || '#fff' }}>{liveContent}</div>;
                })()}
                {!isViewerMode && !isEditingThisFrame && !runtimeError && (
                    <FrameHitLayer
                        mode={placementSnippet ? 'copy' : 'edit'}
                        onClick={handlePreviewClick}
                        onPointerDown={handleFramePointerDown}
                        onMouseMove={(e) => {
                            // Only show element hover outlines when targeting elements (entered frame or active pick/placement mode).
                            const targetingElement = isEntered || !!placementSnippet || commentPlacementMode || !!pickElementForTransitionId;
                            if (!targetingElement) {
                                setHoveredElementId((prev) => (prev === null ? prev : null));
                                return;
                            }
                            const el = findElementAtPoint(e.clientX, e.clientY);
                            const deepestId = el?.getAttribute('data-element-id') ?? null;
                            const id = deepestId
                                ? (placementSnippet || commentPlacementMode ? deepestId : resolveScopedTarget(deepestId, e.altKey))
                                : null;
                            setHoveredElementId((prev) => (prev === id ? prev : id));
                        }}
                        onMouseLeave={() => setHoveredElementId(null)}
                    />
                )}
                {isViewerMode && (
                    <FrameHitLayer
                        mode="view"
                        onClick={(e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            const hit = findElementAtPoint(e.clientX, e.clientY);
                            const pidEl = hit ? closestDeep(hit, '[data-pid]') : null;
                            setCommentingElementId(pidEl?.getAttribute('data-pid') ?? null);
                        }}
                    />
                )}
            </Stack>

            {descentCandidate && <ElementOutline kind="descent" rect={descentCandidate} />}

            {dropIndicator && (
                <DropIndicator
                    rect={dropIndicator.rect}
                    position={dropIndicator.position}
                    valid={dropIndicator.valid}
                    axis={dropIndicator.axis}
                />
            )}

            {commentingElementId && highlightRect && <ElementOutline kind="comment" rect={highlightRect} />}

            {showComments && pinPositions.map((pin) => {
                const pinNumber = Object.keys(commentsByElement).indexOf(pin.elementId) + 1;
                return (
                    <CommentPin
                        key={pin.elementId}
                        number={pinNumber}
                        x={pin.x}
                        y={pin.y}
                        isActive={commentingElementId === pin.elementId}
                        onClick={(e) => {
                            e.stopPropagation();
                            setCommentingElementId(pin.elementId);
                        }}
                    />
                );
            })}

            {commentingElementId && (() => {
                const elementIdForName = state.code
                    ? astGetElementIdForPid(state.code, commentingElementId, state.id)
                    : null;
                const getInfoFn = isVue ? vueGetElementInfo : getElementInfo;
                const elementName = elementIdForName && state.code
                    ? getInfoFn(state.code, elementIdForName, state.id)?.name
                    : undefined;
                return createPortal(
                    <FloatingAnchor ref={threadRef}>
                        <CommentThread
                            elementId={commentingElementId}
                            stateId={state.id}
                            elementName={elementName}
                            comments={snapshotComments.filter(c => !c.resolved && c.targetId === commentingElementId)}
                            onClose={() => setCommentingElementId(null)}
                            onAddComment={(text, parentId) => {
                                addComment({
                                    text,
                                    targetType: 'element',
                                    targetId: commentingElementId,
                                    stateId: state.id,
                                    parentId,
                                });
                            }}
                            onResolve={resolveComment}
                        />
                    </FloatingAnchor>,
                    document.body
                );
            })()}
        </div>
    );
});

FrameBody.displayName = 'FrameBody';
