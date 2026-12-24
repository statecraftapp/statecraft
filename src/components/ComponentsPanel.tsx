import React, { useRef, useState, useEffect, useMemo } from 'react';
import { useProject } from '../store/ProjectContext';
import { useDesignSystem } from '../store/DesignSystemContext';
import { adapterScopeNames } from '../adapters/resolver';
import { getActiveCanvasPorts, getCanvasIframeEl } from '../bridge/parentBridge';
import { postOnPort, type CommandPortMessage } from '../bridge/protocol';
import { PALETTE_PREVIEW_W, PALETTE_PREVIEW_H } from './palette/PaletteTilePreview';
import { PaletteShotTile } from './palette/PaletteShotTile';
import { PaletteCaptureProvider } from './palette/paletteCaptureRig';
import { useShotSink } from './palette/useShotSink';
import { dsRenderKey, shotNamespace } from './palette/previewShotKey';
import { AdapterStatusCard } from './AdapterStatusCard';
import { useDebouncedValue } from '../hooks/useDebouncedValue';
import { Stack } from '../ui/Stack/Stack';
import { Text, Eyebrow } from '../ui/Text/Text';
import { Input } from '../ui/Field/Field';
import { Callout } from '../ui/Callout/Callout';
import { PanelHeader, PaletteTile } from '../ui/Editor/Panels';

type PaletteComponent = {
    label: string;
    tagName: string;
    snippet: string;
    description?: string;
    docsUrl?: string;
};

/**
 * Components tab for the right-hand properties panel. A vertical, scrollable
 * list of the active design system's components, grouped by category, with a
 * filter box at the top and centered previews. A preview is a cached screenshot
 * (captured once by the offscreen rig in `palette/paletteCaptureRig.tsx`); a
 * component whose screenshot comes back blank falls back to a live iframe. Click a tile to enter
 * placement mode; drag a tile onto a frame (insert) or empty canvas (new
 * floating draft), with the same insertion behaviour as the toolbar palette.
 */
export const ComponentsPanel: React.FC = () => {
    const { setPlacementSnippet, projects, activeProjectId } = useProject();
    const { activeAdapter, activeAdapterStatus, themeMode } = useDesignSystem();
    const activeProject = projects.find(p => p.id === activeProjectId);
    const framework = activeProject?.framework ?? 'react';
    const frameBackground = activeProject?.frameBackground?.trim() || undefined;
    const [filterText, setFilterText] = useState('');
    // Debounce so each keystroke doesn't re-group a large catalog (issue #158).
    const debouncedFilter = useDebouncedValue(filterText, 120);

    // The scroll container is the IntersectionObserver root for lazy tile
    // mounting. Held in state rather than only a ref so each tile re-subscribes
    // once the node is attached.
    const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);

    // Cached-screenshot previews. The namespace is everything that could change
    // what a component looks like — bundle generation, frame CSS/tokens/fonts,
    // framework, theme, pixel ratio, slot size — so a republish or a theme
    // switch supersedes the whole catalog at once rather than per component.
    //
    // These hooks run before the early returns below, unconditionally, because
    // they are hooks. The design-system id is passed as null until the adapter
    // is actually resolved: `activeAdapter` is a usable placeholder while the
    // status is 'pending', and querying against a placeholder's id would be a
    // query for a design system that does not exist.
    const adapterReady = activeAdapterStatus.kind === 'ready';
    const shotNs = useMemo(() => shotNamespace({
        renderKey: dsRenderKey(activeAdapter),
        framework,
        theme: themeMode,
        // Capped at 2 to match the rasterizer; a 3x display would otherwise
        // namespace itself away from every other machine's shots for no gain.
        dpr: Math.min(typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, 2),
        slotW: PALETTE_PREVIEW_W,
        slotH: PALETTE_PREVIEW_H,
    }), [activeAdapter, framework, themeMode]);
    const shotSink = useShotSink(adapterReady ? activeAdapter.id : null, shotNs);

    const componentCategories = useMemo(() => {
        const q = debouncedFilter.trim().toLowerCase();
        const cats: Record<string, PaletteComponent[]> = {};
        activeAdapter.components.forEach(c => {
            if (q) {
                const hay = `${c.label} ${c.tagName} ${c.category}`.toLowerCase();
                if (!hay.includes(q)) return;
            }
            (cats[c.category] ??= []).push({
                label: c.label,
                tagName: c.tagName,
                snippet: c.snippet,
                description: c.description,
                docsUrl: c.docsUrl,
            });
        });
        return cats;
    }, [activeAdapter, debouncedFilter]);

    const categoryNames = useMemo(() => Object.keys(componentCategories).sort(), [componentCategories]);
    const shownCount = useMemo(
        () => Object.values(componentCategories).reduce((n, list) => n + list.length, 0),
        [componentCategories],
    );

    // --- Palette-initiated drag onto canvas with live insertion preview ---
    // Each tile can be either clicked (to enter placement mode) or dragged
    // directly onto a state frame / canvas. While dragging we compute a preview
    // by inserting the snippet at the hovered target's before/after/inside zone,
    // and commit on pointerup.
    const wasRecentDragRef = useRef(false);
    const dragCtxRef = useRef<{
        snippet: string;
        phase: 'pending' | 'active';
        startX: number;
        startY: number;
        rafId: number | null;
        lastX: number;
        lastY: number;
        // Last position actually posted to the canvas (quantized). WebKit can
        // flood pointermove via pointer capture over the cross-origin canvas
        // iframe even for a still cursor; we skip re-posting an unchanged
        // position so the canvas isn't asked to re-run its drop hit-test.
        lastPostedX: number;
        lastPostedY: number;
        lastPostedInside: boolean;
        onMove: (e: PointerEvent) => void;
        onUp: (e: PointerEvent) => void;
        onKey: (e: KeyboardEvent) => void;
        captureTarget: HTMLElement | null;
        pointerId: number | null;
    } | null>(null);

    // Forward a command to the canvas iframe over the bridge. The canvas owns
    // the frame registry (it lives in the iframe bundle), so the whole drop
    // machinery (hit-testing, drop indicator, preview and commit) runs
    // canvas-side.
    const sendCanvasCommand = (msg: CommandPortMessage) => {
        const ports = getActiveCanvasPorts();
        if (ports) postOnPort<CommandPortMessage>(ports.commandPort, msg);
    };

    // Translate host-viewport coords into the canvas iframe's content coords
    // (what findStateFrameAtPoint / clientToCanvas expect canvas-side), plus
    // whether the pointer is currently inside the iframe at all.
    const toIframeCoords = (clientX: number, clientY: number): { x: number; y: number; inside: boolean } => {
        const rect = getCanvasIframeEl()?.getBoundingClientRect();
        if (!rect) return { x: clientX, y: clientY, inside: false };
        const inside = clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
        return { x: clientX - rect.left, y: clientY - rect.top, inside };
    };

    const finishPaletteDrag = (commit: boolean) => {
        const ctx = dragCtxRef.current;
        if (!ctx) return;
        window.removeEventListener('pointermove', ctx.onMove);
        window.removeEventListener('pointerup', ctx.onUp);
        window.removeEventListener('keydown', ctx.onKey);
        if (ctx.captureTarget && ctx.pointerId != null) {
            try { ctx.captureTarget.releasePointerCapture(ctx.pointerId); } catch { /* no-op */ }
        }
        if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
        document.body.style.userSelect = '';
        const wasActive = ctx.phase === 'active';
        dragCtxRef.current = null;
        // Only a real drag (threshold crossed) opened a canvas-side drag to
        // finish; a bare click falls through to the tile's onClick (placement
        // mode) instead.
        if (wasActive) {
            wasRecentDragRef.current = true;
            sendCanvasCommand({ kind: 'palette-drag-end', commit });
        }
    };

    const startPaletteDrag = (e: React.PointerEvent, snippet: string) => {
        if (e.button !== 0) return;
        // Capture the pointer so subsequent pointermove/pointerup events keep
        // firing on the host window even when the cursor is over the canvas
        // iframe (which would otherwise swallow them). We forward the coords to
        // the canvas, which owns the frame registry and runs the drop.
        const captureTarget = e.currentTarget as HTMLElement;
        const pointerId = e.pointerId;
        try { captureTarget.setPointerCapture(pointerId); } catch { /* unsupported */ }
        const startX = e.clientX;
        const startY = e.clientY;
        const onMove = (pe: PointerEvent) => {
            const ctx = dragCtxRef.current;
            if (!ctx) return;
            ctx.lastX = pe.clientX;
            ctx.lastY = pe.clientY;

            if (ctx.phase === 'pending') {
                const dx = pe.clientX - ctx.startX;
                const dy = pe.clientY - ctx.startY;
                if (Math.hypot(dx, dy) < 5) return;
                ctx.phase = 'active';
                document.body.style.userSelect = 'none';
                window.getSelection()?.removeAllRanges();
                const p = toIframeCoords(pe.clientX, pe.clientY);
                sendCanvasCommand({ kind: 'begin-palette-drag', snippet: ctx.snippet, pointerX: p.x, pointerY: p.y });
                sendCanvasCommand({ kind: 'palette-drag-move', pointerX: p.x, pointerY: p.y, inside: p.inside });
                return;
            }
            if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
            ctx.rafId = requestAnimationFrame(() => {
                const c = dragCtxRef.current;
                if (!c) return;
                c.rafId = null;
                const p = toIframeCoords(c.lastX, c.lastY);
                // Skip re-posting an unchanged position (quantized to px).
                // A WebKit pointermove flood on a still cursor would otherwise
                // make the canvas re-run its hit-test for no reason.
                const rx = Math.round(p.x);
                const ry = Math.round(p.y);
                if (rx === c.lastPostedX && ry === c.lastPostedY && p.inside === c.lastPostedInside) return;
                c.lastPostedX = rx;
                c.lastPostedY = ry;
                c.lastPostedInside = p.inside;
                sendCanvasCommand({ kind: 'palette-drag-move', pointerX: p.x, pointerY: p.y, inside: p.inside });
            });
        };
        const onUp = () => finishPaletteDrag(true);
        const onKey = (ke: KeyboardEvent) => {
            if (ke.key === 'Escape') {
                ke.stopPropagation();
                finishPaletteDrag(false);
            }
        };

        dragCtxRef.current = {
            snippet,
            phase: 'pending',
            startX,
            startY,
            rafId: null,
            lastX: startX,
            lastY: startY,
            lastPostedX: NaN,
            lastPostedY: NaN,
            lastPostedInside: false,
            onMove,
            onUp,
            onKey,
            captureTarget,
            pointerId,
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('keydown', onKey);
    };

    useEffect(() => {
        return () => {
            const ctx = dragCtxRef.current;
            if (!ctx) return;
            window.removeEventListener('pointermove', ctx.onMove);
            window.removeEventListener('pointerup', ctx.onUp);
            window.removeEventListener('keydown', ctx.onKey);
            if (ctx.captureTarget && ctx.pointerId != null) {
                try { ctx.captureTarget.releasePointerCapture(ctx.pointerId); } catch { /* no-op */ }
            }
            if (ctx.rafId != null) cancelAnimationFrame(ctx.rafId);
            // If the palette unmounts mid-drag, tell the canvas to cancel.
            if (ctx.phase === 'active') sendCanvasCommand({ kind: 'palette-drag-end', commit: false });
            dragCtxRef.current = null;
        };
    }, []);

    // Still resolving, which is not the same as empty. `activeAdapter` is the
    // placeholder while a bundle downloads (DesignSystemContext.tsx:219-222), so
    // without this branch the panel fell through to its own zero-components
    // empty-state and said "This design system has no components yet." That is
    // wrong, and it showed every time a design system republished from CI: the
    // row's `updatedAt` bumps, the adapter cache misses, and the palette
    // announces an empty component library for as long as the new bundle takes
    // to arrive. Every coded frame on the canvas shows this same card
    // (FrameBody.tsx), so the palette says the same thing.
    if (activeAdapterStatus.kind === 'pending') {
        return (
            <Stack padding={3}>
                <AdapterStatusCard status={activeAdapterStatus} compact />
            </Stack>
        );
    }

    // When the active design system isn't ready, the palette is effectively
    // empty. Surface a one-line signal so the user isn't left wondering where
    // the component tiles went.
    if (activeAdapterStatus.kind === 'error' || activeAdapterStatus.kind === 'missing') {
        return (
            <Stack padding={3}>
                <Text size="sm" tone={activeAdapterStatus.kind === 'error' ? 'error' : 'warning'}>
                    {activeAdapterStatus.kind === 'error'
                        ? `${activeAdapterStatus.name} failed to load — see canvas for details`
                        : `Design system "${activeAdapterStatus.requestedId}" not found`}
                </Text>
            </Stack>
        );
    }

    // Catalog-incomplete: the bundle exports components but the YAML's
    // `components[]` list is empty, so there's nothing to render, and the user
    // cannot prototype with their own components. Show a loud, actionable
    // empty-state naming the bundled exports and how to fix it.
    const bundledNames: string[] = adapterScopeNames(activeAdapter);
    if (activeAdapter.components.length === 0 && bundledNames.length > 0) {
        const previewLimit = 8;
        const preview = bundledNames.slice(0, previewLimit);
        const remaining = bundledNames.length - preview.length;
        return (
            <Stack padding={3}>
                <Callout
                    tone="warning"
                    size="sm"
                    title="Catalog empty"
                    note={
                        <Stack gap={2}>
                            <span>
                                {bundledNames.length} bundled component{bundledNames.length === 1 ? '' : 's'}
                                {' '}({preview.map((n, i) => <React.Fragment key={n}>{i > 0 ? ' ' : ''}<code>{n}</code></React.Fragment>)}
                                {remaining > 0 && <span> + {remaining} more</span>})
                            </span>
                            <span>
                                add to <code>components:</code> in the YAML to make them insertable
                            </span>
                        </Stack>
                    }
                />
            </Stack>
        );
    }

    return (
        // The capture rig lives here rather than at app root so it never boots
        // the design-system bundle while the panel is closed — closing the panel
        // still tears everything down, exactly as it did before.
        <PaletteCaptureProvider
            adapter={activeAdapter}
            framework={framework}
            slotWidth={PALETTE_PREVIEW_W}
            slotHeight={PALETTE_PREVIEW_H}
            sink={shotSink}
        >
        <Stack grow minHeight={0}>
            <PanelHeader>
                <Stack gap={1.5}>
                    <Input
                        size="sm"
                        type="text"
                        value={filterText}
                        onChange={e => setFilterText(e.target.value)}
                        placeholder="Filter components…"
                    />
                    {shownCount > 0 && (
                        <Text size="2xs" tone="secondary">
                            {shownCount} component{shownCount === 1 ? '' : 's'}
                            {debouncedFilter.trim() ? ' match' : ''}
                        </Text>
                    )}
                </Stack>
            </PanelHeader>
            <Stack ref={setScrollRoot} grow scroll padding={3} gap={4}>
                {categoryNames.length === 0 ? (
                    <Stack padding={1}>
                        <Text size="sm" tone="secondary">
                            {activeAdapter.components.length === 0
                                ? 'This design system has no components yet.'
                                : `No components match “${filterText}”.`}
                        </Text>
                    </Stack>
                ) : categoryNames.map(categoryName => (
                    <Stack key={categoryName} gap={2}>
                        <Eyebrow>{categoryName}</Eyebrow>
                        <Stack gap={2}>
                            {componentCategories[categoryName].map(comp => (
                                <PaletteTile
                                    key={comp.label}
                                    title={comp.description || comp.label}
                                    label={comp.label}
                                    onPointerDown={(e) => startPaletteDrag(e, comp.snippet)}
                                    onClick={() => {
                                        // Skip the click if it was the tail of a drag
                                        if (dragCtxRef.current || wasRecentDragRef.current) {
                                            wasRecentDragRef.current = false;
                                            return;
                                        }
                                        setPlacementSnippet(comp.snippet);
                                    }}
                                >
                                    <PaletteShotTile
                                        snippet={comp.snippet}
                                        adapter={activeAdapter}
                                        framework={framework}
                                        frameBackground={frameBackground}
                                        scrollRoot={scrollRoot}
                                    />
                                </PaletteTile>
                            ))}
                        </Stack>
                    </Stack>
                ))}
            </Stack>
        </Stack>
        </PaletteCaptureProvider>
    );
};
