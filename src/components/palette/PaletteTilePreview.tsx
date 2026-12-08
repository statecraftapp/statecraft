import React, { useRef, useState, useEffect, useMemo } from 'react';
import {
    onPortMessage,
    postOnPort,
    type TileSurfaceToCanvasMessage,
    type TileSurfaceToEditorMessage,
} from '../../bridge/surfaceBridge';
import { useDesignSystem } from '../../store/DesignSystemContext';
import { DesignSystemAdapter, ThemeMode } from '../../types/designSystem';
import { injectElementIds, wrapMultiRootJsx } from '../../utils/astUtils';
import { CanvasSurfaceFrame } from '../frameHost/CanvasSurfaceFrame';
import { useNearViewport } from '../useNearViewport';
import { acquireMountSlot } from '../paletteMountQueue';
import { PreviewPlaceholder, PreviewSlot } from '../../ui/Editor/Panels';
import type { PreviewFit } from './framePlacement';

export type { PreviewFit };

/**
 * Live component preview hosted on `canvas.<host>` (`canvas.html?surface=tile`,
 * issue #311), so neither design-system bundles nor component snippets execute
 * in the editor's origin.
 *
 * Placement (`injectPaletteCenterCss` + `placeFrameRoot` + `awaitFrameSettled`)
 * and background sampling (`sampleFrameBackground`) run inside the canvas
 * surface and report `booted`, `frameBg` and `contentSize` back over the
 * dedicated `MessagePort`.
 */
export const PalettePreviewGhost: React.FC<{
    snippet: string;
    adapter: DesignSystemAdapter;
    slotWidth: number;
    slotHeight: number;
    framework: 'react' | 'vue';
    frameBackground?: string;
    fit?: PreviewFit;
    // Fires once the preview iframe reports ready, so the lazy wrapper can free
    // its boot slot for the next queued tile (issue #158).
    onBooted?: () => void;
    // Reports the content's natural size on every placement, so a caller can
    // size the slot to fit it (the DS detail page's type scale).
    onContentSize?: (size: { w: number; h: number }) => void;
}> = React.memo(({ snippet, adapter, slotWidth, slotHeight, framework, frameBackground, fit = 'clip', onBooted, onContentSize }) => {
    const { themeMode } = useDesignSystem();
    const effectiveThemeMode: ThemeMode =
        (adapter.themeModes?.length ?? 0) > 1 ? themeMode : 'light';

    const codeToRender = useMemo(
        () => (framework === 'vue' ? snippet : injectElementIds(wrapMultiRootJsx(snippet), 'palette-preview')),
        [snippet, framework],
    );
    const [port, setPort] = useState<MessagePort | null>(null);
    const [frameBg, setFrameBg] = useState<string | null>(null);

    const onBootedRef = useRef(onBooted);
    onBootedRef.current = onBooted;
    const onContentSizeRef = useRef(onContentSize);
    onContentSizeRef.current = onContentSize;
    const bootedFiredRef = useRef(false);

    useEffect(() => {
        if (!port) return;
        return onPortMessage<TileSurfaceToEditorMessage>(port, (msg) => {
            if (msg.kind === 'tile:booted') {
                if (!bootedFiredRef.current) {
                    bootedFiredRef.current = true;
                    onBootedRef.current?.();
                }
            } else if (msg.kind === 'tile:frame-bg') {
                setFrameBg((prev) => (prev === msg.bg ? prev : msg.bg));
            } else if (msg.kind === 'tile:content-size') {
                onContentSizeRef.current?.(msg.size);
            }
        });
    }, [port]);

    // Push the adapter only when `(port, adapter)` changes so switching
    // components in the DS detail Viewer or resizing the window hot-swaps the
    // snippet/dimensions without re-cloning the adapter or rebooting the realm.
    useEffect(() => {
        if (!port) return;
        postOnPort<TileSurfaceToCanvasMessage>(port, {
            kind: 'tile:set-adapter',
            adapter,
        });
    }, [port, adapter]);

    useEffect(() => {
        if (!port) return;
        postOnPort<TileSurfaceToCanvasMessage>(port, {
            kind: 'tile:update',
            codeToRender,
            slotWidth,
            slotHeight,
            framework,
            fit,
            themeMode: effectiveThemeMode,
        });
    }, [port, codeToRender, slotWidth, slotHeight, framework, fit, effectiveThemeMode]);

    return (
        <PreviewSlot
            width={slotWidth}
            height={slotHeight}
            background={frameBg || frameBackground || 'var(--white)'}
            inert
        >
            <CanvasSurfaceFrame
                surface="tile"
                ariaLabel="Component preview"
                onPort={setPort}
            />
        </PreviewSlot>
    );
});
PalettePreviewGhost.displayName = 'PalettePreviewGhost';

// The CANONICAL capture size, and the tile's maximum display size.
export const PALETTE_PREVIEW_W = 256;
export const PALETTE_PREVIEW_H = 96;
export const PALETTE_PREVIEW_ASPECT = `${PALETTE_PREVIEW_W} / ${PALETTE_PREVIEW_H}`;

/**
 * Lazy-mount wrapper around PalettePreviewGhost (issue #158). Holds the exact
 * slot footprint with a skeleton until the tile scrolls near the viewport and a
 * boot slot is free, then mounts the live iframe. Never unmounts once booted.
 */
export const LazyPaletteTilePreview: React.FC<{
    snippet: string;
    adapter: DesignSystemAdapter;
    framework: 'react' | 'vue';
    frameBackground?: string;
    scrollRoot: Element | null;
    width?: number;
    height?: number;
    fit?: PreviewFit;
    onContentSize?: (size: { w: number; h: number }) => void;
}> = ({ snippet, adapter, framework, frameBackground, scrollRoot, width, height, fit, onContentSize }) => {
    const slotW = width ?? PALETTE_PREVIEW_W;
    const slotH = height ?? PALETTE_PREVIEW_H;
    const [nearRef, hasBeenNear] = useNearViewport({ root: scrollRoot });
    const [phase, setPhase] = useState<'idle' | 'queued' | 'booting' | 'booted'>('idle');
    const releaseRef = useRef<(() => void) | null>(null);

    useEffect(() => {
        if (!hasBeenNear) return;
        let cancelled = false;
        setPhase('queued');
        acquireMountSlot().then((release) => {
            if (cancelled) {
                release();
                return;
            }
            releaseRef.current = release;
            setPhase('booting');
        });
        return () => {
            cancelled = true;
            if (releaseRef.current) {
                releaseRef.current();
                releaseRef.current = null;
            }
        };
    }, [hasBeenNear]);

    const handleBooted = () => {
        setPhase('booted');
        if (releaseRef.current) {
            releaseRef.current();
            releaseRef.current = null;
        }
    };

    const showIframe = phase === 'booting' || phase === 'booted';

    return (
        <PreviewSlot
            ref={nearRef}
            width={slotW}
            height={slotH}
            background={showIframe ? undefined : (frameBackground || 'var(--ink-2)')}
        >
            {showIframe ? (
                <PalettePreviewGhost
                    snippet={snippet}
                    adapter={adapter}
                    slotWidth={slotW}
                    slotHeight={slotH}
                    framework={framework}
                    frameBackground={frameBackground}
                    fit={fit}
                    onBooted={handleBooted}
                    onContentSize={onContentSize}
                />
            ) : (
                <PreviewPlaceholder spinning={phase === 'queued'} />
            )}
        </PreviewSlot>
    );
};
