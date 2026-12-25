// Canvas-bundle copy of `src/components/Canvas.tsx`. Imports rewired to
// canvas-side contexts and canvas-bundle sibling components. The Code +
// Layers editors were lifted editor-side into floating dock windows
// (issue #154), and the Undo/Redo + Add-state/comment/sticky action bars
// were folded into the editor-side bottom-center PanelDock — so no floating
// action chrome renders inside the canvas iframe any more.
import React, { useRef, useState, useEffect, useMemo, useCallback } from 'react';
import { shallowEqual, useProject, useProjectSelector } from './contexts/CanvasProjectContext';
import { useDesignSystem } from './contexts/CanvasDesignSystemContext';
import { State, Comment } from '../types';
import { CanvasLoadingOverlay } from '../components/CanvasLoadingOverlay';
import { FrameSizeInput, FrameSizePreset } from '../components/FrameSizeInput';
import { Pencil1Icon, TrashIcon } from '@radix-ui/react-icons';
import {
    addMarkerToElement,
    findMarkedElementId,
    removeMarker,
    moveElement,
    getElementTree,
    getElementSource,
    insertSnippetAtPosition,
    insertSnippetsAtPosition,
    prepareFreshFrameCode,
    regeneratePidsInCode,
    removeElement,
    getAncestorChain,
    filterToTopmost,
    wrapSiblingsInContainer,
    unwrapContainer,
    ElementTreeItem,
} from '../utils/astUtils';
import {
    addMarkerToElement as vueAddMarkerToElement,
    findMarkedElementId as vueFindMarkedElementId,
    removeMarker as vueRemoveMarker,
    moveElement as vueMoveElement,
    getElementTree as vueGetElementTree,
    removeElement as vueRemoveElement,
    regeneratePidsInCode as vueRegeneratePidsInCode,
    getElementSource as vueGetElementSource,
    insertSnippetAtPosition as vueInsertSnippetAtPosition,
    insertSnippetsAtPosition as vueInsertSnippetsAtPosition,
    prepareFreshFrameCode as vuePrepareFreshFrameCode,
    filterToTopmost as vueFilterToTopmost,
    wrapSiblingsInContainer as vueWrapSiblingsInContainer,
    unwrapContainer as vueUnwrapContainer,
} from '../utils/vueAstUtils';
import { IframeReadyPayload } from './IframeStateFrame';
import { detectParentAxis, getStateFrame, subscribeCanvasDropPreview, CanvasDropPreview, registerCanvasConverter, newFrameId, wasImagePasteRecentlyHandled } from '../utils/canvasDragRegistry';
import { findFrameSource } from '../utils/frameSource';
import { buildDivSnippet, buildTextSnippet, isDivToolSnippet, isTextToolSnippet } from '../utils/textRoles';
import { showHint, useTransientHint } from '../utils/transientHintStore';
import { FrameBody } from './FrameBody';
import { usePaletteDrag } from './usePaletteDrag';
import { useImageDrop } from './useImageDrop';
import { computeSnap, computeResizeSnap, edgesForHandle, type SnapRect, type SnapGuide, type ResizeHandle } from './useObjectSnapping';
import { TransitionOverlay } from './TransitionOverlay';
import { StickyNotesLayer } from './StickyNotesLayer';
import { useCanvasTransform } from '../hooks/useCanvasTransform';
import { useCanvasViewportPersistence } from '../hooks/useCanvasViewportPersistence';
import { useGraphLayout } from '../hooks/useGraphLayout';
import { usePresenceContext } from './contexts/CanvasPresenceContext';
import { CanvasCursorsOverlay } from './CanvasCursorsOverlay';
import { PeerSelectionOverlay } from './PeerSelectionOverlay';
import { Badge, Button, IconButton, Row, Stack, Text } from '../ui';
import {
    CanvasBanner,
    CanvasFrame,
    CanvasTransformLayer,
    CanvasViewport,
    DropGhost,
    FrameArtboard,
    FrameName,
    FrameNameInput,
    FramePositioner,
    FrameResizeHandles,
    MarqueeRect,
    SizeReadout,
    SnapGuideLine,
} from '../ui/Canvas/Canvas';

interface CanvasProps {
    showTransitions: boolean;
    onZoomChange?: (scale: number) => void;
    onResetZoomReady?: (fn: () => void) => void;
    onZoomInReady?: (fn: () => void) => void;
    onZoomOutReady?: (fn: () => void) => void;
    onCenterOnFrameReady?: (fn: (frameId: string, targetScale?: number) => void) => void;
    /** Element-level sibling of onCenterOnFrameReady. Handles `scroll-to-element`
     *  from the editor, which can't resolve an element inside the frame iframes
     *  itself (issue #242). */
    onCenterOnElementReady?: (fn: (stateId: string, pid: string, targetScale?: number) => void) => void;
    /** Fired when every state-frame iframe has reported ready. Used by the
     *  parent App.tsx to drop its CanvasLoadingOverlay once the canvas has
     *  actually rendered something — bridges over the command port. */
    onAllFramesReady?: () => void;
    /** Streams per-frame ready count to the editor while frames are still
     *  booting, so the loading overlay can render an "n/m" progress label
     *  alongside the spinner. Fires on every change to (ready, total). */
    onFrameProgress?: (ready: number, total: number) => void;
    viewerWidthOverride?: number | 'auto' | null;
}

const FRAME_WIDTH_OPTIONS: FrameSizePreset[] = [
    { label: 'Responsive', value: 'auto' },
    { label: 'Mobile S', value: 320 },
    { label: 'Mobile M', value: 375 },
    { label: 'Mobile L', value: 414 },
    { label: 'Tablet', value: 768 },
    { label: 'Laptop', value: 1024 },
    { label: 'Desktop', value: 1440 },
];
const FRAME_HEIGHT_OPTIONS: FrameSizePreset[] = [
    { label: 'Short', value: 480 },
    { label: 'Default', value: 600 },
    { label: 'Mobile', value: 667 },
    { label: 'Laptop', value: 800 },
    { label: 'Desktop', value: 900 },
    { label: 'Tablet', value: 1024 },
];

/**
 * A state frame on the canvas. Thin chrome wrapper around <FrameBody />:
 * header (name + W/H selectors), canvas-container div with state-driven
 * width/height/outline, and the eight Figma-style resize handles. All
 * interactive behavior (iframe, drag, selection, inline edit, comments) lives
 * inside FrameBody and is shared with FloatingCanvasElement.
 *
 * Resize is driven from the Canvas level (see `beginFrameResize`): the handles
 * here only emit pointer-downs upward, because a NW/N/W drag — and Alt-from-
 * centre on any handle — moves the frame's x/y, which lives on the wrapper
 * outside this component. `resizeOverride` feeds the live width/height back in.
 */
const StateFrame: React.FC<{
    state: State,
    isActive: boolean,
    isSelected?: boolean,
    isViewerMode: boolean,
    showComments: boolean,
    snapshotComments?: Comment[],
    viewerWidthOverride?: number | 'auto' | null,
    canvasScale?: number,
    clientToCanvas?: (clientX: number, clientY: number) => { x: number; y: number },
    onReadyChange?: (stateId: string, ready: boolean) => void,
    onNamePointerDown?: (stateId: string, e: React.PointerEvent) => void,
    // Pointer-down on one of the eight resize handles; routed to the Canvas-
    // level resize loop which owns position + snapping. `startSize` is the
    // measured artboard (canvas-container) size in world units — the layout's
    // pos.height is the full footprint (artboard + header/padding chrome), so
    // the loop needs the real artboard size to avoid a chrome-sized jump.
    onResizePointerDown?: (stateId: string, handle: ResizeHandle, e: React.PointerEvent, startSize: { width: number; height: number } | null) => void,
    // Live size during a resize drag (world units), or null when idle. Mirrors
    // the wrapper's live x/y so the frame box tracks the cursor before commit.
    resizeOverride?: { width: number; height: number } | null,
    // Whether to draw the resize handles (single object-level selection only).
    showResizeHandles?: boolean,
    // Whether this frame intersects the canvas viewport (+margin) for boot-queue prioritization.
    isVisible?: boolean,
}> = React.memo(({ state, isActive, isSelected = false, isViewerMode, showComments, snapshotComments = [], viewerWidthOverride, canvasScale = 1, clientToCanvas, onReadyChange, onNamePointerDown, onResizePointerDown, resizeOverride = null, showResizeHandles = false, isVisible = true }) => {
    const {
        frameBackground,
        frameBorderColor,
        framework,
        setActiveStateId,
        setActiveElementId,
        toggleStateSelection,
        updateState,
        removeState,
        updateTransition,
        pickStateForTransitionId,
        setPickStateForTransitionId,
    } = useProjectSelector((s) => {
        const activeProject = s.projects.find((p) => p.id === s.activeProjectId);
        return {
            frameBackground: activeProject?.frameBackground?.trim() || undefined,
            frameBorderColor: activeProject?.frameBorderColor?.trim() || undefined,
            framework: activeProject?.framework ?? ('react' as const),
            setActiveStateId: s.setActiveStateId,
            setActiveElementId: s.setActiveElementId,
            toggleStateSelection: s.toggleStateSelection,
            updateState: s.updateState,
            removeState: s.removeState,
            updateTransition: s.updateTransition,
            pickStateForTransitionId: s.pickStateForTransitionId,
            setPickStateForTransitionId: s.setPickStateForTransitionId,
        };
    }, shallowEqual);
    // PR-review preview only: set by the render agent on frames the PR changed.
    // Presence drives an IKB highlight ring + header badge + a one-line note.
    // Never present on manual / journey-import projects, so this is inert there.
    const prChange = state.prChange;
    const frameRef = useRef<HTMLDivElement>(null);

    // Inline rename (pencil) + delete (trash) on the frame header — the same
    // quick affordances the States window offers, brought onto the canvas.
    // Buttons surface on header hover or while the frame is active, to keep
    // unselected frames clean. Rename mirrors the StatesPanel editor.
    const [editingName, setEditingName] = useState(false);
    const [draftName, setDraftName] = useState(state.name);
    const [headerHovered, setHeaderHovered] = useState(false);
    useEffect(() => { if (!editingName) setDraftName(state.name); }, [state.name, editingName]);
    const commitRename = () => {
        const trimmed = draftName.trim();
        if (trimmed && trimmed !== state.name) updateState(state.id, { name: trimmed });
        else setDraftName(state.name);
        setEditingName(false);
    };

    // Auto-fit unsized frames to their rendered content height (#190). A state
    // born without an explicit `height` (dropped via the sync folder, minted by
    // an agent) used to render at the hard 600 default and clip everything
    // below the fold. We measure the iframe's `#frame-root` scrollHeight — which
    // reports the full content extent even though the artboard clamps it with
    // `overflow: hidden` — and grow the frame to it. This mirrors the proven
    // measure-then-persist pattern in `FloatingCanvasElement`. Height axis only:
    // the device WIDTH is intentional, so it stays at `state.width`.
    const [iframeHandle, setIframeHandle] = useState<IframeReadyPayload | null>(null);
    const [autoHeight, setAutoHeight] = useState<number | null>(null);

    // Measure on iframe ready / code change while the frame has no explicit
    // height. Two RAFs so the portal has committed and CSS-in-JS has injected
    // before we read layout (same cadence as the floating-element auto-fit).
    useEffect(() => {
        if (state.height != null) return;       // a pinned/persisted height wins
        if (!iframeHandle) return;              // only the iframe render path
        let raf = 0;
        const measure = () => {
            const inner = iframeHandle.innerContainer;
            if (!inner) return;
            // `#frame-root` is height:100% of the artboard, so scrollHeight
            // floors at ~600 for short content and reports the true page height
            // when content overflows — i.e. grow-only, never shrink below the
            // default. Round to avoid sub-pixel churn re-firing the effect.
            const h = Math.round(inner.scrollHeight);
            if (h > 0) setAutoHeight((prev) => (prev === h ? prev : h));
        };
        raf = requestAnimationFrame(() => { raf = requestAnimationFrame(measure); });
        return () => cancelAnimationFrame(raf);
    }, [iframeHandle, state.code, state.height]);

    // Persist the measured height back to the doc, once, when it exceeds the
    // default (so we only record a real footprint for genuinely tall states and
    // never write 600 everywhere). Skipped in viewer mode and the moment an
    // explicit height exists — a manual resize / H-input pins it and we never
    // fight a user size. Part 1's daemon schema change lets this round-trip
    // through `states/_order.json` instead of being clobbered back to 600.
    useEffect(() => {
        if (isViewerMode) return;
        if (state.height != null) return;
        if (autoHeight == null || autoHeight <= 600) return;
        const t = setTimeout(() => {
            updateState(state.id, { height: autoHeight });
        }, 400);
        return () => clearTimeout(t);
    }, [autoHeight, state.height, state.id, isViewerMode, updateState]);

    const handleFrameMoveStart = useCallback(
        (e: React.PointerEvent) => onNamePointerDown?.(state.id, e),
        [onNamePointerDown, state.id]
    );

    return (
        <CanvasFrame id={`frame-${state.id}`}>
            <Row
                justify="between"
                paddingX={1}
                onMouseEnter={() => setHeaderHovered(true)}
                onMouseLeave={() => setHeaderHovered(false)}
            >
                <Row gap={1}>
                    {editingName ? (
                        <FrameNameInput
                            autoFocus
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => e.stopPropagation()}
                            onBlur={commitRename}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
                                else if (e.key === 'Escape') { setDraftName(state.name); setEditingName(false); }
                                e.stopPropagation();
                            }}
                        />
                    ) : (
                        <FrameName
                            cursor={isViewerMode ? 'pointer' : 'grab'}
                            onPointerDown={(e) => onNamePointerDown?.(state.id, e)}
                            onClick={(e) => {
                                e.stopPropagation();
                                if (pickStateForTransitionId) {
                                    updateTransition(pickStateForTransitionId, { toStateId: state.id });
                                    setPickStateForTransitionId(null);
                                    return;
                                }
                                // Shift / Cmd-click toggles this frame in or out of
                                // the multi-frame selection; a plain click selects it.
                                if (e.shiftKey || e.metaKey) {
                                    toggleStateSelection(state.id);
                                    return;
                                }
                                setActiveStateId(state.id);
                                setActiveElementId(null);
                            }}
                        >
                            {state.name}
                        </FrameName>
                    )}
                    {!isViewerMode && !editingName && (isActive || headerHovered) && (
                        <Row noShrink>
                            <IconButton
                                size="sm"
                                label="Rename frame"
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => { e.stopPropagation(); setDraftName(state.name); setEditingName(true); }}
                            >
                                <Pencil1Icon width={13} height={13} />
                            </IconButton>
                            <IconButton
                                size="sm"
                                tone="danger"
                                label="Delete frame"
                                onPointerDown={(e) => e.stopPropagation()}
                                onClick={(e) => { e.stopPropagation(); removeState(state.id); }}
                            >
                                <TrashIcon width={13} height={13} />
                            </IconButton>
                        </Row>
                    )}
                    {prChange && !editingName && (
                        <Badge tone="active" title="This frame was changed by the pull request">
                            Changed in this PR
                        </Badge>
                    )}
                </Row>
                {!isViewerMode && (
                    <Row gap={1}>
                        <FrameSizeInput
                            dim="W"
                            value={resizeOverride ? resizeOverride.width : (state.width ?? 320)}
                            presets={FRAME_WIDTH_OPTIONS}
                            allowAuto
                            min={24}
                            title="Frame width"
                            onChange={(v) => updateState(state.id, { width: v })}
                        />
                        <FrameSizeInput
                            dim="H"
                            value={resizeOverride ? resizeOverride.height : (state.height ?? 600)}
                            presets={FRAME_HEIGHT_OPTIONS}
                            min={24}
                            title="Frame height"
                            onChange={(v) => updateState(state.id, { height: typeof v === 'number' ? v : (state.height ?? 600) })}
                        />
                    </Row>
                )}
            </Row>

            {/* PR-review preview: a one-line note of what the PR changed on this
                frame. Rendered in-flow above the artboard so it never overlaps
                the iframe; the wrapper's ResizeObserver measures this row, so the
                dagre layout reserves space for it automatically. */}
            {prChange?.summary && (
                <Stack paddingX={1}>
                    <Text size="xs" tone="secondary" lineHeight="tight">{prChange.summary}</Text>
                </Stack>
            )}

            {/* Positioning context for the resize handles: kept separate from
                the clipped artboard so handles can straddle the edge without
                being cut off by its `overflow: hidden`. */}
            <FramePositioner>
                <FrameArtboard
                    ref={frameRef}
                    data-state-id={state.id}
                    width={resizeOverride ? resizeOverride.width : ((isViewerMode && viewerWidthOverride != null) ? viewerWidthOverride : (state.width || 320))}
                    minWidth={(() => {
                        if (resizeOverride) return resizeOverride.width;
                        const w = (isViewerMode && viewerWidthOverride != null) ? viewerWidthOverride : (state.width || 320);
                        return w !== 'auto' ? w : '300px';
                    })()}
                    height={resizeOverride ? resizeOverride.height : (state.height ?? autoHeight ?? 600)}
                    resizing={!!resizeOverride}
                    selected={(isActive || isSelected) && !isViewerMode}
                    // PR-review highlight. Shown in viewer mode too; that's how reviewers look.
                    highlighted={!!prChange}
                    clip={!isViewerMode}
                    borderColor={frameBorderColor}
                    background={frameBackground}
                >
                    <FrameBody
                        state={state}
                        isActive={isActive}
                        isViewerMode={isViewerMode}
                        showComments={showComments}
                        snapshotComments={snapshotComments}
                        canvasScale={canvasScale}
                        clientToCanvas={clientToCanvas}
                        onReadyChange={onReadyChange}
                        onIframeReady={setIframeHandle}
                        onFrameMoveStart={handleFrameMoveStart}
                        framework={framework}
                        frameBackground={frameBackground}
                        isVisible={isVisible}
                    />
                </FrameArtboard>

                {/* Only the dragged edge moves; the opposite edge is the anchor
                    (see beginFrameResize). */}
                {showResizeHandles && !isViewerMode && (
                    <FrameResizeHandles
                        scale={canvasScale}
                        onHandlePointerDown={(handle, e) => {
                            // Measure the real artboard size now, so the loop sizes
                            // the box from what's on screen (not the footprint).
                            const rect = frameRef.current?.getBoundingClientRect();
                            const startSize = rect ? { width: rect.width / canvasScale, height: rect.height / canvasScale } : null;
                            onResizePointerDown?.(state.id, handle, e, startSize);
                        }}
                    />
                )}
            </FramePositioner>
        </CanvasFrame>
    );
});

StateFrame.displayName = 'StateFrame';

/**
 * Static drag ghost shown while dragging a palette component over empty canvas
 * (dropping there spawns a new frame). Deliberately a *placeholder* — it must
 * NOT boot a live IframeStateFrame. Mounting a design-system iframe and then
 * tearing it down mid-boot, as the cursor sweeps off empty canvas onto a frame,
 * hard-freezes WebKit (Safari / the desktop app) — the same iframe-lifecycle
 * wedge `frameLoopGuard` guards against for reloads (issue #222). Confirmed for
 * palette drag on 2026-07-07: a live trace showed the freeze land exactly on
 * this ghost's unmount commit. The dragged component still renders live the
 * instant it is actually dropped, so a cheap outline is all the affordance the
 * drag itself needs.
 */
const CanvasDropPreviewGhost: React.FC<{ preview: CanvasDropPreview }> = React.memo(({ preview }) => (
    <DropGhost x={preview.x} y={preview.y} width={preview.width} height={preview.height}>
        Drop to add
    </DropGhost>
));
CanvasDropPreviewGhost.displayName = 'CanvasDropPreviewGhost';

/**
 * Builds the opening/closing tag pair the Group / Flex Group actions wrap the
 * selection in. A configured DS component (resolved tagName) takes priority —
 * but only if it still exists in the active adapter; otherwise we fall back to
 * the built-in `<div>` (Group) or inline-flex `<div>` (Flex Group). The
 * component's own snippet body is deliberately ignored — we synthesize a clean
 * empty wrapper since the children come from the selection.
 */
function buildGroupWrapper(opts: {
    flex: boolean;
    configuredTagName?: string;
    adapter: { components: { tagName: string }[] };
    isVue: boolean;
}): { open: string; close: string } {
    const { flex, configuredTagName, adapter, isVue } = opts;
    if (configuredTagName && adapter.components.some(c => c.tagName === configuredTagName)) {
        return { open: `<${configuredTagName}>`, close: `</${configuredTagName}>` };
    }
    if (flex) {
        const open = isVue
            ? `<div :style="{ display: 'flex', gap: '8px' }">`
            : `<div style={{ display: 'flex', gap: '8px' }}>`;
        return { open, close: '</div>' };
    }
    return { open: '<div>', close: '</div>' };
}

export const Canvas: React.FC<CanvasProps> = ({ showTransitions, onZoomChange, onResetZoomReady, onZoomInReady, onZoomOutReady, onCenterOnFrameReady, onCenterOnElementReady, onAllFramesReady, onFrameProgress, viewerWidthOverride }) => {
    const { projects, activeProjectId, activeSnapshotId, activeStateId, activeElementId, selectedElementIds, selectedStateIds, setSelectedStateIds, updateState, updateStatePositions, setActiveStateId, setActiveElementId, setSelectedElementIds, enteredContainerId, setEnteredContainerId, enteredFrameId, setEnteredFrameId, editingElementId, placementSnippet, setPlacementSnippet, updateStateCode, addState, addFrame, addFrames, showCommentsInEdit, commentPlacementMode, setCommentPlacementMode, stickyPlacementMode, setStickyPlacementMode, addStickyNote, selectedTransitionId, setSelectedTransitionId, pickElementForTransitionId, setPickElementForTransitionId, pickStateForTransitionId, setPickStateForTransitionId, isReadOnly } = useProject();
    // Destructured here (not lower down) so the Group/Flex-Group keydown effect
    // can list `activeAdapter` / `groupDefaults` in its dependency array without
    // hitting the temporal dead zone.
    const { iframeFrames, activeAdapter, groupDefaults } = useDesignSystem();
    const project = projects.find(b => b.id === activeProjectId);
    const currentDataSource = activeSnapshotId ? project?.snapshots?.find(s => s.id === activeSnapshotId)?.data : project;
    const isViewerMode = isReadOnly;
    const showComments = isViewerMode || showCommentsInEdit || commentPlacementMode;
    const snapshotComments = useMemo(
        () => (project?.comments || []),
        [project?.comments]
    );
    const canvasAreaRef = useRef<HTMLDivElement>(null);
    const transformLayerRef = useRef<HTMLDivElement>(null);
    const isDraggingRef = useRef(false);
    // Real content extent (frames + canvas elements) for zoom-to-fit. Kept in
    // sync with `layout.bounds` below; read at fit-time. See useCanvasTransform.
    const contentBoundsRef = useRef<{ width: number; height: number } | null>(null);
    // Element clipboard: holds N snippets in document order plus iframe-local
    // offsets relative to the first snippet's rect, captured at copy time so
    // canvas-paste can drop a multi-element copy as a cluster instead of
    // collapsing it onto a single point.
    const elementClipboardRef = useRef<{
        snippets: string[];
        offsets: Array<{ dx: number; dy: number; width: number; height: number }>;
    } | null>(null);

    const {
        transform: canvasTransform,
        transformStyle,
        isAnimating,
        cursorStyle,
        spaceHeld,
        centerOnFrame,
        centerOnRect,
        resetView,
        zoomIn,
        zoomOut,
        setTransform,
        zoomToFit,
    } = useCanvasTransform({ canvasAreaRef, transformLayerRef, isDraggingRef, contentBoundsRef });
    // Read inside pointer handlers without re-binding them every space toggle.
    const spaceHeldRef = useRef(spaceHeld);
    useEffect(() => { spaceHeldRef.current = spaceHeld; }, [spaceHeld]);

    // Presence: track mouse cursor in world coords and write to shared ref.
    const { cursorRef } = usePresenceContext();
    const liveTransformRef = useRef(canvasTransform);
    useEffect(() => { liveTransformRef.current = canvasTransform; }, [canvasTransform]);

    const handleCanvasMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
        const rect = canvasAreaRef.current?.getBoundingClientRect();
        if (!rect) return;
        const t = liveTransformRef.current;
        cursorRef.current = {
            x: (e.clientX - rect.left - t.x) / t.scale,
            y: (e.clientY - rect.top - t.y) / t.scale,
        };
    }, [cursorRef]);

    // Ghost-preview rectangle shown during a drag that would create a new
    // floating canvas element (drag out of a frame, or palette-to-canvas).
    // Source is the shared channel on canvasDragRegistry, so all drag
    // surfaces can contribute without extra plumbing.
    const [canvasDropPreview, setCanvasDropPreview] = useState<CanvasDropPreview | null>(null);
    useEffect(() => subscribeCanvasDropPreview(setCanvasDropPreview), []);

    // Stable host-viewport → canvas-local coordinate inversion. Lives at the
    // Canvas component scope (where `canvasAreaRef` and the live transform
    // both exist) and is threaded down to `StateFrame` so a drop on empty
    // canvas can mint a floating element at the right place. Also registered
    // on the drag registry so surfaces outside the StateFrame tree (e.g.
    // component palette) can use it without prop drilling.
    const clientToCanvas = useCallback((clientX: number, clientY: number): { x: number; y: number } => {
        const rect = canvasAreaRef.current?.getBoundingClientRect();
        if (!rect) return { x: clientX, y: clientY };
        const t = liveTransformRef.current;
        return {
            x: (clientX - rect.left - t.x) / t.scale,
            y: (clientY - rect.top - t.y) / t.scale,
        };
    }, []);
    useEffect(() => {
        registerCanvasConverter(clientToCanvas);
        return () => registerCanvasConverter(null);
    }, [clientToCanvas]);

    // Canvas-side half of palette drag-and-drop: the editor's Components tab
    // forwards the drag over the command port; this runs the drop machinery
    // against the canvas-side frame registry. See usePaletteDrag.
    usePaletteDrag();
    // Native image drop / paste onto the canvas (issue #198): catches the File
    // inside the iframe, ships it to the editor for upload, and commits the
    // returned <img> snippet through the same drop machinery as the palette.
    useImageDrop();
    const handleCanvasMouseLeave = useCallback(() => { cursorRef.current = null; }, [cursorRef]);

    // Notify parent about zoom changes
    useEffect(() => {
        onZoomChange?.(canvasTransform.scale);
    }, [canvasTransform.scale, onZoomChange]);

    // Expose reset function to parent
    useEffect(() => {
        onResetZoomReady?.(resetView);
    }, [resetView, onResetZoomReady]);

    useEffect(() => {
        onZoomInReady?.(zoomIn);
    }, [zoomIn, onZoomInReady]);

    useEffect(() => {
        onZoomOutReady?.(zoomOut);
    }, [zoomOut, onZoomOutReady]);

    // Expose centerOnFrame to parent (for sidebar comment navigation)
    useEffect(() => {
        onCenterOnFrameReady?.(centerOnFrame);
    }, [centerOnFrame, onCenterOnFrameReady]);

    // Center on a single element inside a frame — the canvas half of the
    // editor's "jump to source element" affordances (issue #242). The editor
    // hands us (stateId, pid) because it can't reach the element's DOM node
    // itself: it lives inside the cross-origin canvas iframe and then inside
    // the per-state frame iframe. We resolve the rect through the frame's
    // registry entry, pan to it, and step into the frame so the canvas sits at
    // element level (the selection outline is already bridged, but at object
    // level the next click would re-select the whole frame).
    //
    // The frame's iframe may still be booting when the message lands, so retry
    // for a beat before falling back to centering the frame — a jump that does
    // nothing is exactly the bug this replaces.
    const centerOnElement = useCallback((stateId: string, pid: string, targetScale?: number) => {
        const RETRY_MS = 1000;
        const start = performance.now();
        const attempt = () => {
            const rect = getStateFrame(stateId)?.getElementRect?.(pid);
            if (rect && rect.width > 0 && rect.height > 0) {
                centerOnRect(rect, targetScale);
                setEnteredFrameId(stateId);
                return;
            }
            if (performance.now() - start < RETRY_MS) {
                requestAnimationFrame(attempt);
                return;
            }
            centerOnFrame(stateId, targetScale);
        };
        attempt();
    }, [centerOnRect, centerOnFrame, setEnteredFrameId]);

    useEffect(() => {
        onCenterOnElementReady?.(centerOnElement);
    }, [centerOnElement, onCenterOnElementReady]);

    // Toggle placement-mode cursor on body
    useEffect(() => {
        if (placementSnippet) {
            document.body.classList.add('placement-mode');
        } else {
            document.body.classList.remove('placement-mode');
        }
        return () => document.body.classList.remove('placement-mode');
    }, [placementSnippet]);

    // Keyboard shortcut: "C" toggles comment-placement mode (edit mode only, not while typing).
    useEffect(() => {
        if (isViewerMode) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'c' && e.key !== 'C') return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const t = e.target;
            if (t instanceof HTMLElement && (
                t.tagName === 'INPUT' ||
                t.tagName === 'TEXTAREA' ||
                t.tagName === 'SELECT' ||
                t.isContentEditable
            )) return;
            e.preventDefault();
            setCommentPlacementMode(!commentPlacementMode);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [isViewerMode, commentPlacementMode, setCommentPlacementMode]);

    // Keyboard shortcut: "N" toggles sticky-note placement mode.
    useEffect(() => {
        if (isViewerMode) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== 'n' && e.key !== 'N') return;
            if (e.metaKey || e.ctrlKey || e.altKey) return;
            const t = e.target;
            if (t instanceof HTMLElement && (
                t.tagName === 'INPUT' ||
                t.tagName === 'TEXTAREA' ||
                t.tagName === 'SELECT' ||
                t.isContentEditable
            )) return;
            e.preventDefault();
            setStickyPlacementMode(!stickyPlacementMode);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [isViewerMode, stickyPlacementMode, setStickyPlacementMode]);

    useEffect(() => {
        if (stickyPlacementMode) {
            document.body.classList.add('sticky-placement-mode');
        } else {
            document.body.classList.remove('sticky-placement-mode');
        }
        return () => document.body.classList.remove('sticky-placement-mode');
    }, [stickyPlacementMode]);

    // Escape cancels sticky placement
    useEffect(() => {
        if (!stickyPlacementMode) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setStickyPlacementMode(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [stickyPlacementMode, setStickyPlacementMode]);

    // Toggle comment-placement-mode cursor on body
    useEffect(() => {
        if (commentPlacementMode) {
            document.body.classList.add('comment-placement-mode');
        } else {
            document.body.classList.remove('comment-placement-mode');
        }
        return () => document.body.classList.remove('comment-placement-mode');
    }, [commentPlacementMode]);

    // Escape key: cancel placement → pop drill scope one level → deselect state.
    // Inline text editing consumes its own Escape before this listener (element-level handler).
    useEffect(() => {
        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key !== 'Escape') return;
            if (editingElementId) return;
            if (placementSnippet) {
                setPlacementSnippet(null);
                return;
            }
            if (commentPlacementMode) {
                setCommentPlacementMode(false);
                return;
            }
            if (pickElementForTransitionId) {
                setPickElementForTransitionId(null);
                return;
            }
            if (pickStateForTransitionId) {
                setPickStateForTransitionId(null);
                return;
            }
            if (selectedTransitionId) {
                setSelectedTransitionId(null);
                return;
            }
            if (enteredContainerId) {
                const activeFrame = findFrameSource(currentDataSource, activeStateId);
                const tree = activeFrame?.code ? getElementTree(activeFrame.code, activeStateId) : [];
                const chain = getAncestorChain(tree, enteredContainerId);
                const parent = chain.length >= 2 ? chain[chain.length - 2] : null;
                setEnteredContainerId(parent);
                setActiveElementId(parent);
                return;
            }
            // Figma-strict: step OUT of the entered frame (back to object level)
            // before finally deselecting it.
            if (enteredFrameId) {
                setEnteredFrameId(null);
                setActiveElementId(null);
                return;
            }
            setActiveStateId('');
            setActiveElementId(null);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [setActiveStateId, setActiveElementId, placementSnippet, setPlacementSnippet, commentPlacementMode, setCommentPlacementMode, enteredContainerId, setEnteredContainerId, enteredFrameId, setEnteredFrameId, editingElementId, currentDataSource, activeStateId, selectedTransitionId, setSelectedTransitionId, pickElementForTransitionId, setPickElementForTransitionId, pickStateForTransitionId, setPickStateForTransitionId]);

    // Element-level keybinds: copy/paste, delete, move-within-siblings.
    useEffect(() => {
        const isEditableTarget = (el: EventTarget | null) => {
            if (!(el instanceof HTMLElement)) return false;
            const tag = el.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
            if (el.isContentEditable) return true;
            return false;
        };

        // Walk the tree, returning the neighbouring sibling id (or null at tree boundaries).
        // Distinguishes "target not in this subtree" (undefined) from "found but no neighbour" (null).
        const findSiblingId = (
            items: ElementTreeItem[],
            targetId: string,
            direction: 'up' | 'down'
        ): string | null | undefined => {
            const idx = items.findIndex(i => i.id === targetId);
            if (idx !== -1) {
                const neighbour = direction === 'up' ? items[idx - 1] : items[idx + 1];
                return neighbour ? neighbour.id : null;
            }
            for (const item of items) {
                const r = findSiblingId(item.children, targetId, direction);
                if (r !== undefined) return r;
            }
            return undefined;
        };

        const handleKeyDown = (e: KeyboardEvent) => {
            if (isEditableTarget(e.target)) return;
            // Keydowns from inside a frame iframe arrive here as re-dispatched
            // synthetic events targeting `window` (IframeStateFrame's `forward`),
            // so `isEditableTarget` can't see the real edit host. Without this,
            // Backspace during an inline edit deletes the element being edited.
            if (editingElementId) return;
            if (isReadOnly) return; // snapshots / viewer role are read-only

            const project = projects.find(b => b.id === activeProjectId);
            const framework = project?.framework ?? 'react';
            const isVue = framework === 'vue';
            // Resolve against states OR canvasElements so arrow-key reorder,
            // copy/paste, and delete all work inside a floating canvas
            // element too. `updateStateCode` already routes to either.
            const state = findFrameSource(project, activeStateId);

            // Cmd/Ctrl + V — paste. Handled first (before the state guard)
            // because it's the one command that works without an active
            // frame: with nothing selected, it creates a new floating
            // canvas element at viewport center.
            if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'v') {
                const clip = elementClipboardRef.current;
                if (!clip || clip.snippets.length === 0) return;
                e.preventDefault();

                // Defer element paste one animation frame. On parent focus a
                // Cmd-V ALSO fires a `paste` event that useImageDrop may turn
                // into an image insert; that handler stamps a flag first, so if
                // an image was just pasted we skip the element paste and avoid
                // inserting BOTH a stale copied element and the image (#198).
                // In-iframe pastes fire no parent `paste`, so this simply runs a
                // frame later — imperceptible.
                requestAnimationFrame(() => {
                    if (wasImagePasteRecentlyHandled()) return;

                    if (activeElementId && state?.code) {
                        // Element selected → paste each snippet as a sibling
                        // after the active element, in copy order.
                        const newCode = clip.snippets.length > 1
                            ? (isVue
                                ? vueInsertSnippetsAtPosition(state.code, activeElementId, 'after', clip.snippets, state.id)
                                : insertSnippetsAtPosition(state.code, activeElementId, 'after', clip.snippets, state.id))
                            : (isVue
                                ? vueInsertSnippetAtPosition(state.code, activeElementId, 'after', clip.snippets[0], state.id)
                                : insertSnippetAtPosition(state.code, activeElementId, 'after', clip.snippets[0], state.id));
                        if (newCode) updateStateCode(state.id, newCode);
                        return;
                    }

                    // Empty active state frame → paste populates the frame instead
                    // of spawning floating drafts. Mirrors cross-frame drag's
                    // replace-empty path so the four "drop into empty frame"
                    // surfaces feel consistent.
                    if (state && state.kind === 'state' && !state.code.trim()) {
                        const prepFn = isVue ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
                        const treeFn = isVue ? vueGetElementTree : getElementTree;
                        const newCode = clip.snippets
                            .map(s => prepFn(s, { preservePids: false }))
                            .join('\n');
                        updateStateCode(state.id, newCode);
                        const tree = treeFn(newCode, state.id);
                        setSelectedElementIds(tree.map(node => node.id));
                        return;
                    }

                    // Nothing selected → spawn one new frame per snippet at viewport
                    // center, offset by the rects captured at copy time so a copied
                    // cluster keeps its visual layout. Pids regenerated so the new
                    // frames have their own identity even if the source is still
                    // around. (Free-floating drafts are ordinary frames now.)
                    const rect = canvasAreaRef.current?.getBoundingClientRect();
                    if (!rect) return;
                    const { x: anchorX, y: anchorY } = clientToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
                    const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
                    const orderBase = Date.now();
                    const els = clip.snippets.map((snippet, i) => {
                        const off = clip.offsets[i] ?? { dx: 0, dy: 0, width: 0, height: 0 };
                        return {
                            id: `cel-${stamp}-${i}`,
                            x: anchorX + off.dx,
                            y: anchorY + off.dy,
                            width: off.width || undefined,
                            height: off.height || undefined,
                            code: isVue ? vueRegeneratePidsInCode(snippet) : regeneratePidsInCode(snippet),
                            order: orderBase + i,
                        };
                    });
                    if (els.length === 1) {
                        addFrame(els[0]);
                    } else {
                        addFrames(els);
                    }
                });
                return;
            }

            // `T` — Text tool. Enters placement mode with a text snippet; the
            // next click on a frame drops it (as the frame's content, a child of
            // the clicked element, or a trailing sibling) exactly like a palette
            // component. Which component is inserted is configurable per-project
            // / per-workspace, falling back to a plain `<p>`. Handled before the
            // active-frame guard so it works regardless of current selection.
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 't') {
                e.preventDefault();
                // `||` (not `??`): a project field cleared to '' falls through to
                // the workspace default, then to the built-in `<p>`.
                const configuredTextTag = project?.textComponent || groupDefaults.textComponent || undefined;
                const snippet = buildTextSnippet({
                    configuredTagName: configuredTextTag ?? undefined,
                    adapter: activeAdapter,
                });
                setPlacementSnippet(snippet);
                showHint('Click a frame to place text.');
                return;
            }

            // `D` — Div tool. Mirrors the Text tool, but drops an empty generic
            // container (min-sized so it's a grabbable target) and auto-selects
            // it rather than entering inline edit. A div is intentionally a
            // plain, framework-agnostic primitive (no DS-component override).
            // Handled before the active-frame guard so it works regardless of
            // current selection.
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
                e.preventDefault();
                setPlacementSnippet(buildDivSnippet({ isVue }));
                showHint('Click a frame to place a div.');
                return;
            }

            // All other keyboard handlers below require an active frame.
            if (!state || !state.code) return;

            // Cmd/Ctrl + C
            if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
                const rawIds = selectedElementIds.length > 0
                    ? selectedElementIds
                    : (activeElementId ? [activeElementId] : []);
                if (rawIds.length === 0) return;
                const filterFn = isVue ? vueFilterToTopmost : filterToTopmost;
                const sourceFn = isVue ? vueGetElementSource : getElementSource;
                const ids = filterFn(state.code, rawIds, state.id);
                if (ids.length === 0) return;
                const idxOf = (id: string): number => {
                    const m = /-el-(\d+)$/.exec(id);
                    return m ? Number(m[1]) : -1;
                };
                const ordered = [...ids].sort((a, b) => idxOf(a) - idxOf(b));
                const snippets: string[] = [];
                for (const id of ordered) {
                    const snip = sourceFn(state.code, id, state.id);
                    if (!snip) return;
                    snippets.push(snip);
                }
                e.preventDefault();
                // Capture iframe-local rects so canvas-paste can stagger N
                // floats in their original layout. Anchor = first element;
                // missing rects fall back to (0,0) so paste still works.
                const api = getStateFrame(state.id);
                const container = api?.container as HTMLElement | undefined;
                const rectFor = (id: string) => {
                    const el = container?.querySelector(
                        `[data-element-id="${CSS.escape(id)}"]`,
                    ) as HTMLElement | null;
                    return el ? el.getBoundingClientRect() : null;
                };
                const scale = canvasTransform.scale || 1;
                const norm = (r: DOMRect | null) => r
                    ? (iframeFrames
                        ? { x: r.left, y: r.top, w: r.width, h: r.height }
                        : { x: r.left / scale, y: r.top / scale, w: r.width / scale, h: r.height / scale })
                    : null;
                const anchor = norm(rectFor(ordered[0]));
                const offsets = ordered.map(id => {
                    const n = norm(rectFor(id));
                    if (!n || !anchor) return { dx: 0, dy: 0, width: 0, height: 0 };
                    return { dx: n.x - anchor.x, dy: n.y - anchor.y, width: n.w, height: n.h };
                });
                elementClipboardRef.current = { snippets, offsets };
                if (navigator.clipboard?.writeText) {
                    // External clipboard gets the snippets joined so cross-
                    // app pastes still see something legible. Internal paste
                    // always reads from the structured ref.
                    navigator.clipboard.writeText(snippets.join('\n')).catch(() => { /* ignore — internal copy still works */ });
                }
                return;
            }

            // Cmd/Ctrl+G — Group selected siblings into a container.
            // Cmd/Ctrl+Shift+G — Flex Group (an inline-flex / configured flex container).
            // Teams pick which DS component backs each via the properties panel
            // (per-project) or workspace defaults; unset falls back to a `<div>`.
            if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                const rawIds = selectedElementIds.length > 0
                    ? selectedElementIds
                    : (activeElementId ? [activeElementId] : []);
                if (rawIds.length === 0) return;
                const flex = e.shiftKey;
                // `||` (not `??`): a project field cleared to '' must fall through
                // to the workspace default, then to the built-in `<div>`.
                const configuredTagName = flex
                    ? (project?.flexGroupComponent || groupDefaults.flexGroupComponent || undefined)
                    : (project?.groupComponent || groupDefaults.groupComponent || undefined);
                const { open, close } = buildGroupWrapper({
                    flex,
                    configuredTagName: configuredTagName ?? undefined,
                    adapter: activeAdapter,
                    isVue,
                });
                const wrapFn = isVue ? vueWrapSiblingsInContainer : wrapSiblingsInContainer;
                const result = wrapFn(state.code, rawIds, state.id, open, close);
                if (!result) {
                    showHint('Select sibling elements to group.');
                    return;
                }
                updateStateCode(state.id, result.code);
                setSelectedElementIds([result.wrapperElementId]);
                setActiveElementId(result.wrapperElementId);
                return;
            }

            // Cmd/Ctrl+Shift+U — Ungroup: lift the selected container's children
            // back into its parent and drop the container. Requires exactly one
            // element selected.
            if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'u') {
                if (selectedElementIds.length !== 1) return;
                e.preventDefault();
                const unwrapFn = isVue ? vueUnwrapContainer : unwrapContainer;
                const result = unwrapFn(state.code, selectedElementIds[0], state.id);
                if (!result) {
                    showHint('Select a container with children to ungroup.');
                    return;
                }
                updateStateCode(state.id, result.code);
                setSelectedElementIds(result.childElementIds);
                return;
            }

            // Delete / Backspace — remove all selected elements, the root included.
            // Deleting a state frame's only top-level element empties it; that's a
            // supported state (it renders as a blank artboard). Element IDs are
            // traversal-ordered and shift after each removal, so we mark every target
            // first, then loop find-by-marker + remove until none remain.
            if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.ctrlKey && !e.altKey) {
                if (selectedElementIds.length === 0) return;
                // Framework-dispatched AST helpers — same semantics, different parser.
                const markFn = isVue ? vueAddMarkerToElement : addMarkerToElement;
                const findMarkedFn = isVue ? vueFindMarkedElementId : findMarkedElementId;
                const removeFn = isVue ? vueRemoveElement : removeElement;
                // Every frame is a state now and may legitimately be emptied
                // (renders a blank artboard), so the root element is an ordinary
                // delete target — there's no canvas-element auto-collapse rule.
                const targets = selectedElementIds;
                e.preventDefault();
                const DEL_MARKER = 'data-deleting';
                let code: string | null = state.code;
                for (const id of targets) {
                    if (!code) break;
                    const marked = markFn(code, id, state.id, DEL_MARKER);
                    if (marked) code = marked;
                }
                if (!code) return;
                while (true) {
                    const id = findMarkedFn(code, state.id, DEL_MARKER);
                    if (!id) break;
                    const next = removeFn(code, id, state.id);
                    // `null` means the removal failed; an empty string is a valid result
                    // (the root was the whole source) and must be committed, not skipped.
                    if (next === null) break;
                    code = next;
                }
                updateStateCode(state.id, code);
                setActiveElementId(null);
                setSelectedElementIds([]);
                return;
            }

            // ArrowUp/Down (or ArrowLeft/Right when the parent is a flex row) —
            // swap with previous/next sibling. Since element IDs are traversal-ordered
            // (not stable), we tag the moved element with a marker so we can re-resolve
            // its new ID after the move and keep selection.
            const isVertKey = e.key === 'ArrowUp' || e.key === 'ArrowDown';
            const isHorizKey = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
            if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (isVertKey || isHorizKey)) {
                if (selectedElementIds.length === 0) return;
                // Match the key axis to the element's actual layout axis: Left/Right
                // only acts when the parent lays children out horizontally, Up/Down
                // only when vertically. Cross-axis key presses fall through to the
                // browser so Left/Right still moves the caret etc.
                const keyAxis: 'vertical' | 'horizontal' = isHorizKey ? 'horizontal' : 'vertical';
                const api = getStateFrame(state.id);
                const firstEl = api?.container.querySelector(`[data-element-id="${CSS.escape(selectedElementIds[0])}"]`) as HTMLElement | null;
                const elAxis: 'vertical' | 'horizontal' = firstEl ? detectParentAxis(firstEl) : 'vertical';
                if (elAxis !== keyAxis) return;
                const direction: 'up' | 'down' = (e.key === 'ArrowUp' || e.key === 'ArrowLeft') ? 'up' : 'down';
                const position = direction === 'up' ? 'before' : 'after';
                e.preventDefault();

                // Framework-dispatched markers + tree + reorder.
                const markFn = isVue ? vueAddMarkerToElement : addMarkerToElement;
                const findMarkedFn = isVue ? vueFindMarkedElementId : findMarkedElementId;
                const removeMarkerFn = isVue ? vueRemoveMarker : removeMarker;
                const moveFn = isVue ? vueMoveElement : moveElement;
                const treeFn = isVue ? vueGetElementTree : getElementTree;

                // Mark each selected element with a stable marker so we can re-find it
                // after IDs shift between moves.
                const SEL_PREFIX = 'data-mvsel-';
                let code: string = state.code;
                selectedElementIds.forEach((id, i) => {
                    const next = markFn(code, id, state.id, `${SEL_PREFIX}${i}`);
                    if (next) code = next;
                });

                // Process topmost-first when moving up, bottom-most first when moving down,
                // so adjacent selected elements don't collide with each other mid-move.
                const indices = selectedElementIds.map((_, i) => i);
                const order = direction === 'up' ? indices : indices.slice().reverse();

                for (const i of order) {
                    const currentId = findMarkedFn(code, state.id, `${SEL_PREFIX}${i}`);
                    if (!currentId) continue;
                    const tree = treeFn(code, state.id);
                    const siblingId = findSiblingId(tree, currentId, direction);
                    if (!siblingId) continue;
                    // Skip if the sibling is itself selected — it would just swap two
                    // selected elements within the group, leaving the group identical.
                    let siblingIsSelected = false;
                    for (let j = 0; j < selectedElementIds.length; j++) {
                        if (j === i) continue;
                        const otherId = findMarkedFn(code, state.id, `${SEL_PREFIX}${j}`);
                        if (otherId === siblingId) { siblingIsSelected = true; break; }
                    }
                    if (siblingIsSelected) continue;

                    const moved = moveFn(code, currentId, siblingId, position, state.id);
                    if (moved) code = moved;
                }

                // Re-derive selection from markers, then strip them.
                const newSelected: string[] = [];
                for (let i = 0; i < selectedElementIds.length; i++) {
                    const id = findMarkedFn(code, state.id, `${SEL_PREFIX}${i}`);
                    if (id) newSelected.push(id);
                    code = removeMarkerFn(code, `${SEL_PREFIX}${i}`);
                }
                updateStateCode(state.id, code);
                setSelectedElementIds(newSelected);
            }
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [projects, activeProjectId, activeStateId, activeElementId, selectedElementIds, isReadOnly, editingElementId, updateStateCode, setActiveElementId, setSelectedElementIds, addFrame, addFrames, clientToCanvas, setActiveStateId, activeAdapter, groupDefaults, setPlacementSnippet]);

    // Click on empty canvas area deselects (or cancels placement)
    const handleCanvasClick = (e: React.MouseEvent) => {
        // Only deselect if clicking directly on the canvas background, not on a frame
        if ((e.target as HTMLElement).closest('[id^="frame-"]')) return;
        if ((e.target as HTMLElement).closest('[data-sticky-note-id]')) return;
        // Canvas elements count as "frame" here too — a synthetic click after
        // a completed drag would otherwise deselect the element we just moved.
        if ((e.target as HTMLElement).closest('[data-canvas-element-id]')) return;
        if (stickyPlacementMode) {
            const rect = canvasAreaRef.current?.getBoundingClientRect();
            if (rect) {
                const t = liveTransformRef.current;
                const worldX = (e.clientX - rect.left - t.x) / t.scale;
                const worldY = (e.clientY - rect.top - t.y) / t.scale;
                const width = 200;
                const height = 200;
                addStickyNote({
                    id: `sticky-${Date.now()}`,
                    x: worldX - width / 2,
                    y: worldY - height / 2,
                    width,
                    height,
                    text: '',
                    color: 'yellow',
                    showSignature: true,
                });
            }
            setStickyPlacementMode(false);
            return;
        }
        if (placementSnippet) {
            // Text/Div tool on empty canvas → spawn a new frame holding the
            // primitive (mirrors how dragging a palette component onto empty
            // canvas spawns a frame). Other click-to-place snippets just cancel
            // here — they need an existing element/frame to drop onto.
            if (isTextToolSnippet(placementSnippet) || isDivToolSnippet(placementSnippet)) {
                const rect = canvasAreaRef.current?.getBoundingClientRect();
                if (rect) {
                    const tns = liveTransformRef.current;
                    const worldX = (e.clientX - rect.left - tns.x) / tns.scale;
                    const worldY = (e.clientY - rect.top - tns.y) / tns.scale;
                    const proj = projects.find(b => b.id === activeProjectId);
                    const isVueProj = (proj?.framework ?? 'react') === 'vue';
                    const prepFn = isVueProj ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
                    const code = prepFn(placementSnippet, { preservePids: false });
                    const id = newFrameId();
                    addFrame({ id, x: worldX, y: worldY, code, order: Date.now() });
                    setActiveStateId(id);
                    setEnteredFrameId(id);
                }
            }
            setPlacementSnippet(null);
            return;
        }
        setEnteredFrameId(null);
        setActiveStateId('');
        setActiveElementId(null);
        setSelectedTransitionId(null);
        setSelectedStateIds([]); // also drop any multi-frame marquee group
    };

    const [frameHeights, setFrameHeights] = useState<Map<string, number>>(new Map());
    const frameHeightsRef = useRef(frameHeights);
    frameHeightsRef.current = frameHeights;
    const frameResizeObserverRef = useRef<ResizeObserver | null>(null);
    const observedFramesRef = useRef<Map<string, HTMLElement>>(new Map());

    if (!frameResizeObserverRef.current && typeof ResizeObserver !== 'undefined') {
        frameResizeObserverRef.current = new ResizeObserver((entries) => {
            let changed = false;
            const next = new Map(frameHeightsRef.current);
            for (const entry of entries) {
                const el = entry.target as HTMLElement;
                const id = el.dataset.frameWrapperId;
                if (!id) continue;
                // Ignore heights measured while a frame shows its boot-slot
                // placeholder: an un-booted frame is collapsed to header height, and
                // letting that reshape the graph layout would make frames jump as
                // they stagger-boot. Retaining the last real content height keeps the
                // layout stable during boot.
                if (el.querySelector('[data-sc-boot-placeholder]')) {
                    continue;
                }
                const h = Math.round(entry.contentRect.height);
                if (h > 0 && next.get(id) !== h) {
                    next.set(id, h);
                    changed = true;
                }
            }
            if (changed) setFrameHeights(next);
        });
    }

    // Viewport visibility tracking via a single shared IntersectionObserver
    // (200px margin gives frames just outside the viewport a head start).
    // `null` before the first observer callback so fresh zoom-to-fit opens
    // treat all frames as visible until measured.
    const [visibleStateIds, setVisibleStateIds] = useState<Set<string> | null>(null);
    const frameIntersectionObserverRef = useRef<IntersectionObserver | null>(null);

    if (!frameIntersectionObserverRef.current && typeof IntersectionObserver !== 'undefined') {
        frameIntersectionObserverRef.current = new IntersectionObserver(
            (entries) => {
                setVisibleStateIds((prev) => {
                    const next = new Set(prev ?? []);
                    let changed = prev === null;
                    for (const entry of entries) {
                        const el = entry.target as HTMLElement;
                        const id = el.dataset.frameWrapperId;
                        if (!id) continue;
                        if (entry.isIntersecting) {
                            if (!next.has(id)) { next.add(id); changed = true; }
                        } else {
                            if (next.has(id)) { next.delete(id); changed = true; }
                        }
                    }
                    return changed ? next : prev;
                });
            },
            { root: null, rootMargin: '200px' },
        );
    }

    const frameRefCallbacksRef = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map());

    const registerFrameRef = useCallback((id: string) => {
        let cb = frameRefCallbacksRef.current.get(id);
        if (!cb) {
            cb = (el: HTMLDivElement | null) => {
                const ro = frameResizeObserverRef.current;
                const io = frameIntersectionObserverRef.current;
                const observed = observedFramesRef.current;
                const prev = observed.get(id);
                if (prev && prev !== el) {
                    ro?.unobserve(prev);
                    io?.unobserve(prev);
                    observed.delete(id);
                }
                if (el && prev !== el) {
                    el.dataset.frameWrapperId = id;
                    ro?.observe(el);
                    io?.observe(el);
                    observed.set(id, el);
                }
            };
            frameRefCallbacksRef.current.set(id, cb);
        }
        return cb;
    }, []);

    useEffect(() => {
        return () => {
            frameResizeObserverRef.current?.disconnect();
            frameResizeObserverRef.current = null;
            frameIntersectionObserverRef.current?.disconnect();
            frameIntersectionObserverRef.current = null;
            observedFramesRef.current.clear();
            frameRefCallbacksRef.current.clear();
        };
    }, []);

    // Drop measured heights, visibility entries, and cached ref callbacks for states that no longer exist.
    useEffect(() => {
        const ids = new Set((currentDataSource?.states ?? []).map((s: State) => s.id));
        for (const id of frameRefCallbacksRef.current.keys()) {
            if (!ids.has(id)) frameRefCallbacksRef.current.delete(id);
        }
        setFrameHeights(prev => {
            let changed = false;
            const next = new Map<string, number>();
            for (const [id, h] of prev) {
                if (ids.has(id)) next.set(id, h);
                else changed = true;
            }
            return changed ? next : prev;
        });
        setVisibleStateIds(prev => {
            if (!prev) return prev;
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
                if (ids.has(id)) next.add(id);
                else changed = true;
            }
            return changed ? next : prev;
        });
    }, [currentDataSource?.states]);

    const transientHint = useTransientHint();

    const layout = useGraphLayout(
        currentDataSource?.states ?? [],
        currentDataSource?.transitions ?? [],
        frameHeights
    );
    // Expose the true content extent to zoom-to-fit (read at fit-time).
    contentBoundsRef.current = layout.bounds;

    // All state frames mount and stay mounted (issue #222). We used to lazily
    // mount only frames intersecting the viewport (#158) and unmount the rest,
    // but each (re)mount re-boots a full iframe realm (react + react-live + the
    // DS bundle), so the viewport set churning under pan/zoom thrashed
    // mount<->unmount and pegged the WebKit render process into a freeze.
    // Fit-on-open already put every frame in view (so they all mounted anyway);
    // dropping the gate removes the churn. Burst cost is bounded by the
    // boot-concurrency queue (`canvasMountQueue`) and any runaway by the
    // reload-breaker (`frameLoopGuard`).

    const [readyStateIds, setReadyStateIds] = useState<Set<string>>(() => new Set());
    const handleFrameReadyChange = useCallback((stateId: string, ready: boolean) => {
        setReadyStateIds(prev => {
            const has = prev.has(stateId);
            if (ready === has) return prev;
            const next = new Set(prev);
            if (ready) next.add(stateId); else next.delete(stateId);
            return next;
        });
    }, []);
    useEffect(() => {
        const valid = new Set((currentDataSource?.states ?? []).map((s: State) => s.id));
        setReadyStateIds(prev => {
            let changed = false;
            const next = new Set<string>();
            for (const id of prev) {
                if (valid.has(id)) next.add(id); else changed = true;
            }
            return changed ? next : prev;
        });
    }, [currentDataSource?.states]);

    // States added *after* the initial render are treated as pre-ready so the
    // canvas-level overlay doesn't flash between a state being added and its
    // StateFrame's ready effect running. Initial mount is excluded so the
    // overlay still covers the first iframe load.
    const currentStateIds = useMemo(
        () => currentDataSource?.states.map((s: State) => s.id) ?? [],
        [currentDataSource?.states],
    );
    const didMountRef = useRef(false);
    const prevStateIdsRef = useRef<string[]>([]);
    const preReadyNewIds = didMountRef.current
        ? currentStateIds.filter((id) => !prevStateIdsRef.current.includes(id) && !readyStateIds.has(id))
        : [];
    useEffect(() => {
        prevStateIdsRef.current = currentStateIds;
        didMountRef.current = true;
    }, [currentStateIds]);
    // Ready-gate: every frame mounts (issue #222), but only frames currently in
    // the viewport block initial readiness (Win #6). Offscreen frames continue
    // trickle-booting in the background via `canvasMountQueue` so
    // `stateRenderStatus` and `autoHeight` stay accurate without holding the
    // loading overlay open. Before the first IntersectionObserver callback (or
    // if no frames intersect the viewport), fall back to all current frames.
    const trackedFrameIds = useMemo(() => {
        if (!visibleStateIds || visibleStateIds.size === 0) return currentStateIds;
        const visible = currentStateIds.filter((id) => visibleStateIds.has(id));
        return visible.length > 0 ? visible : currentStateIds;
    }, [currentStateIds, visibleStateIds]);
    let readyFrameCount = 0;
    for (const id of trackedFrameIds) {
        if (readyStateIds.has(id) || preReadyNewIds.includes(id)) readyFrameCount++;
    }
    const totalFrames = trackedFrameIds.length;
    // Keep the original `&& > 0` guard: with no frames we stay "not ready" and
    // lean on the 3s escape hatch / project-hydration gate (avoids a premature
    // canvas-ready on a transiently empty projection).
    const allFramesReady = iframeFrames ? (readyFrameCount >= totalFrames && totalFrames > 0) : true;

    // On open: restore the saved viewport (edit mode), else zoom-to-fit so the
    // user sees as much content as possible — then debounce-persist pan/zoom.
    // Snapshot view / read-only Play still fit-on-open but never read/write the
    // saved viewport.
    useCanvasViewportPersistence({
        projectId: activeProjectId,
        allFramesReady,
        transform: canvasTransform,
        setTransform,
        zoomToFit,
        enabled: !activeSnapshotId && !isReadOnly,
    });

    const [overlayHidden, setOverlayHidden] = useState(!iframeFrames);
    // Notify the parent (editor App.tsx) once frames are rendered so it
    // can drop its CanvasLoadingOverlay. Fires at most once per Canvas
    // mount — re-renders don't refire because the dep is the stable
    // callback ref.
    const allFramesReadyFiredRef = useRef(false);
    useEffect(() => {
        if (!allFramesReady) return;
        if (allFramesReadyFiredRef.current) return;
        allFramesReadyFiredRef.current = true;
        onAllFramesReady?.();
    }, [allFramesReady, onAllFramesReady]);
    // Stream per-frame ready progress to the editor while frames are still
    // booting. Skips the legacy non-iframe path (overlay isn't visible
    // there anyway) and stops once `allFramesReady` flips — at that point
    // `onAllFramesReady` carries the terminal signal.
    useEffect(() => {
        if (!iframeFrames) return;
        if (totalFrames === 0) return;
        onFrameProgress?.(readyFrameCount, totalFrames);
    }, [iframeFrames, readyFrameCount, totalFrames, onFrameProgress]);
    // The in-canvas loading overlay is an *initial-load* affordance only. Once
    // dismissed it stays dismissed: adding a state later briefly flips
    // `allFramesReady` false while the new frame boots, and we must not re-show
    // the full-canvas spinner each time.
    const overlayDismissedRef = useRef(!iframeFrames);
    useEffect(() => {
        if (!iframeFrames || overlayDismissedRef.current) { setOverlayHidden(true); return; }
        if (allFramesReady) { setOverlayHidden(true); overlayDismissedRef.current = true; return; }
        setOverlayHidden(false);
        // Escape hatch: if a frame never reports ready (e.g. broken CDN), hide
        // after 3s so the user isn't stranded behind the spinner.
        const timer = setTimeout(() => {
            setOverlayHidden(true);
            overlayDismissedRef.current = true;
            // Also release the EDITOR's overlay — otherwise a single broken
            // frame that never flips `allFramesReady` holds the whole editor
            // hostage at "Preparing canvas…" forever (issue #227). The broken
            // frame then shows its error inline on the canvas (where
            // `_status.md` reporting handles it) instead of dead-ending the
            // editor. Guarded by the same once-ref the ready path uses so we
            // never double-fire if the frame later recovers.
            if (!allFramesReadyFiredRef.current) {
                allFramesReadyFiredRef.current = true;
                onAllFramesReady?.();
            }
        }, 3000);
        return () => clearTimeout(timer);
    }, [iframeFrames, allFramesReady, onAllFramesReady]);

    // ---- Draggable state frames + marquee multi-select (issue #98) ----
    // Live offset applied to the moving frames' wrappers during a name-drag;
    // null when idle. A rubber-band marquee, also in world coords. Both are
    // mirrored to refs so the window-level pointer handlers read the latest
    // without re-binding every render.
    const [frameDrag, setFrameDrag] = useState<{ ids: Set<string>; dx: number; dy: number } | null>(null);
    // Live absolute box of the single frame being resized (world units); null
    // when idle. Mutually exclusive with frameDrag — a pointerdown either grabs
    // the name (move) or a handle (resize), never both.
    const [frameResize, setFrameResize] = useState<{ id: string; x: number; y: number; width: number; height: number; chromeH: number } | null>(null);
    const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
    // Figma-style alignment guides drawn during a frame move (world coords).
    const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
    const layoutRef = useRef(layout);
    layoutRef.current = layout;
    const selectedStateIdsRef = useRef(selectedStateIds);
    selectedStateIdsRef.current = selectedStateIds;
    const pickStateForTransitionIdRef = useRef(pickStateForTransitionId);
    pickStateForTransitionIdRef.current = pickStateForTransitionId;
    const FRAME_DRAG_THRESHOLD = 4;
    // Snap distance for alignment guides, in screen px (divided by zoom at use).
    const SNAP_THRESHOLD_PX = 6;

    // Intercept (capture-phase) the synthetic click that fires right after a
    // real drag/marquee so it doesn't re-select via the name's onClick or
    // deselect via handleCanvasClick. Self-cleaning, with a macrotask safety
    // net in case no click materializes (drag released off-target).
    const suppressNextClick = useCallback(() => {
        const handler = (ev: MouseEvent) => {
            ev.stopPropagation();
            ev.preventDefault();
            cleanup();
        };
        const cleanup = () => window.removeEventListener('click', handler, true);
        window.addEventListener('click', handler, true);
        setTimeout(cleanup, 0);
    }, []);

    const activeDragCleanupRef = useRef<(() => void) | null>(null);
    useEffect(() => () => {
        activeDragCleanupRef.current?.();
    }, []);

    // Drag the *name* of a frame to reposition it. If the grabbed frame is
    // part of the current multi-selection, the whole group moves by the same
    // delta; otherwise it becomes the sole selection and moves alone.
    const beginFrameNameDrag = useCallback((stateId: string, e: React.PointerEvent) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        // A pending transition pick consumes the click — don't hijack it.
        if (pickStateForTransitionIdRef.current) return;
        e.stopPropagation();
        activeDragCleanupRef.current?.();

        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const group = selectedStateIdsRef.current;
        const ids = group.length >= 2 && group.includes(stateId) ? [...group] : [stateId];
        const movingIds = new Set(ids);
        // Snapshot the moving frames' base rects and every other frame's rect
        // once at drag start — snapping aligns the moving group against where
        // everything else currently sits.
        const baseRects = new Map<string, SnapRect>();
        const staticRects: SnapRect[] = [];
        for (const [id, pos] of layoutRef.current.positions) {
            const rect = { x: pos.x, y: pos.y, width: pos.width, height: pos.height };
            if (movingIds.has(id)) baseRects.set(id, rect);
            else staticRects.push(rect);
        }
        let moved = false;
        let snappedDx = 0;
        let snappedDy = 0;
        let latestClientX = startClientX;
        let latestClientY = startClientY;
        let latestAltKey = e.altKey;
        let rafId: number | null = null;
        isDraggingRef.current = true;

        const computeSnappedDelta = (clientX: number, clientY: number, altKey: boolean) => {
            const scale = liveTransformRef.current.scale || 1;
            const rawDx = (clientX - startClientX) / scale;
            const rawDy = (clientY - startClientY) / scale;
            // Bounding box of the moving group at the proposed (unsnapped) spot.
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const r of baseRects.values()) {
                minX = Math.min(minX, r.x + rawDx);
                minY = Math.min(minY, r.y + rawDy);
                maxX = Math.max(maxX, r.x + rawDx + r.width);
                maxY = Math.max(maxY, r.y + rawDy + r.height);
            }
            // Alt bypasses snapping (Figma convention).
            const snap = altKey
                ? { adjustX: 0, adjustY: 0, guides: [] as SnapGuide[] }
                : computeSnap({ x: minX, y: minY, width: maxX - minX, height: maxY - minY }, staticRects, SNAP_THRESHOLD_PX / scale);
            return {
                dx: rawDx + snap.adjustX,
                dy: rawDy + snap.adjustY,
                guides: snap.guides,
            };
        };

        const flushFrame = () => {
            rafId = null;
            if (!moved) return;
            const res = computeSnappedDelta(latestClientX, latestClientY, latestAltKey);
            snappedDx = res.dx;
            snappedDy = res.dy;
            setFrameDrag({ ids: movingIds, dx: snappedDx, dy: snappedDy });
            setSnapGuides(res.guides);
        };

        const onMove = (ev: PointerEvent) => {
            latestClientX = ev.clientX;
            latestClientY = ev.clientY;
            latestAltKey = ev.altKey;
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            if (!moved) return;
            if (rafId === null) {
                rafId = requestAnimationFrame(flushFrame);
            }
        };
        const detach = () => {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('keydown', onKey);
            isDraggingRef.current = false;
            if (activeDragCleanupRef.current === detach) activeDragCleanupRef.current = null;
        };
        const cleanup = () => {
            detach();
            setSnapGuides([]);
        };
        const onUp = (ev: PointerEvent) => {
            // Flush the final pointer position synchronously so drops are exact
            // even when pointermove/pointerup arrive after the last rAF tick.
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            if (moved) {
                const finalRes = computeSnappedDelta(ev.clientX, ev.clientY, ev.altKey);
                snappedDx = finalRes.dx;
                snappedDy = finalRes.dy;
            }
            cleanup();
            if (moved) {
                const moves = ids
                    .map((id) => {
                        const base = baseRects.get(id);
                        return base ? { id, x: base.x + snappedDx, y: base.y + snappedDy } : null;
                    })
                    .filter((m): m is { id: string; x: number; y: number } => m !== null);
                if (moves.length > 0) updateStatePositions(moves);
                suppressNextClick();
            }
            setFrameDrag(null);
        };
        const onCancel = () => {
            cleanup();
            setFrameDrag(null);
        };
        const onKey = (ke: KeyboardEvent) => {
            if (ke.key === 'Escape') { cleanup(); setFrameDrag(null); }
        };
        activeDragCleanupRef.current = detach;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey);
    }, [isReadOnly, updateStatePositions, suppressNextClick]);

    // Figma-style frame resize. Driven from here (not StateFrame) because a
    // NW/N/W handle — and Alt-from-centre on any handle — moves the frame's
    // x/y, which lives on the wrapper at this level. The opposite edge stays
    // anchored; Shift locks the aspect ratio; Alt resizes symmetrically about
    // the centre; the dragged edge snaps to neighbouring frames. Commits the
    // new {x,y,width,height} in one updateState call = one undo step.
    const beginFrameResize = useCallback((stateId: string, handle: ResizeHandle, e: React.PointerEvent, startSize: { width: number; height: number } | null) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        if (pickStateForTransitionIdRef.current) return;
        e.stopPropagation();
        e.preventDefault();
        activeDragCleanupRef.current?.();

        const pos = layoutRef.current.positions.get(stateId);
        if (!pos) return;
        // We resize (and store) the ARTBOARD: x/y are the frame's top-left in
        // world coords (= pos), but width/height are the canvas-container's own
        // size. pos.height is the footprint (artboard + name-row + padding), so
        // start from the measured artboard size to avoid a chrome-sized jump.
        const artW = startSize?.width ?? pos.width;
        const artH = startSize?.height ?? pos.height;
        const start = { x: pos.x, y: pos.y, width: artW, height: artH };
        const aspect = start.height !== 0 ? start.width / start.height : 1;
        const active = edgesForHandle(handle);
        const MIN = 24;
        // Constant chrome the layout footprint carries over the artboard. Used
        // only to snap in footprint space, so the dragged artboard edge aligns
        // to neighbours' footprint edges exactly like the move path does.
        const chromeH = Math.max(0, pos.height - artH);
        const chromeW = Math.max(0, pos.width - artW);

        // Every other frame's footprint rect, for edge snapping.
        const staticRects: SnapRect[] = [];
        for (const [id, p] of layoutRef.current.positions) {
            if (id !== stateId) staticRects.push({ x: p.x, y: p.y, width: p.width, height: p.height });
        }

        const startClientX = e.clientX;
        const startClientY = e.clientY;
        let moved = false;
        let lastClientX = startClientX;
        let lastClientY = startClientY;
        let shiftHeld = e.shiftKey;
        let altHeld = e.altKey;
        let last = { ...start };
        let rafId: number | null = null;
        isDraggingRef.current = true;

        // Resolve a proposed box from raw world-space deltas + modifier state.
        // The opposite edge of the handle is the anchor; the moving origin is
        // re-derived from it after clamping, so the frame can't invert.
        const compute = (rawDx: number, rawDy: number, lockRatio: boolean, fromCenter: boolean) => {
            const right0 = start.x + start.width;
            const bottom0 = start.y + start.height;
            const cx = start.x + start.width / 2;
            const cy = start.y + start.height / 2;
            let width = start.width;
            let height = start.height;
            if (active.left || active.right) {
                const d = fromCenter ? 2 * (active.right ? rawDx : -rawDx) : (active.right ? rawDx : -rawDx);
                width = Math.max(MIN, start.width + d);
            }
            if (active.top || active.bottom) {
                const d = fromCenter ? 2 * (active.bottom ? rawDy : -rawDy) : (active.bottom ? rawDy : -rawDy);
                height = Math.max(MIN, start.height + d);
            }
            if (lockRatio) {
                const horiz = active.left || active.right;
                const vert = active.top || active.bottom;
                if (horiz && vert) {
                    // Corner: the axis with the larger pointer travel drives.
                    if (Math.abs(rawDx) >= Math.abs(rawDy)) height = Math.max(MIN, width / aspect);
                    else width = Math.max(MIN, height * aspect);
                } else if (horiz) {
                    height = Math.max(MIN, width / aspect);
                } else if (vert) {
                    width = Math.max(MIN, height * aspect);
                }
            }
            // Re-derive origin. An un-dragged axis (or one only changed by the
            // aspect lock) centres on the original centre — a no-op when its
            // size didn't change, and correct symmetric growth when it did.
            let x: number, y: number;
            if (fromCenter) { x = cx - width / 2; y = cy - height / 2; }
            else {
                x = active.left ? right0 - width : active.right ? start.x : cx - width / 2;
                y = active.top ? bottom0 - height : active.bottom ? start.y : cy - height / 2;
            }
            return { x, y, width, height };
        };

        const resolveBox = () => {
            const scale = liveTransformRef.current.scale || 1;
            const rawDx = (lastClientX - startClientX) / scale;
            const rawDy = (lastClientY - startClientY) / scale;
            let box = compute(rawDx, rawDy, shiftHeld, altHeld);
            let guides: SnapGuide[] = [];
            // Snap the dragged edge to neighbours (skipped while the ratio is
            // locked, so snapping can't fight the proportion). The edge moves
            // 1:1 with the raw delta in every mode, so folding the snap
            // adjustment back into the delta lands it exactly — same trick the
            // move path uses.
            if (!shiftHeld) {
                // Snap in footprint space (artboard box + chrome) so the dragged
                // edge aligns to neighbours' footprint edges; the moving edge
                // tracks the raw delta 1:1, so folding the adjustment back in
                // lands it exactly. Width chrome is ~0 (header is full-width).
                const footprintBox = { x: box.x, y: box.y, width: box.width + chromeW, height: box.height + chromeH };
                const snap = computeResizeSnap(footprintBox, active, staticRects, SNAP_THRESHOLD_PX / scale);
                if (snap.adjustX !== 0 || snap.adjustY !== 0) {
                    box = compute(rawDx + snap.adjustX, rawDy + snap.adjustY, shiftHeld, altHeld);
                }
                guides = snap.guides;
            }
            last = box;
            return { box, guides };
        };

        const apply = () => {
            const { box, guides } = resolveBox();
            setFrameResize({ id: stateId, x: box.x, y: box.y, width: box.width, height: box.height, chromeH });
            setSnapGuides(guides);
        };

        const scheduleApply = () => {
            if (rafId === null) {
                rafId = requestAnimationFrame(() => {
                    rafId = null;
                    if (moved) apply();
                });
            }
        };

        const detach = () => {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('keyup', onKey);
            isDraggingRef.current = false;
            if (activeDragCleanupRef.current === detach) activeDragCleanupRef.current = null;
        };
        const cleanup = () => {
            detach();
            setSnapGuides([]);
        };
        const onMove = (ev: PointerEvent) => {
            lastClientX = ev.clientX;
            lastClientY = ev.clientY;
            shiftHeld = ev.shiftKey;
            altHeld = ev.altKey;
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            if (moved) scheduleApply();
        };
        const onUp = (ev: PointerEvent) => {
            lastClientX = ev.clientX;
            lastClientY = ev.clientY;
            shiftHeld = ev.shiftKey;
            altHeld = ev.altKey;
            if (!moved && Math.hypot(ev.clientX - startClientX, ev.clientY - startClientY) >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            if (moved) resolveBox();
            cleanup();
            if (moved) {
                updateState(stateId, {
                    x: Math.round(last.x),
                    y: Math.round(last.y),
                    width: Math.round(last.width),
                    height: Math.round(last.height),
                });
                suppressNextClick();
            }
            setFrameResize(null);
        };
        const onCancel = () => {
            cleanup();
            setFrameResize(null);
        };
        // Toggling Shift/Alt mid-drag re-resolves the box without mouse motion.
        const onKey = (ke: KeyboardEvent) => {
            if (ke.key === 'Escape') { cleanup(); setFrameResize(null); return; }
            shiftHeld = ke.shiftKey;
            altHeld = ke.altKey;
            if (moved) scheduleApply();
        };
        activeDragCleanupRef.current = detach;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey);
        window.addEventListener('keyup', onKey);
    }, [isReadOnly, updateState, suppressNextClick]);

    // Plain left-drag on empty canvas draws a marquee; on release every frame
    // whose rect intersects it becomes selected.
    const beginMarquee = useCallback((e: React.PointerEvent) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        if (spaceHeldRef.current) return; // space+left-drag is a pan
        const target = e.target as HTMLElement;
        if (target.closest('[id^="frame-"]')) return;
        if (target.closest('[data-sticky-note-id]')) return;
        if (target.closest('[data-canvas-element-id]')) return;
        if (stickyPlacementMode || placementSnippet || commentPlacementMode) return;
        activeDragCleanupRef.current?.();

        const start = clientToCanvas(e.clientX, e.clientY);
        let moved = false;
        let latestClientX = e.clientX;
        let latestClientY = e.clientY;
        let rafId: number | null = null;
        setMarquee({ x0: start.x, y0: start.y, x1: start.x, y1: start.y });
        isDraggingRef.current = true;

        const flushMarquee = () => {
            rafId = null;
            const p = clientToCanvas(latestClientX, latestClientY);
            const scale = liveTransformRef.current.scale || 1;
            if (!moved && Math.hypot(p.x - start.x, p.y - start.y) * scale >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            setMarquee({ x0: start.x, y0: start.y, x1: p.x, y1: p.y });
        };

        const onMove = (ev: PointerEvent) => {
            latestClientX = ev.clientX;
            latestClientY = ev.clientY;
            if (rafId === null) {
                rafId = requestAnimationFrame(flushMarquee);
            }
        };
        const detach = () => {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onCancel);
            window.removeEventListener('keydown', onKey);
            isDraggingRef.current = false;
            if (activeDragCleanupRef.current === detach) activeDragCleanupRef.current = null;
        };
        const onUp = (ev: PointerEvent) => {
            const end = clientToCanvas(ev.clientX, ev.clientY);
            const scale = liveTransformRef.current.scale || 1;
            if (!moved && Math.hypot(end.x - start.x, end.y - start.y) * scale >= FRAME_DRAG_THRESHOLD) {
                moved = true;
            }
            detach();
            setMarquee(null);
            if (!moved) return; // a plain click — let handleCanvasClick deselect
            const rx0 = Math.min(start.x, end.x);
            const ry0 = Math.min(start.y, end.y);
            const rx1 = Math.max(start.x, end.x);
            const ry1 = Math.max(start.y, end.y);
            const hits: string[] = [];
            for (const [id, pos] of layoutRef.current.positions) {
                if (pos.x < rx1 && pos.x + pos.width > rx0 && pos.y < ry1 && pos.y + pos.height > ry0) {
                    hits.push(id);
                }
            }
            setSelectedStateIds(hits);
            suppressNextClick();
        };
        const onCancel = () => {
            detach();
            setMarquee(null);
        };
        const onKey = (ke: KeyboardEvent) => {
            if (ke.key === 'Escape') { detach(); setMarquee(null); }
        };
        activeDragCleanupRef.current = detach;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
        window.addEventListener('keydown', onKey);
    }, [isReadOnly, clientToCanvas, setSelectedStateIds, suppressNextClick, stickyPlacementMode, placementSnippet, commentPlacementMode]);

    if (!currentDataSource || currentDataSource.states.length === 0) {
        // The same elements as below, so zoom keeps working when a frame is added.
        return (
            <Stack grow width="100%" minHeight={0}>
                <CanvasViewport ref={canvasAreaRef}>
                    {currentDataSource && (
                        <Stack height="100%" align="center" justify="center" gap={3}>
                            <Text tone="secondary">There are no frames.</Text>
                            {!isReadOnly && !activeSnapshotId && (
                                <Button
                                    onClick={() => addState({ id: `frame-${crypto.randomUUID()}`, name: 'New frame', nodes: [] })}
                                >
                                    Add frame
                                </Button>
                            )}
                        </Stack>
                    )}
                </CanvasViewport>
            </Stack>
        );
    }

    return (
        <Stack grow width="100%" minHeight={0}>
            <CanvasViewport
                ref={canvasAreaRef}
                cursor={cursorStyle}
                onClick={handleCanvasClick}
                onPointerDown={beginMarquee}
                onMouseDown={(e) => { if (e.button === 1) e.preventDefault(); }}
                onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
                onMouseMove={handleCanvasMouseMove}
                onMouseLeave={handleCanvasMouseLeave}
            >
                {/* Transform layer: everything inside pans and zooms together */}
                {/* Deliberately NOT sized to the content bounds. Frames are
                    position:absolute, so they render at their world coords
                    regardless of this element's own box. A content-sized layer
                    exceeded the browser's max composited-layer size on large
                    canvases (~20 desktop-width frames span >16k px), which with
                    `will-change: transform` corrupted the transformed
                    coordinates in Chrome/Firefox and made cursor-anchored zoom
                    drift toward the edges. The layer stays viewport-sized. */}
                <CanvasTransformLayer ref={transformLayerRef} transform={transformStyle} animating={isAnimating}>
                    {showTransitions && currentDataSource.transitions && currentDataSource.transitions.length > 0 && (
                        <TransitionOverlay
                            transitions={currentDataSource.transitions}
                            states={currentDataSource.states}
                            transformLayerRef={transformLayerRef}
                            activeStateId={activeStateId}
                            measureToken={frameResize ?? frameDrag ?? layout.positions}
                        />
                    )}
                    {currentDataSource.states.map((state: State) => {
                        const pos = layout.positions.get(state.id);
                        if (!pos) return null;
                        // Offset the wrapper live so a name-drag tracks the
                        // cursor (and arrows, re-derived from DOM rects, follow).
                        const dragging = frameDrag?.ids.has(state.id);
                        // A live resize drives the wrapper's x/y/width directly
                        // (height flows through the container via resizeOverride).
                        const resizing = frameResize?.id === state.id ? frameResize : null;
                        // Handles only on a lone object-level selection, and not
                        // while the frame is entered for element editing.
                        const showResizeHandles =
                            (state.id === activeStateId || selectedStateIds.includes(state.id))
                            && enteredFrameId !== state.id
                            && selectedStateIds.length <= 1;
                        return (
                            <Stack
                                key={state.id}
                                ref={registerFrameRef(state.id)}
                                style={{
                                    position: 'absolute',
                                    left: resizing ? resizing.x : (dragging ? pos.x + frameDrag!.dx : pos.x),
                                    top: resizing ? resizing.y : (dragging ? pos.y + frameDrag!.dy : pos.y),
                                    width: resizing ? resizing.width : pos.width,
                                }}
                            >
                                <StateFrame
                                    state={state}
                                    isActive={state.id === activeStateId}
                                    isSelected={selectedStateIds.includes(state.id)}
                                    isViewerMode={isViewerMode}
                                    showComments={showComments}
                                    snapshotComments={snapshotComments}
                                    viewerWidthOverride={viewerWidthOverride}
                                    canvasScale={canvasTransform.scale}
                                    clientToCanvas={clientToCanvas}
                                    onReadyChange={handleFrameReadyChange}
                                    onNamePointerDown={beginFrameNameDrag}
                                    onResizePointerDown={beginFrameResize}
                                    resizeOverride={resizing ? { width: resizing.width, height: resizing.height } : null}
                                    showResizeHandles={showResizeHandles}
                                    isVisible={visibleStateIds === null ? true : visibleStateIds.has(state.id)}
                                />
                            </Stack>
                        );
                    })}
                    {marquee && (
                        <MarqueeRect
                            left={Math.min(marquee.x0, marquee.x1)}
                            top={Math.min(marquee.y0, marquee.y1)}
                            width={Math.abs(marquee.x1 - marquee.x0)}
                            height={Math.abs(marquee.y1 - marquee.y0)}
                        />
                    )}
                    {snapGuides.map((g, i) => (
                        <SnapGuideLine
                            key={`snap-${i}`}
                            left={g.axis === 'x' ? g.pos : g.start}
                            top={g.axis === 'x' ? g.start : g.pos}
                            width={g.axis === 'x' ? 1 / canvasTransform.scale : g.end - g.start}
                            height={g.axis === 'x' ? g.end - g.start : 1 / canvasTransform.scale}
                        />
                    ))}
                    {/* Live W × H readout, glued just outside the SE corner of
                        the frame being resized. Sized in screen px so it stays
                        constant at any zoom. */}
                    {frameResize && (
                        <SizeReadout
                            x={frameResize.x + frameResize.width}
                            // y is the wrapper top; add the artboard height + chrome to
                            // land the chip just below the whole frame.
                            y={frameResize.y + frameResize.height + frameResize.chromeH}
                            scale={canvasTransform.scale || 1}
                        >
                            {Math.round(frameResize.width)} × {Math.round(frameResize.height)}
                        </SizeReadout>
                    )}
                    <StickyNotesLayer
                        notes={(activeSnapshotId ? [] : project?.stickyNotes ?? [])}
                        scale={canvasTransform.scale}
                        isViewerMode={isViewerMode}
                    />
                    {/* Canvas-level drop preview: a static outline at the
                        cursor, inside the transform layer so it shares canvas
                        coords (pans/zooms with the canvas). Deliberately NOT a
                        live iframe — see CanvasDropPreviewGhost for why. */}
                    {canvasDropPreview && (
                        <CanvasDropPreviewGhost preview={canvasDropPreview} />
                    )}
                </CanvasTransformLayer>

                {/* Masks the ~1s flash of unstyled iframe content on first load. */}
                <CanvasLoadingOverlay hidden={overlayHidden} />

                {/* Presence overlays (peer cursors + remote selection outlines) */}
                <PeerSelectionOverlay canvasAreaRef={canvasAreaRef} />
                <CanvasCursorsOverlay transform={canvasTransform} />

                {/* Placement mode banner */}
                {placementSnippet && (
                    <CanvasBanner
                        tone="accent"
                        action={<Button size="sm" onClick={() => setPlacementSnippet(null)}>Cancel</Button>}
                    >
                        Click an element to place component
                    </CanvasBanner>
                )}

                {stickyPlacementMode && (
                    <CanvasBanner
                        tone="accent"
                        action={<Button size="sm" onClick={() => setStickyPlacementMode(false)}>Cancel</Button>}
                    >
                        Click on the canvas to place a sticky note
                    </CanvasBanner>
                )}

                {transientHint && (
                    <CanvasBanner key={transientHint.at} passive>
                        {transientHint.text}
                    </CanvasBanner>
                )}
            </CanvasViewport>

            {/* The Undo/Redo + Add-state/comment/sticky action bars that used to
                float in the bottom-left/right corners moved into the editor-side
                bottom-center PanelDock so the canvas chrome reads as one cluster
                (they're driven directly via the editor's ProjectContext). */}
        </Stack>
    );
};
