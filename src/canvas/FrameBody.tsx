// Renders a single state frame's iframe + inline editing chrome. This is
// the canvas bundle's sole copy; context imports resolve to canvas-side
// providers. (The editor's pre-isolation copy was removed when the in-tree
// `<Canvas />` mount gave way to the isolated canvas iframe.)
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
 * Shared body of a "frame" on the canvas — the iframe + pointer-event overlay
 * + drag controller + inline text edit + selection + comment pins. Both
 * StateFrame (which wraps this with a header + resizable width/height chrome
 * + resize grips) and FloatingCanvasElement (which wraps it with an
 * absolute-positioned chrome and its own reposition handling) render this
 * same body.
 *
 * The body is size-agnostic: it fills the parent's box via
 * `width:100%; height:100%`. Callers are responsible for sizing the wrapper
 * around it. All writes go through `useProject().updateStateCode(frame.id, …)`;
 * every canvas object is a state now, so the body is completely frame-agnostic
 * from an I/O perspective.
 */
interface Props {
    /**
     * Minimum "frame identity" needed by the body. Accepts a real `State`
     * OR a synthetic state derived from a `CanvasElement`. Only `id` and
     * `code` are actually used internally; `name` is read by the empty-state
     * placeholder for state frames.
     */
    state: Pick<State, 'id' | 'code' | 'name'>;
    isActive: boolean;
    isViewerMode: boolean;
    showComments: boolean;
    snapshotComments?: Comment[];
    /** Scale factor for any host-local-to-canvas math during a drag. */
    canvasScale?: number;
    /** Host-viewport → canvas-local. Used by drop-to-canvas to place a new floating element. */
    clientToCanvas?: (clientX: number, clientY: number) => { x: number; y: number };
    /** Signals when the iframe content is fully ready (for canvas loading overlay). */
    onReadyChange?: (frameId: string, ready: boolean) => void;
    /**
     * Fires when the iframe's contentDocument is ready (or resets to null).
     * Used by FloatingCanvasElement to measure inner content for auto-fit
     * sizing of the wrapper.
     */
    onIframeReady?: (handle: IframeReadyPayload | null) => void;
    /**
     * Fires when the user pointer-downs on empty space inside the iframe
     * (no JSX element under the cursor). State frames leave this unset —
     * empty-space clicks inside a state frame just deselect. Floating
     * canvas elements wire it to their reposition-drag starter so the
     * user can grab the frame by its background (Figma-style).
     *
     * Its presence also unlocks root-element dragging: in a state frame,
     * dragging the root has no meaningful target and is a silent no-op;
     * in a floating element, the root is just another element — you can
     * drag it into another frame exactly like any child element.
     */
    onEmptyPointerDown?: (e: React.PointerEvent) => void;
    /**
     * Object-level (not-entered) pointer-down on the frame body. Wired to the
     * frame-move controller so dragging anywhere on a frame moves it (Figma-
     * style); a sub-threshold press falls through to a click that selects the
     * frame. Element drag is reached only after double-clicking to enter.
     */
    onFrameMoveStart?: (e: React.PointerEvent) => void;
    /**
     * Authoring framework for `state.code`. Determines which iframe runtime
     * IframeStateFrame boots (react-live vs Vue 3 in-iframe). Defaults to
     * 'react' for back-compat with FloatingCanvasElement and other callers
     * that haven't been threaded yet.
     */
    framework?: 'react' | 'vue';
    /**
     * Project-level artboard background, used to paint an empty frame as a
     * blank surface (issue #35). Falls back to white so an empty frame reads
     * as a design artboard rather than the app's chrome colour.
     */
    frameBackground?: string;
    /**
     * Whether this frame currently intersects the canvas viewport (with margin).
     * Drives 2-tier boot-queue priority (`'visible'` vs `'offscreen'`); defaults
     * to `true` so callers without viewport tracking stay high-priority.
     */
    isVisible?: boolean;
}

// All `data-pid` values present in a source string. Used to identify a freshly
// inserted element by the pid that wasn't in the prior source.
const collectPids = (code: string): Set<string> => {
    const out = new Set<string>();
    for (const m of code.matchAll(/data-pid="([^"]+)"/g)) out.add(m[1]);
    return out;
};

// Reset applied to the throwaway inline-edit host span (see `runInlineEdit`).
// Set with `!important` rather than via a stylesheet rule: the `[data-sc-editing]`
// CSS lives in three hand-synced <style> blocks across two realms, and design-system
// CSS like `.btn > span { margin-inline-start: 8px }` would otherwise start matching
// our wrapper and shift the text mid-edit.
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
            // Figma-strict click model: this frame is in element-editing mode only when
            // it's the "entered" frame. Otherwise a click selects the whole frame and a
            // double-click steps inside.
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
        // Drop the wrapper (if any) and put the source text back. Used by the
        // unmount effect below, which discards rather than commits.
        abort: () => void;
    } | null>(null);
    // Pid of a just-dropped Text-tool element awaiting auto-enter inline edit
    // (resolved to an element id + edited once the iframe has painted it).
    const [pendingTextEditPid, setPendingTextEditPid] = useState<string | null>(null);
    // Pid of a just-dropped Div-tool element awaiting auto-select (resolved to an
    // element id + selected once the iframe has painted it). Div has no text to
    // edit, so it selects-into-the-inspector instead of entering inline edit.
    const [pendingSelectPid, setPendingSelectPid] = useState<string | null>(null);
    const { activeAdapter, activeAdapterStatus, iframeFrames } = useDesignSystem();
    // Vue always renders inside an iframe (no createPortal equivalent), even if
    // the design system would otherwise be happy with the in-DOM React path.
    // Use this combined flag everywhere we'd previously gate on iframeFrames.
    const useIframe = iframeFrames || framework === 'vue';

    // Framework-dispatched AST helpers. The drag pipeline calls into ~15 AST
    // utilities; rather than `framework === 'vue' ? vueX : reactX` at every
    // call site, alias them once here. Single framework per FrameBody so these
    // are stable for the component's lifetime.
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
    // Canvas boot-slot release (issue #158, Stage 3 cap). Held while this frame
    // is booting its iframe; freed once the iframe doc is live so the next
    // queued frame can start.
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
        // The bundle's heavy in-realm evaluation is done once the doc resolves;
        // release the slot now rather than waiting on font settling.
        if (h) releaseBootSlot();
    }, [onIframeReady, releaseBootSlot]);

    /**
     * Signal canvas-level loading overlay: we're "ready" once the iframe has
     * resolved, its fonts have loaded, and the portal has painted at least
     * one frame. Signal unready whenever the handle resets (adapter swap) so
     * the overlay reappears. Legacy (non-iframe) frames signal ready on mount.
     */
    const hasCode = !!state.code;

    // Stage 3 cap (issue #158): even among on-screen frames, boot at most N
    // iframes at once. A visible coded frame that would mount an iframe first
    // claims a slot; until granted it shows a blank placeholder. Vue and
    // iframe-forced React both take this path; the in-DOM LiveProvider path is
    // cheap and stays ungated.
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
            // Watchdog: a frame that never reports ready (broken bundle) must
            // not wedge the queue and strand later frames behind placeholders.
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

    // If this frame pans into or out of view while still waiting in the boot
    // queue, promote/demote its waiter immediately without touching an
    // already-granted iframe.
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
        // Race `doc.fonts.ready` against a 500ms cap. Common case (cached
        // fonts) signals ready in a frame or two with the swap already
        // applied; cold-cache loads no longer wait for three CDN font hits
        // — the iframe head loads them with `display=swap`, so a late
        // arrival still renders correctly inside the frame.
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

    // Host-viewport rect of the element carrying `pid`, or null if it isn't in
    // this frame's DOM. Rects measured inside the frame iframe are iframe-local,
    // so they're converted with `toHostCoords` — the same math the comment
    // thread positioner uses below. Published on the drag registry so the
    // canvas can center on an element it can't query itself (issue #242).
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
     * Read style facts out of this frame's document for the editor's Properties
     * inspector (see `StateFrameDragAPI.readStyle`).
     *
     * Two jobs, one style flush:
     *
     * 1. Computed values for `elementId`. Shadow-aware, because a design-system
     *    component's rendered node can sit inside an open shadow root.
     * 2. What each of `probeClasses` resolves to, measured by mounting throwaway
     *    elements and reading them back. That's origin-independent — it works
     *    whether the CSS came from a Tailwind v3 build, a v4 build or a runtime
     *    JIT — where reading the stylesheet text would not, since the frame
     *    links it cross-origin and `sheet.cssRules` throws.
     *
     * The probe container is mounted on the iframe's `<body>` and deliberately
     * NOT inside the rendered content: `IframeStateFrame` runs `stampElementIds`
     * over that subtree on a `MutationObserver`, so probes placed there would be
     * stamped with `data-element-id` and become selectable ghosts in hit-testing
     * and the layers tree. It's positioned off-screen rather than
     * `display: none`, which would zero out every length we're trying to read.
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
                // `className =` (not `classList.add`) so a malformed candidate
                // can't throw and abort the whole batch.
                probe.className = cls;
                host.appendChild(probe);
                nodes.push([cls, probe]);
            }
            doc.body.appendChild(host);
            try {
                // One read pass after one insertion: the browser flushes style
                // once on the first getComputedStyle and serves the rest from
                // the same pass.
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
        // Rendered size of the source element at drag start (iframe-local
        // px, unscaled). Matches the dimensions a new floating canvas
        // element would be created with, so the drop preview can show
        // a correctly-sized ghost.
        sourceSize: { width: number; height: number };
        // JSX snippet of the source element. Captured once so the preview
        // iframe's `code` prop stays `===` stable across pointermoves
        // (prevents react-live from recompiling on every frame).
        sourceSnippet: string;
        // Per-selected-element drag-start info used by multi-element flows.
        // Always at least one entry (the dragged element itself); when the
        // user has multiple elements selected and grabs one of them, every
        // topmost selected element gets an entry — `offsetX/Y` is the
        // iframe-local px offset relative to the dragged element's rect, so
        // canvas-drop can preserve relative positions.
        multiSelection: Array<{
            id: string;
            pid: string | null;
            offsetX: number;
            offsetY: number;
            size: { width: number; height: number };
        }>;
        startX: number;
        startY: number;
        // Where inside the source element the pointer grabbed, in canvas
        // units (iframe-local px == canvas units; legacy host px / scale).
        // Subtracted from the cursor on a canvas drop so the element keeps
        // the grab point under the cursor instead of snapping its top-left
        // corner to the pointer.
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
            // Vue takes a parallel path: parse via @vue/compiler-dom and
            // splice `data-element-id` directly into the source string,
            // then hand untouched-otherwise to the in-iframe Vue runtime.
            // Splicing (vs Babel/JSX round-trip) preserves user formatting
            // and avoids parsing Vue with a React preset.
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

    // Clear stale preview when committed code changes (e.g. after a drop, or an undo).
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
            // CommentPin: 24x24 box, transform translate(-4, -24). Visible
            // extent runs from (anchor.x - 4) leftward and (anchor.y - 24)
            // upward. The canvas-container around FrameBody has
            // overflow:hidden, so when an element sits flush against the
            // iframe top-left (typical for Vue templates), the pin's tail
            // extends into negative wrapper coords and gets clipped.
            // PIN_INSET keeps the visible pin inside the wrapper.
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
     * Resolve the durable `data-pid` for a hit-tested element. The DOM is the fast
     * path but NOT the authority — the source is.
     *
     * Reading only the DOM is exactly how #241 stayed invisible for so long: a DS
     * component with a closed props interface swallows the pid, and the backfill
     * below used to run only when it *changed* the source. In steady state the
     * source already carries the pid, so the backfill was a no-op, `pid` stayed
     * null, and the click silently did nothing. `stampElementIds` now puts the pid
     * back on the DOM, but we still fall through to the AST rather than trust the
     * DOM alone.
     */
    const resolvePid = useCallback((el: Element): string | null => {
        const fromDom = el.getAttribute('data-pid');
        if (fromDom) return fromDom;

        const elementId = el.getAttribute('data-element-id');
        if (!elementId || !state.code) return null;

        // A freshly-typed element may genuinely have no pid yet (React: per-keystroke
        // debounce; Vue: only refreshes on project load). Mint one and persist it so
        // whatever we're about to attach has somewhere stable to live.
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
                // Empty frame — placement snippet becomes the frame's entire
                // content. No element to drop onto, but the transparent click
                // overlay still fired so we can populate from any click.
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
                // Clicked empty space inside a non-empty frame while a palette
                // component is staged — add it as a new top-level sibling after
                // the last root (not nested inside an element), so you get two
                // elements side by side. The resulting multi-root source is
                // fragment-wrapped downstream (issue #91), so it renders and
                // persists cleanly.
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
                    // React: persist the now-multi-root source already wrapped in
                    // a Fragment so stored source stays single-root (issue #91).
                    // Vue templates are natively multi-root — leave untouched.
                    committedCode = isVue ? inserted : wrapMultiRootJsx(inserted);
                    updateStateCode(state.id, committedCode);
                }
            }
            // Text tool: select the new element and drop straight into inline
            // edit, so "drop text → type" works without a manual double-click.
            // The freshly inserted element is the one carrying a pid that wasn't
            // in the prior source; the auto-edit fires from an effect once the
            // iframe has painted it (see pendingTextEditPid below).
            if (wantsTextEdit && committedCode) {
                const beforePids = collectPids(before);
                const newPids = [...collectPids(committedCode)].filter(p => !beforePids.has(p));
                if (newPids.length === 1) {
                    if (!isActive) setActiveStateId(state.id);
                    setEnteredFrameId(state.id);
                    setPendingTextEditPid(newPids[0]);
                }
            }
            // Div tool: select the freshly placed container (no text to edit) so
            // the inspector opens and the designer can restyle it or drag
            // children in. Same new-pid diff as the Text tool, resolved to a
            // selection rather than an inline edit (see pendingSelectPid below).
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

        // --- Figma-strict object vs element selection ---
        // Object level (not entered): a single click selects the WHOLE frame; a
        // double-click steps inside and selects the clicked element. Element
        // level (entered): clicks select elements; double-click edits text.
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
            // Object level: a single click selects the whole frame, never an element.
            e.stopPropagation();
            e.preventDefault();
            setEnteredFrameId(null); // leave any other entered frame
            if (!isActive) setActiveStateId(state.id);
            setActiveElementId(null);
            setEnteredContainerId(null);
            return;
        }

        // --- Entered: element selection ---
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

        // Text-direct-edit shortcut. Two-stage rhythm:
        //   - First dbl-click on an element selects it (drill chain below).
        //   - Second dbl-click on its text edits.
        // We only short-circuit to edit when the text-bearing element is
        // already active. Without the `=== activeElementId` gate, every
        // first dbl-click on a text element jumped straight into edit mode,
        // which interrupts the more common "select to inspect / move /
        // delete" flow.
        // Also handles mixed-content non-leaf (`<div>Content<h2>x</h2></div>`):
        // first dbl-click on "Content" selects div, second dbl-click edits
        // "Content" — bypassing the drill chain that would otherwise keep
        // re-targeting div without ever reaching edit.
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
                // Keep prior multi-selection; swap scopedTarget (added on first click)
                // for the deeper target.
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

    // Pointer-driven entry: resolve the text node under the cursor, then run the
    // shared inline-edit core. The core is also reachable programmatically (the
    // Text tool's auto-edit) via `triggerInlineEditForElement`.
    const startInlineEdit = (e: React.MouseEvent, elementId: string) => {
        if (!state.code) return;
        const shield = (e.currentTarget as HTMLElement);
        const textNode = textNodeAtPoint(e.clientX, e.clientY, shield);
        if (!textNode) return;
        runInlineEdit(textNode, elementId, e);
    };

    // First editable text node within an element's rendered subtree — the seed
    // for programmatic inline edit (no pointer position to hit-test against).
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

    // Enter inline edit on an element by id, without a pointer event. Returns
    // false if the element isn't painted yet (caller retries on the next frame).
    const triggerInlineEditForElement = (elementId: string): boolean => {
        const textNode = firstEditableTextNode(elementId);
        if (!textNode) return false;
        runInlineEdit(textNode, elementId);
        return true;
    };

    // Shared inline-edit core. `ev` is present only on the pointer path (so we
    // can suppress the click); the programmatic path passes none.
    const runInlineEdit = (
        textNode: Text,
        elementId: string,
        ev?: { stopPropagation: () => void; preventDefault: () => void },
    ) => {
        if (!state.code) return;
        // `handleDrillClick` guards on this too, but `triggerInlineEditForElement`
        // (the Text tool's auto-edit) doesn't — and re-entering would strand the
        // first edit's wrapper and listeners.
        if (editRef.current) return;
        const frame = getDomFrame();
        const host = frame.queryRoot;
        if (!host) return;
        // Scope the walker to the clicked element's own DOM subtree. Walking
        // the whole iframe document pulls in <style> tag bodies (base reset,
        // tokens CSS) and same-text in sibling elements, both of which throw
        // `domIndex` out of step with `occurrences` below.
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

        // Compare trimmed both sides — `domTexts` is already `.trim()`'d above,
        // but JSX-side `o.text` only strips newline-adjacent whitespace (per
        // React's whitespace rules), so a stray trailing space inside the tag
        // would break exact equality.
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
        // The edit target may already be a native contenteditable node (e.g. a
        // Notion-style block). Capture its prior attribute so we can restore it
        // on blur instead of stripping the user's own editing affordance.
        const priorContentEditable = parent.getAttribute('contenteditable');
        const originalText = textNode.nodeValue ?? '';
        const frozenCode = state.code;
        let cancelled = false;

        // The DOM text node may include surrounding whitespace from the
        // template (e.g., `\n  Content\n  ` in `<div>\n  Content\n  <h2>...</h2></div>`).
        // We edit only the visible-text portion so the user's typed text
        // doesn't accidentally consume the leading/trailing whitespace.
        const trimmedText = originalText.replace(/^\s+/, '').replace(/\s+$/, '');
        const trimmedStart = trimmedText.length > 0 ? originalText.indexOf(trimmedText) : 0;
        const trimmedEnd = trimmedStart + trimmedText.length;
        const leadingWS = originalText.slice(0, trimmedStart);
        const trailingWS = originalText.slice(trimmedEnd);

        // Capture the nearest ELEMENT siblings on either side of textNode.
        // The browser routinely destroys + recreates text nodes inside a
        // contenteditable parent (selection-replace by typing detaches the
        // original textNode in many cases). Element siblings are stable, so
        // we use them as anchors to re-find "what's now between them" on
        // blur — that's the user's edited text, regardless of whether the
        // original textNode survived.
        let prevElSibling: Node | null = textNode.previousSibling;
        while (prevElSibling && prevElSibling.nodeType !== Node.ELEMENT_NODE) {
            prevElSibling = prevElSibling.previousSibling;
        }
        let nextElSibling: Node | null = textNode.nextSibling;
        while (nextElSibling && nextElSibling.nodeType !== Node.ELEMENT_NODE) {
            nextElSibling = nextElSibling.nextSibling;
        }

        // Mark our edit target so the canvas inline-edit outline CSS keys off
        // this marker, not the bare `contenteditable` attribute (which user
        // components legitimately set — Notion-style blocks, editable titles).
        // The marker always rides `parent`, so the outline frames the whole
        // element even when the editing host below ends up being a wrapper.
        parent.setAttribute('data-sc-editing', 'true');
        const restoreParentAttrs = () => {
            parent.removeAttribute('data-sc-editing');
            if (priorContentEditable === null) {
                parent.removeAttribute('contenteditable');
            } else {
                parent.setAttribute('contenteditable', priorContentEditable);
            }
        };

        // --- Pick a focusable editing host ---------------------------------
        // WebKit refuses to focus a `<button>` that carries `contenteditable`:
        // `focus()` is a no-op, `activeElement` stays on `<body>`, and a spurious
        // `blur` fires — which used to tear this edit down in the same tick, so
        // button text was simply not editable in Safari or the desktop app.
        // Probe for it rather than sniffing `tagName === 'BUTTON'`: behaviour-driven,
        // no-op on Chrome/Firefox, and self-healing if WebKit ever fixes it.
        //
        // NOTHING that can tear the edit down (blur listener, React state) is
        // attached until focus has provably landed.
        //
        // Strict identity, deliberately: we bind `blur` to whatever we focus, and
        // `blur` doesn't bubble. Accepting an *ancestor* as "landed" would bind the
        // listener to a node that never had focus, so the edit could never commit.
        // (An element nested inside a user's own contenteditable is unfocusable in
        // both Blink and WebKit — measured. That case has never worked; it now bails
        // cleanly below rather than half-starting.)
        const focusLanded = (el: Element): boolean => editDoc.activeElement === el;

        parent.setAttribute('contenteditable', 'true');
        parent.focus();

        let editHost: HTMLElement = parent;
        let wrapper: HTMLSpanElement | null = null;
        let editText: Text = textNode;

        if (!focusLanded(parent)) {
            // `parent` can't host editing. Keep every framework-owned node exactly
            // where React/Vue put it — empty the original text node and render the
            // text from a throwaway span beside it. Moving the node instead would
            // make a mid-edit `insertBefore`/`removeChild` throw inside React's
            // commit phase (the DS's `{loading && <span/>}{children}` shape).
            if (priorContentEditable === null) {
                parent.removeAttribute('contenteditable');
            } else {
                parent.setAttribute('contenteditable', priorContentEditable);
            }
            // `editDoc.createElement`, not `document.createElement` — the frame
            // lives in an iframe realm.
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
                // Nothing here can take focus. Leave no residue, and — crucially —
                // no `editingElementId`, which would strand the frame without its
                // click shield.
                wrapper.remove();
                textNode.nodeValue = originalText;
                parent.removeAttribute('data-sc-editing');
                return;
            }
            editHost = wrapper;
        }

        // Hand the live text back to the framework-owned node and drop the wrapper.
        // No-op when we never wrapped: there the browser already owns the edited text.
        const unwrap = (finalText: string) => {
            if (!wrapper) return;
            wrapper.remove();
            wrapper = null;
            if (textNode.isConnected) textNode.nodeValue = finalText;
        };

        const readEditedText = (): string => {
            // The wrapper IS the editing host, so the browser never removes it and
            // all typed content (including pasted nodes) lives inside it.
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
            // Read text from the parent between the captured element siblings.
            // The original textNode reference may be detached (browser created
            // a new text node when the user typed over the selection), so we
            // can't rely on textNode.nodeValue. Walking between stable element
            // siblings gives us "whatever text is in this region now."
            const fullNew = readEditedText();
            let newText = fullNew;
            if (leadingWS.length > 0 && newText.startsWith(leadingWS)) {
                newText = newText.slice(leadingWS.length);
            }
            if (trailingWS.length > 0 && newText.endsWith(trailingWS)) {
                newText = newText.slice(0, newText.length - trailingWS.length);
            }
            // WebKit's contenteditable inserts U+00A0 for a trailing typed space
            // (and for `execCommand('insertText', ' ')` at the end of a run). Don't
            // let an invisible nbsp reach the user's source — unless the source
            // already had one, in which case leave their character alone.
            if (!trimmedText.includes('\u00A0')) {
                newText = newText.replace(/\u00A0/g, ' ');
            }
            const commit = !cancelled && newText !== trimmedText;
            // Put the framework-owned DOM back before anything can re-render it.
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

        // Focus has landed: safe to place the caret, wire teardown, and tell React.
        const range = editDoc.createRange();
        // Select only the trimmed visible text — not the whole text node —
        // so the surrounding whitespace persists across the edit.
        if (trimmedText.length > 0) {
            range.setStart(editText, trimmedStart);
            range.setEnd(editText, trimmedEnd);
        } else {
            range.selectNodeContents(editText);
        }
        const sel = editWin.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);

        // `blur` doesn't bubble — it must be bound to the host itself.
        editHost.addEventListener('keydown', onKeyDown);
        editHost.addEventListener('blur', onBlur);

        editRef.current = {
            textNode, parent, target, originalText, elementId, cancelled, cleanup,
            abort: () => { unwrap(originalText); restoreParentAttrs(); },
        };
        setActiveElementId(elementId);
        setEditingElementId(elementId);
    };

    // Discard any in-flight inline edit if the frame unmounts. Without this the
    // wrapper span leaks and `editingElementId` stays set, so the frame would
    // re-mount with `isEditingThisFrame === true` and no click shield.
    useEffect(() => () => {
        const edit = editRef.current;
        if (!edit) return;
        edit.cleanup();
        edit.abort();
        editRef.current = null;
        setEditingElementId(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Auto-enter inline edit on a just-dropped Text-tool element. The placement
    // commit + state-code propagation + iframe repaint are all async, so we poll
    // across animation frames until the element is painted, then resolve its
    // (possibly renumbered) element id from its stable pid and start editing.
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
                setPendingTextEditPid(null); // give up quietly — frame never painted
            }
        };
        requestAnimationFrame(attempt);
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingTextEditPid, state.code]);

    // Auto-select a just-dropped Div-tool element. Same async resolve as the
    // text auto-edit above (poll across frames until the committed source carries
    // the pid), but selects the element — opening the inspector — instead of
    // entering inline edit. Resolves off the source AST, so it lands as soon as
    // the new code has propagated to this frame.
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
                setPendingSelectPid(null); // give up quietly — frame never painted
            }
        };
        requestAnimationFrame(attempt);
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingSelectPid, state.code]);

    // --- Element drag-and-drop with live reflow ---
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
        // Clear the dim-source preview up front. The old code relied on
        // the `useEffect([state.code])` downstream to clear it once the
        // committed write propagated back through yjs — but commits that
        // don't change *this* frame's code (COPY to another frame, COPY
        // to canvas, etc.) never trigger that effect and would leave the
        // source element stuck at 0.4 opacity. React batches this with
        // the subsequent updateStateCode / updateCanvasElement calls
        // inside the same handler, so no flash.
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
                // Pin the floating to the source element's measured rect —
                // same initial size the preview ghost used. `#frame-root`
                // fills to whatever outer size is given, and scrollWidth/
                // scrollHeight reports at least that, so pinning ensures
                // the floating's auto-fit measurement converges on the
                // same value the preview measured (instead of converging
                // on the smaller DEFAULT_W = 240 fallback).
                if (isMulti) {
                    // Anchor the dragged element at target.x/y; every other
                    // selected element gets its drag-start offset added so
                    // the cluster keeps its visual layout when transplanted
                    // onto the canvas.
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
                    // A drop that lands before/after a top-level root produces
                    // multi-root source; React stored source must stay single-root
                    // (Fragment-wrapped, issue #91). wrapMultiRootJsx no-ops on a
                    // single root, so this is safe for the in-container case too.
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
                // Atomic two-frame write: the source removal and the target
                // insert land in one transaction. An emptied source frame is
                // allowed now (renders a blank artboard) — every canvas object
                // is an ordinary frame, so there's no draft auto-delete. The
                // target side is multi-root-wrapped for React (issue #91) since
                // a drop before/after a top-level root yields multiple
                // top-level elements.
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
        // Empty frame — no iframe is mounted (placeholder div renders instead),
        // so there's no DOM hierarchy to hit-test. The drop replaces the frame's
        // entire content; the indicator covers the full frame rect.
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
            // No tagged container under the cursor. If we hit a top-level root
            // that's a leaf (no tagged children, e.g. a lone <Button/>), use it
            // directly so the sibling resolution below runs against the element
            // actually under the cursor instead of snapping to the first root.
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
            // A top-level root with no tagged element children. If it actually
            // renders content (text or untagged elements) it's a leaf such as a
            // <Button> — dragging a component onto it should add a *sibling*
            // top-level element (before/after by cursor half), not nest the drop
            // inside it. This mirrors click-to-place, where clicking empty space
            // appends a top-level sibling. A genuinely empty element (an empty
            // container you'd want to fill) keeps 'inside'.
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
            // Place the element so the originally-grabbed point stays under
            // the cursor (issue #37) rather than snapping the top-left corner
            // to the pointer. For multi-drag the anchor lands here and the
            // others inherit the shift via their stored offsets on commit.
            const dropX = canvasPt.x - ctx.grabOffsetX;
            const dropY = canvasPt.y - ctx.grabOffsetY;
            ctx.lastTarget = { kind: 'canvas', x: dropX, y: dropY };
            // Ghost preview at the drop location, sized to match the source
            // and rendering the source's JSX so the user sees exactly what
            // they'll drop. `code` is captured once at drag start so the
            // preview iframe reconciles instead of recompiling per frame.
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

        // Cursor is over a frame → clear the canvas preview.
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
        // Object level: a pointerdown begins a frame move (drag past threshold);
        // a sub-threshold press falls through to a click that selects the frame.
        // Comes before the `state.code` guard so empty frames are movable too.
        if (!isEntered) { onFrameMoveStart?.(e); return; }
        if (!state.code) return;
        const elementWithId = findElementAtPoint(e.clientX, e.clientY);
        if (!elementWithId) {
            // No JSX element under the cursor — let the caller decide what
            // to do (floating elements interpret this as a reposition drag
            // on the background; state frames leave it unbound).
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
        // State frames: root drag has no meaningful drop target (the root
        // IS the frame's content), so silent no-op. Floating elements (we
        // detect them by onEmptyPointerDown being set) treat the root as a
        // normal element — drag preview, cross-frame drop, drop-to-canvas
        // all work exactly like for a child element.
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
        // Size of the source element for the canvas-drop preview. Measure
        // the element that corresponds to `sourceId` (the element actually
        // being dragged) — not `elementWithId`, which is the deepest hit
        // under the cursor and is a descendant when the user had an
        // ancestor selected. getBoundingClientRect in iframe mode returns
        // iframe-local coords (already unscaled); in legacy mode it's
        // host-viewport, scaled by canvas zoom.
        const sourceContainer = useIframe && iframeHandle
            ? (iframeHandle.innerDocument.body as HTMLElement)
            : frameRef.current;
        const sourceEl = (sourceContainer?.querySelector(
            `[data-element-id="${sourceId}"]`,
        ) as HTMLElement | null) ?? elementWithId;
        const sourceRect = sourceEl.getBoundingClientRect();
        // Starting size for the preview iframe. It's just a first-paint
        // hint — `CanvasDropPreviewGhost` measures its actual rendered
        // content after paint and resizes itself to match, which is also
        // what `FloatingCanvasElement` does via auto-fit on drop. Both
        // converge to the same visual size without us trying to predict
        // body/wrapper/border/box-sizing chrome analytically.
        const sourceSize = useIframe
            ? { width: sourceRect.width, height: sourceRect.height }
            : { width: sourceRect.width / canvasScale, height: sourceRect.height / canvasScale };
        // Grab point within the source element, in canvas units. `toLocal`
        // maps the host pointer into the same coordinate space `sourceRect`
        // was measured in (iframe-local in iframe mode, host in legacy), so
        // the subtraction is consistent; the legacy branch then unscales by
        // the canvas zoom — same split as `sourceSize` above.
        const grabLocal = getDomFrame().toLocal(e.clientX, e.clientY);
        const grabOffsetX = useIframe
            ? grabLocal.x - sourceRect.left
            : (grabLocal.x - sourceRect.left) / canvasScale;
        const grabOffsetY = useIframe
            ? grabLocal.y - sourceRect.top
            : (grabLocal.y - sourceRect.top) / canvasScale;
        // Captured once at drag start — stable across the whole drag so
        // the preview iframe's code prop doesn't change on pointermove.
        const sourceSnippet = state.code
            ? astGetElementSource(state.code, sourceId, state.id) ?? ''
            : '';

        // Multi-element drag set: when the user pointer-downed on an element
        // that's part of an existing multi-selection, every topmost selected
        // element participates in the drop. Captured up front so we have
        // each one's rect before pointermove starts mutating things.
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
                    // An empty frame is a blank artboard, not an explicit
                    // "empty state" placeholder (issue #35). Paint the
                    // project's artboard background, or neutral white by
                    // default — never the app chrome colour, which would make
                    // the frame blend into the editor surround.
                    <div style={{ width: '100%', height: '100%', background: frameBackground || '#fff' }} />
                ) : activeAdapterStatus.kind !== 'ready' && activeAdapterStatus.kind !== 'none' ? (
                    <Stack padding={4} height="100%">
                        <AdapterStatusCard status={activeAdapterStatus} />
                    </Stack>
                ) : useIframe ? (
                    // Vue always renders inside an iframe (no createPortal
                    // equivalent). For React, iframeFrames may force this
                    // branch when the design system needs cross-realm
                    // isolation; otherwise we fall through to LiveProvider.
                    // Hold a blank placeholder until a boot slot is granted so
                    // a cluster of visible frames staggers its evaluation
                    // instead of spiking (issue #158, Stage 3 cap).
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
                        // data-sc-boot-placeholder: the frame-height ResizeObserver
                        // (Canvas.tsx) ignores wrappers showing this placeholder, so
                        // an unmounted frame keeps its last real content height in the
                        // layout. Without that, unmounting collapses the wrapper to its
                        // header height, which reflows the graph, flips which frames are
                        // "visible", and remounts them — a feedback loop that re-imports
                        // every live-DS bundle and hangs the WebKit render process (#222).
                        <div data-sc-boot-placeholder style={{ width: '100%', height: '100%', background: frameBackground || '#fff' }} />
                    )
                ) : (() => {
                    const Wrapper = activeAdapter.ThemeWrapper;
                    const liveContent = (
                        // Key on adapter id so any pending→ready transition
                        // (or a swap to a different DS) remounts LiveProvider
                        // and clears any error cached in LiveContext from the
                        // previous render.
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
                            // Element hover only makes sense when we're targeting
                            // elements: inside an entered frame, or while staging a
                            // placement / comment / transition pick. At object level
                            // a click selects the whole frame, so don't tease element
                            // outlines.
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
                            // Reuse the editor's hit test: it queries the frame's real
                            // root and converts host coords to frame-local ones. This
                            // used to query `frameRef` (the host div) and compare raw
                            // client coords, which found zero candidates for iframe
                            // frames — the default — because `querySelectorAll` can't
                            // see into `iframe.contentDocument`.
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
                    // Comment thread is canvas chrome (not state content), so
                    // it lives as a fixed-position portal in the canvas body.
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
