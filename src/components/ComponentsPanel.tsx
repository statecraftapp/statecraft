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
 * Components tab for the right-hand properties panel. Lists the active design
 * system's components grouped by category with cached screenshot previews
 * (falling back to a live iframe if capture is blank). Clicking enters
 * placement mode; dragging inserts into a frame or onto the canvas.
 */
export const ComponentsPanel: React.FC = () => {
    const { setPlacementSnippet, projects, activeProjectId } = useProject();
    const { activeAdapter, activeAdapterStatus, themeMode } = useDesignSystem();
    const activeProject = projects.find(p => p.id === activeProjectId);
    const framework = activeProject?.framework ?? 'react';
    const frameBackground = activeProject?.frameBackground?.trim() || undefined;
    const [filterText, setFilterText] = useState('');
    // Debounce to avoid re-grouping large catalogs on every keystroke.
    const debouncedFilter = useDebouncedValue(filterText, 120);

    // Held in state (not just a ref) so IntersectionObserver tiles re-subscribe once mounted.
    const [scrollRoot, setScrollRoot] = useState<HTMLElement | null>(null);

    // Pass null for the design system ID until the adapter resolves so we don't
    // query against the placeholder adapter.
    const adapterReady = activeAdapterStatus.kind === 'ready';
    const shotNs = useMemo(() => shotNamespace({
        renderKey: dsRenderKey(activeAdapter),
        framework,
        theme: themeMode,
        // Capped at 2 to match the rasterizer and share cached shots across displays.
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

    // Dragging a tile previews and commits insertion on the canvas; clicking enters placement mode.
    const wasRecentDragRef = useRef(false);
    const dragCtxRef = useRef<{
        snippet: string;
        phase: 'pending' | 'active';
        startX: number;
        startY: number;
        rafId: number | null;
        lastX: number;
        lastY: number;
        // Last posted quantized position (avoids redundant canvas hit-tests during WebKit pointermove floods).
        lastPostedX: number;
        lastPostedY: number;
        lastPostedInside: boolean;
        onMove: (e: PointerEvent) => void;
        onUp: (e: PointerEvent) => void;
        onKey: (e: KeyboardEvent) => void;
        captureTarget: HTMLElement | null;
        pointerId: number | null;
    } | null>(null);

    // Canvas owns the frame registry, so drop hit-testing, preview, and commit run canvas-side.
    const sendCanvasCommand = (msg: CommandPortMessage) => {
        const ports = getActiveCanvasPorts();
        if (ports) postOnPort<CommandPortMessage>(ports.commandPort, msg);
    };

    // Convert host-viewport coords to canvas iframe coords.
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
        // Only notify the canvas if the drag threshold was crossed; bare clicks fall through to onClick.
        if (wasActive) {
            wasRecentDragRef.current = true;
            sendCanvasCommand({ kind: 'palette-drag-end', commit });
        }
    };

    const startPaletteDrag = (e: React.PointerEvent, snippet: string) => {
        if (e.button !== 0) return;
        // Capture the pointer so move/up events keep firing while the cursor is over the canvas iframe.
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
                // Skip unchanged quantized positions to avoid redundant hit-tests.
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
            // Cancel active canvas-side drag if the palette unmounts mid-drag.
            if (ctx.phase === 'active') sendCanvasCommand({ kind: 'palette-drag-end', commit: false });
            dragCtxRef.current = null;
        };
    }, []);

    // Handle pending before checking `components.length === 0`, since
    // `activeAdapter` is an empty placeholder while a bundle is resolving.
    if (activeAdapterStatus.kind === 'pending') {
        return (
            <Stack padding={3}>
                <AdapterStatusCard status={activeAdapterStatus} compact />
            </Stack>
        );
    }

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

    // Bundle exports components, but none are declared in YAML `components:`.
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
        // Mounted here (not at app root) so the capture rig tears down when the panel closes.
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
                                        // Ignore the click emitted at the end of a drag.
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
