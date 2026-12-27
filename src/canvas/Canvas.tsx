// Isolated canvas-origin surface. Floating chrome (Code/Layers windows,
// Undo/Redo, and the PanelDock) renders editor-side and talks to this surface
// over the MessageChannel bridge.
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
import {
    IFRAME_COPY_EVENT,
    IFRAME_PASTE_EVENT,
    prepareExternalPaste,
    type IframeCopyEvent,
    type IframePasteEvent,
} from '../utils/externalPaste';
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
    /** Element-level sibling of onCenterOnFrameReady for cross-origin `scroll-to-element`. */
    onCenterOnElementReady?: (fn: (stateId: string, pid: string, targetScale?: number) => void) => void;
    /** Fired when every visible state-frame iframe has reported ready. */
    onAllFramesReady?: () => void;
    /** Streams `(ready, total)` frame counts to the editor while frames boot. */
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
 * Chrome wrapper around `<FrameBody />` (header, artboard outline, resize handles).
 * Resize is driven at the Canvas level (`beginFrameResize`) because NW/N/W and
 * Alt-center drags also move the wrapper's x/y; live size flows back via `resizeOverride`.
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
    // `startSize` is the measured artboard size in world units (layout's pos.height
    // includes header/padding chrome).
    onResizePointerDown?: (stateId: string, handle: ResizeHandle, e: React.PointerEvent, startSize: { width: number; height: number } | null) => void,
    resizeOverride?: { width: number; height: number } | null,
    showResizeHandles?: boolean,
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
    // Set by the PR-review render agent on frames modified by the PR.
    const prChange = state.prChange;
    const frameRef = useRef<HTMLDivElement>(null);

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

    // Auto-fit unsized frames to `#frame-root` scrollHeight so tall content isn't clipped at 600px.
    const [iframeHandle, setIframeHandle] = useState<IframeReadyPayload | null>(null);
    const [autoHeight, setAutoHeight] = useState<number | null>(null);

    // Wait two RAFs so the portal has committed and CSS-in-JS styles are injected.
    useEffect(() => {
        if (state.height != null) return;
        if (!iframeHandle) return;
        let raf = 0;
        const measure = () => {
            const inner = iframeHandle.innerContainer;
            if (!inner) return;
            // `#frame-root` is height:100% of the artboard, so scrollHeight floors
            // at 600 and only grows when content overflows.
            const h = Math.round(inner.scrollHeight);
            if (h > 0) setAutoHeight((prev) => (prev === h ? prev : h));
        };
        raf = requestAnimationFrame(() => { raf = requestAnimationFrame(measure); });
        return () => cancelAnimationFrame(raf);
    }, [iframeHandle, state.code, state.height]);

    // Persist measured height once when it exceeds the 600px default (skipped
    // in viewer mode or once an explicit height is set).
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

            {/* Rendered in-flow above the artboard so the wrapper's ResizeObserver
                includes it in the layout footprint. */}
            {prChange?.summary && (
                <Stack paddingX={1}>
                    <Text size="xs" tone="secondary" lineHeight="tight">{prChange.summary}</Text>
                </Stack>
            )}

            {/* Kept outside the clipped artboard so resize handles can straddle its edges. */}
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

                {showResizeHandles && !isViewerMode && (
                    <FrameResizeHandles
                        scale={canvasScale}
                        onHandlePointerDown={(handle, e) => {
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
 * Static placeholder ghost shown while dragging a palette component over empty
 * canvas. Must NOT mount a live `IframeStateFrame`: tearing down an iframe
 * mid-boot as the cursor leaves empty canvas freezes WebKit (same lifecycle
 * issue `frameLoopGuard` guards against).
 */
const CanvasDropPreviewGhost: React.FC<{ preview: CanvasDropPreview }> = React.memo(({ preview }) => (
    <DropGhost x={preview.x} y={preview.y} width={preview.width} height={preview.height}>
        Drop to add
    </DropGhost>
));
CanvasDropPreviewGhost.displayName = 'CanvasDropPreviewGhost';

/**
 * Builds the opening/closing tag pair for Group / Flex Group. Uses the
 * configured DS component tagName if present in the active adapter, otherwise
 * falls back to `<div>` or an inline-flex `<div>`. Ignores the component's
 * default snippet body because children come from the selection.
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
    // Destructured above the keydown effect so `activeAdapter` and `groupDefaults`
    // are initialized before its dependency array.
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
    // Synced with `layout.bounds` below; read by `useCanvasTransform` on zoom-to-fit.
    const contentBoundsRef = useRef<{ width: number; height: number } | null>(null);
    // Snippets in document order plus iframe-local offsets relative to the first
    // snippet so canvas-paste preserves multi-element layout.
    const elementClipboardRef = useRef<{
        snippets: string[];
        offsets: Array<{ dx: number; dy: number; width: number; height: number }>;
        rawText: string;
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
    const spaceHeldRef = useRef(spaceHeld);
    useEffect(() => { spaceHeldRef.current = spaceHeld; }, [spaceHeld]);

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

    const [canvasDropPreview, setCanvasDropPreview] = useState<CanvasDropPreview | null>(null);
    useEffect(() => subscribeCanvasDropPreview(setCanvasDropPreview), []);

    // Host-viewport to canvas-local coordinate conversion, shared via drag registry
    // so palette/image drops can convert without prop drilling.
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

    usePaletteDrag();
    useImageDrop();
    const handleCanvasMouseLeave = useCallback(() => { cursorRef.current = null; }, [cursorRef]);

    useEffect(() => {
        onZoomChange?.(canvasTransform.scale);
    }, [canvasTransform.scale, onZoomChange]);

    useEffect(() => {
        onResetZoomReady?.(resetView);
    }, [resetView, onResetZoomReady]);

    useEffect(() => {
        onZoomInReady?.(zoomIn);
    }, [zoomIn, onZoomInReady]);

    useEffect(() => {
        onZoomOutReady?.(zoomOut);
    }, [zoomOut, onZoomOutReady]);

    useEffect(() => {
        onCenterOnFrameReady?.(centerOnFrame);
    }, [centerOnFrame, onCenterOnFrameReady]);

    // Resolves the element rect via the frame registry and centers on it,
    // retrying briefly while the frame boots before falling back to `centerOnFrame`.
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

    useEffect(() => {
        if (placementSnippet) {
            document.body.classList.add('placement-mode');
        } else {
            document.body.classList.remove('placement-mode');
        }
        return () => document.body.classList.remove('placement-mode');
    }, [placementSnippet]);

    // "C" toggles comment-placement mode in edit mode.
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

    // "N" toggles sticky-note placement mode in edit mode.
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

    useEffect(() => {
        if (!stickyPlacementMode) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setStickyPlacementMode(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [stickyPlacementMode, setStickyPlacementMode]);

    useEffect(() => {
        if (commentPlacementMode) {
            document.body.classList.add('comment-placement-mode');
        } else {
            document.body.classList.remove('comment-placement-mode');
        }
        return () => document.body.classList.remove('comment-placement-mode');
    }, [commentPlacementMode]);

    // Escape: cancel active mode -> pop drill scope -> exit entered frame -> deselect.
    // Inline text editing handles its own Escape before this listener.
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

    // Element-level keybinds: copy/paste, group/ungroup, delete, arrow reorder.
    useEffect(() => {
        const isEditableTarget = (el: EventTarget | null) => {
            if (!(el instanceof HTMLElement)) return false;
            const tag = el.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
            if (el.isContentEditable) return true;
            return false;
        };

        // Returns the neighbouring sibling id, null at tree boundaries, or undefined if not in subtree.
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

        const copySelectedElements = (): string | null => {
            const project = projects.find(b => b.id === activeProjectId);
            const framework = project?.framework ?? 'react';
            const isVue = framework === 'vue';
            const state = findFrameSource(project, activeStateId);
            if (!state || !state.code) return null;

            const rawIds = selectedElementIds.length > 0
                ? selectedElementIds
                : (activeElementId ? [activeElementId] : []);
            if (rawIds.length === 0) return null;
            const filterFn = isVue ? vueFilterToTopmost : filterToTopmost;
            const sourceFn = isVue ? vueGetElementSource : getElementSource;
            const ids = filterFn(state.code, rawIds, state.id);
            if (ids.length === 0) return null;
            const idxOf = (id: string): number => {
                const m = /-el-(\d+)$/.exec(id);
                return m ? Number(m[1]) : -1;
            };
            const ordered = [...ids].sort((a, b) => idxOf(a) - idxOf(b));
            const snippets: string[] = [];
            for (const id of ordered) {
                const snip = sourceFn(state.code, id, state.id);
                if (!snip) return null;
                snippets.push(snip);
            }

            // Capture iframe-local offsets relative to the first element for canvas-paste.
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
            const rawText = snippets.join('\n');
            elementClipboardRef.current = { snippets, offsets, rawText };
            return rawText;
        };

        const commitPasteText = (clipboardText: string): boolean => {
            if (wasImagePasteRecentlyHandled()) return false;
            const project = projects.find(b => b.id === activeProjectId);
            const framework = project?.framework ?? 'react';
            const isVue = framework === 'vue';
            const state = findFrameSource(project, activeStateId);
            const prepFn = isVue ? vuePrepareFreshFrameCode : prepareFreshFrameCode;
            const treeFn = isVue ? vueGetElementTree : getElementTree;

            const clip = elementClipboardRef.current;
            const matchesInternal =
                !!clip &&
                clip.snippets.length > 0 &&
                (clipboardText === '' || clipboardText === clip.rawText);

            if (matchesInternal && clip) {
                if (activeElementId && state?.code) {
                    const newCode = clip.snippets.length > 1
                        ? (isVue
                            ? vueInsertSnippetsAtPosition(state.code, activeElementId, 'after', clip.snippets, state.id)
                            : insertSnippetsAtPosition(state.code, activeElementId, 'after', clip.snippets, state.id))
                        : (isVue
                            ? vueInsertSnippetAtPosition(state.code, activeElementId, 'after', clip.snippets[0], state.id)
                            : insertSnippetAtPosition(state.code, activeElementId, 'after', clip.snippets[0], state.id));
                    if (newCode) updateStateCode(state.id, newCode);
                    return true;
                }

                // Empty active state frame: populate it directly instead of spawning a new frame.
                if (state && state.kind === 'state' && !state.code.trim()) {
                    const newCode = clip.snippets
                        .map(s => prepFn(s, { preservePids: false }))
                        .join('\n');
                    updateStateCode(state.id, newCode);
                    const tree = treeFn(newCode, state.id);
                    setSelectedElementIds(tree.map(node => node.id));
                    return true;
                }

                // Nothing selected: spawn one frame per snippet at viewport center
                // using the copy-time offsets, with regenerated + backfilled pids.
                const rect = canvasAreaRef.current?.getBoundingClientRect();
                if (!rect) return false;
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
                        code: prepFn(snippet, { preservePids: false }),
                        order: orderBase + i,
                    };
                });
                if (els.length === 1) {
                    addFrame(els[0]);
                } else {
                    addFrames(els);
                }
                return true;
            }

            if (!clipboardText.trim()) return false;

            const prepared = prepareExternalPaste(clipboardText, {
                framework,
                existingCode: state?.code,
            });
            if (!prepared.ok) {
                if (prepared.reason !== 'empty') {
                    showHint(prepared.message);
                }
                return false;
            }

            if (activeElementId && state?.code) {
                const newCode = isVue
                    ? vueInsertSnippetAtPosition(state.code, activeElementId, 'after', prepared.code, state.id)
                    : insertSnippetAtPosition(state.code, activeElementId, 'after', prepared.code, state.id);
                if (newCode) updateStateCode(state.id, newCode);
                return true;
            }

            if (state && state.kind === 'state' && !state.code.trim()) {
                updateStateCode(state.id, prepared.code);
                const tree = treeFn(prepared.code, state.id);
                setSelectedElementIds(tree.map(node => node.id));
                return true;
            }

            const rect = canvasAreaRef.current?.getBoundingClientRect();
            if (!rect) return false;
            const { x: anchorX, y: anchorY } = clientToCanvas(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const stamp = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
            addFrame({
                id: `cel-${stamp}-0`,
                x: anchorX,
                y: anchorY,
                code: prepared.code,
                order: Date.now(),
            });
            return true;
        };

        const handleCopy = (e: ClipboardEvent) => {
            if (isEditableTarget(e.target) || editingElementId || isReadOnly) return;
            // Let native text selection copy normally if the user highlighted text.
            if (window.getSelection()?.toString()) return;
            const rawText = copySelectedElements();
            if (rawText === null) return;
            if (e.clipboardData) {
                e.clipboardData.setData('text/plain', rawText);
                e.preventDefault();
            }
        };

        const handlePaste = (e: ClipboardEvent) => {
            if (isEditableTarget(e.target) || editingElementId || isReadOnly) return;
            const items = e.clipboardData?.items;
            if (items) {
                for (const item of Array.from(items)) {
                    if (item.kind === 'file' && item.type.startsWith('image/')) {
                        // Image paste is handled by `useImageDrop`.
                        return;
                    }
                }
            }
            const text = e.clipboardData?.getData('text/plain') ?? '';
            if (commitPasteText(text)) {
                e.preventDefault();
            }
        };

        const handleIframeCopy = (e: Event) => {
            if (editingElementId || isReadOnly) return;
            const detail = (e as IframeCopyEvent).detail;
            if (!detail) return;
            const rawText = copySelectedElements();
            if (rawText === null) return;
            detail.setText(rawText);
        };

        const handleIframePaste = (e: Event) => {
            if (editingElementId || isReadOnly) return;
            const detail = (e as IframePasteEvent).detail;
            if (!detail) return;
            if (detail.files?.some((f) => f.type.startsWith('image/'))) {
                // Image paste is handled by `useImageDrop`.
                return;
            }
            commitPasteText(detail.text ?? '');
        };

        const handleKeyDown = (e: KeyboardEvent) => {
            if (isEditableTarget(e.target)) return;
            // Iframe keydowns arrive re-dispatched on `window`, so `isEditableTarget`
            // cannot see the inline edit host.
            if (editingElementId) return;
            if (isReadOnly) return;

            const project = projects.find(b => b.id === activeProjectId);
            const framework = project?.framework ?? 'react';
            const isVue = framework === 'vue';
            const state = findFrameSource(project, activeStateId);

            // `T`: Text tool placement mode (works without an active frame).
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 't') {
                e.preventDefault();
                // Use `||` so an empty string project override falls through to workspace default.
                const configuredTextTag = project?.textComponent || groupDefaults.textComponent || undefined;
                const snippet = buildTextSnippet({
                    configuredTagName: configuredTextTag ?? undefined,
                    adapter: activeAdapter,
                });
                setPlacementSnippet(snippet);
                showHint('Click a frame to place text.');
                return;
            }

            // `D`: Div tool placement mode (plain container, works without an active frame).
            if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'd') {
                e.preventDefault();
                setPlacementSnippet(buildDivSnippet({ isVue }));
                showHint('Click a frame to place a div.');
                return;
            }

            if (!state || !state.code) return;

            // Cmd/Ctrl+C: populate in-memory clipboard without preventing default
            // so the browser's native `copy` event still fires and writes to the
            // OS clipboard via `ClipboardEvent.clipboardData` (no Permissions Policy).
            if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
                copySelectedElements();
                return;
            }

            // Cmd/Ctrl+G (Group) / Cmd/Ctrl+Shift+G (Flex Group)
            if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
                e.preventDefault();
                const rawIds = selectedElementIds.length > 0
                    ? selectedElementIds
                    : (activeElementId ? [activeElementId] : []);
                if (rawIds.length === 0) return;
                const flex = e.shiftKey;
                // Use `||` so an empty string project override falls through to workspace default.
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

            // Cmd/Ctrl+Shift+U (Ungroup)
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

            // Delete / Backspace: mark all targets first since element IDs shift on each removal.
            if ((e.key === 'Delete' || e.key === 'Backspace') && !e.metaKey && !e.ctrlKey && !e.altKey) {
                if (selectedElementIds.length === 0) return;
                const markFn = isVue ? vueAddMarkerToElement : addMarkerToElement;
                const findMarkedFn = isVue ? vueFindMarkedElementId : findMarkedElementId;
                const removeFn = isVue ? vueRemoveElement : removeElement;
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
                    // `null` means removal failed; empty string is valid (root removed).
                    if (next === null) break;
                    code = next;
                }
                updateStateCode(state.id, code);
                setActiveElementId(null);
                setSelectedElementIds([]);
                return;
            }

            // Arrow keys: reorder within siblings along the parent's layout axis.
            const isVertKey = e.key === 'ArrowUp' || e.key === 'ArrowDown';
            const isHorizKey = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
            if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey && (isVertKey || isHorizKey)) {
                if (selectedElementIds.length === 0) return;
                const keyAxis: 'vertical' | 'horizontal' = isHorizKey ? 'horizontal' : 'vertical';
                const api = getStateFrame(state.id);
                const firstEl = api?.container.querySelector(`[data-element-id="${CSS.escape(selectedElementIds[0])}"]`) as HTMLElement | null;
                const elAxis: 'vertical' | 'horizontal' = firstEl ? detectParentAxis(firstEl) : 'vertical';
                if (elAxis !== keyAxis) return;
                const direction: 'up' | 'down' = (e.key === 'ArrowUp' || e.key === 'ArrowLeft') ? 'up' : 'down';
                const position = direction === 'up' ? 'before' : 'after';
                e.preventDefault();

                const markFn = isVue ? vueAddMarkerToElement : addMarkerToElement;
                const findMarkedFn = isVue ? vueFindMarkedElementId : findMarkedElementId;
                const removeMarkerFn = isVue ? vueRemoveMarker : removeMarker;
                const moveFn = isVue ? vueMoveElement : moveElement;
                const treeFn = isVue ? vueGetElementTree : getElementTree;

                const SEL_PREFIX = 'data-mvsel-';
                let code: string = state.code;
                selectedElementIds.forEach((id, i) => {
                    const next = markFn(code, id, state.id, `${SEL_PREFIX}${i}`);
                    if (next) code = next;
                });

                // Process topmost-first when moving up, bottom-most first when moving down.
                const indices = selectedElementIds.map((_, i) => i);
                const order = direction === 'up' ? indices : indices.slice().reverse();

                for (const i of order) {
                    const currentId = findMarkedFn(code, state.id, `${SEL_PREFIX}${i}`);
                    if (!currentId) continue;
                    const tree = treeFn(code, state.id);
                    const siblingId = findSiblingId(tree, currentId, direction);
                    if (!siblingId) continue;
                    // Skip if the adjacent sibling is also part of the selection.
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
        window.addEventListener('copy', handleCopy);
        window.addEventListener('paste', handlePaste);
        window.addEventListener(IFRAME_COPY_EVENT, handleIframeCopy);
        window.addEventListener(IFRAME_PASTE_EVENT, handleIframePaste);
        return () => {
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('copy', handleCopy);
            window.removeEventListener('paste', handlePaste);
            window.removeEventListener(IFRAME_COPY_EVENT, handleIframeCopy);
            window.removeEventListener(IFRAME_PASTE_EVENT, handleIframePaste);
        };
    }, [projects, activeProjectId, activeStateId, activeElementId, selectedElementIds, isReadOnly, editingElementId, updateStateCode, setActiveElementId, setSelectedElementIds, addFrame, addFrames, clientToCanvas, setActiveStateId, activeAdapter, groupDefaults, setPlacementSnippet, canvasTransform.scale, iframeFrames]);

    const handleCanvasClick = (e: React.MouseEvent) => {
        if ((e.target as HTMLElement).closest('[id^="frame-"]')) return;
        if ((e.target as HTMLElement).closest('[data-sticky-note-id]')) return;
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
            // Text/Div tools spawn a new frame on empty canvas; other snippets cancel.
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
        setSelectedStateIds([]);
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
                // Ignore heights while a frame shows its boot placeholder so staggered
                // booting doesn't collapse the wrapper and reshape the graph layout.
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

    // `null` before the first IntersectionObserver callback so initial opens treat all frames as visible.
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
    contentBoundsRef.current = layout.bounds;

    // All state frames stay mounted; unmounting offscreen iframes under pan/zoom
    // re-boots full iframe realms and wedges WebKit. Concurrency is bounded by `canvasMountQueue`.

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

    // States added after initial mount count as pre-ready so the loading overlay
    // doesn't flash while a newly created frame boots.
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
    // Only visible frames gate initial readiness; offscreen frames boot via `canvasMountQueue`.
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
    // Require `totalFrames > 0` so a transiently empty projection doesn't fire ready prematurely.
    const allFramesReady = iframeFrames ? (readyFrameCount >= totalFrames && totalFrames > 0) : true;

    useCanvasViewportPersistence({
        projectId: activeProjectId,
        allFramesReady,
        transform: canvasTransform,
        setTransform,
        zoomToFit,
        enabled: !activeSnapshotId && !isReadOnly,
    });

    const [overlayHidden, setOverlayHidden] = useState(!iframeFrames);
    const allFramesReadyFiredRef = useRef(false);
    useEffect(() => {
        if (!allFramesReady) return;
        if (allFramesReadyFiredRef.current) return;
        allFramesReadyFiredRef.current = true;
        onAllFramesReady?.();
    }, [allFramesReady, onAllFramesReady]);
    useEffect(() => {
        if (!iframeFrames) return;
        if (totalFrames === 0) return;
        onFrameProgress?.(readyFrameCount, totalFrames);
    }, [iframeFrames, readyFrameCount, totalFrames, onFrameProgress]);
    // Initial-load overlay only; once dismissed, adding states later won't re-show it.
    const overlayDismissedRef = useRef(!iframeFrames);
    useEffect(() => {
        if (!iframeFrames || overlayDismissedRef.current) { setOverlayHidden(true); return; }
        if (allFramesReady) { setOverlayHidden(true); overlayDismissedRef.current = true; return; }
        setOverlayHidden(false);
        // Hide after 3s if a frame never reports ready (e.g. broken CDN).
        const timer = setTimeout(() => {
            setOverlayHidden(true);
            overlayDismissedRef.current = true;
            if (!allFramesReadyFiredRef.current) {
                allFramesReadyFiredRef.current = true;
                onAllFramesReady?.();
            }
        }, 3000);
        return () => clearTimeout(timer);
    }, [iframeFrames, allFramesReady, onAllFramesReady]);

    const [frameDrag, setFrameDrag] = useState<{ ids: Set<string>; dx: number; dy: number } | null>(null);
    const [frameResize, setFrameResize] = useState<{ id: string; x: number; y: number; width: number; height: number; chromeH: number } | null>(null);
    const [marquee, setMarquee] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
    const [snapGuides, setSnapGuides] = useState<SnapGuide[]>([]);
    const layoutRef = useRef(layout);
    layoutRef.current = layout;
    const selectedStateIdsRef = useRef(selectedStateIds);
    selectedStateIdsRef.current = selectedStateIds;
    const pickStateForTransitionIdRef = useRef(pickStateForTransitionId);
    pickStateForTransitionIdRef.current = pickStateForTransitionId;
    const FRAME_DRAG_THRESHOLD = 4;
    const SNAP_THRESHOLD_PX = 6;

    // Capture-phase intercept for the synthetic click after a completed drag/marquee.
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

    const beginFrameNameDrag = useCallback((stateId: string, e: React.PointerEvent) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        if (pickStateForTransitionIdRef.current) return;
        e.stopPropagation();
        activeDragCleanupRef.current?.();

        const startClientX = e.clientX;
        const startClientY = e.clientY;
        const group = selectedStateIdsRef.current;
        const ids = group.length >= 2 && group.includes(stateId) ? [...group] : [stateId];
        const movingIds = new Set(ids);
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
            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            for (const r of baseRects.values()) {
                minX = Math.min(minX, r.x + rawDx);
                minY = Math.min(minY, r.y + rawDy);
                maxX = Math.max(maxX, r.x + rawDx + r.width);
                maxY = Math.max(maxY, r.y + rawDy + r.height);
            }
            // Alt bypasses snapping.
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
            // Flush final pointer position synchronously in case pointerup arrives after the last rAF.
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

    // Frame resize: opposite edge stays anchored, Shift locks aspect ratio,
    // Alt resizes from center. Commits `{x, y, width, height}` in one `updateState`.
    const beginFrameResize = useCallback((stateId: string, handle: ResizeHandle, e: React.PointerEvent, startSize: { width: number; height: number } | null) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        if (pickStateForTransitionIdRef.current) return;
        e.stopPropagation();
        e.preventDefault();
        activeDragCleanupRef.current?.();

        const pos = layoutRef.current.positions.get(stateId);
        if (!pos) return;
        // Start from the measured artboard size (`pos.height` includes header chrome).
        const artW = startSize?.width ?? pos.width;
        const artH = startSize?.height ?? pos.height;
        const start = { x: pos.x, y: pos.y, width: artW, height: artH };
        const aspect = start.height !== 0 ? start.width / start.height : 1;
        const active = edgesForHandle(handle);
        const MIN = 24;
        const chromeH = Math.max(0, pos.height - artH);
        const chromeW = Math.max(0, pos.width - artW);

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
                    if (Math.abs(rawDx) >= Math.abs(rawDy)) height = Math.max(MIN, width / aspect);
                    else width = Math.max(MIN, height * aspect);
                } else if (horiz) {
                    height = Math.max(MIN, width / aspect);
                } else if (vert) {
                    width = Math.max(MIN, height * aspect);
                }
            }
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
            // Snap in footprint space (artboard + chrome) when aspect ratio is unlocked.
            if (!shiftHeld) {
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

    const beginMarquee = useCallback((e: React.PointerEvent) => {
        if (isReadOnly) return;
        if (e.button !== 0) return;
        if (spaceHeldRef.current) return;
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
            if (!moved) return;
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
        // Keep `CanvasViewport` mounted with `canvasAreaRef` so zoom hooks stay wired when a frame is added.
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
                {/* Keep viewport-sized rather than content-sized: frames are position:absolute,
                    and a >16k px layer with `will-change: transform` exceeds browser max composited
                    layer limits and corrupts cursor-anchored zoom coordinates. */}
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
                        const dragging = frameDrag?.ids.has(state.id);
                        const resizing = frameResize?.id === state.id ? frameResize : null;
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
                    {frameResize && (
                        <SizeReadout
                            x={frameResize.x + frameResize.width}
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
                    {canvasDropPreview && (
                        <CanvasDropPreviewGhost preview={canvasDropPreview} />
                    )}
                </CanvasTransformLayer>

                <CanvasLoadingOverlay hidden={overlayHidden} />

                <PeerSelectionOverlay canvasAreaRef={canvasAreaRef} />
                <CanvasCursorsOverlay transform={canvasTransform} />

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
        </Stack>
    );
};
