import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DesignSystemAdapter } from '../../types/designSystem';
import { useNearViewport } from '../useNearViewport';
import { usePaletteCapture, useShot } from './paletteCaptureRig';
import { shotSnippetHash } from './previewShotKey';
import {
    PalettePreviewGhost,
    PALETTE_PREVIEW_W,
    PALETTE_PREVIEW_H,
    PALETTE_PREVIEW_ASPECT,
} from './PaletteTilePreview';
import { PreviewPlaceholder, PreviewShot, PreviewSlot } from '../../ui/Editor/Panels';

/**
 * A palette tile's preview: a cached screenshot, or a live iframe when the
 * screenshot could not be taken.
 *
 * The live fallback is per-component and is the point of the design rather than
 * a safety net bolted on: `PalettePreviewGhost` IS the previous implementation,
 * unchanged, so a design system the rasterizer handles badly degrades toward
 * how the panel behaved before instead of showing empty boxes. It acquires its
 * own boot slot from `paletteMountQueue`, so even an all-fallback catalog is
 * bounded exactly as it used to be.
 *
 * The outer div keeps `LazyPaletteTilePreview`'s exact footprint so it stays a
 * stable IntersectionObserver target and the list never shifts as tiles fill.
 */
export const PaletteShotTile: React.FC<{
    snippet: string;
    adapter: DesignSystemAdapter;
    framework: 'react' | 'vue';
    frameBackground?: string;
    scrollRoot: Element | null;
}> = ({ snippet, adapter, framework, frameBackground, scrollRoot }) => {
    const capture = usePaletteCapture();
    const hash = useMemo(() => shotSnippetHash(snippet), [snippet]);
    const [nearRef, hasBeenNear] = useNearViewport({ root: scrollRoot });

    // The tile is fluid — it fills the panel, which the user can resize down
    // well below the capture width. The screenshot scales, but the live
    // fallback is a real iframe that has to be told its size in pixels, so
    // measure. Starts at the canonical size so a fallback that mounts before
    // the observer fires is never zero-sized.
    const [measuredNode, setMeasuredNode] = useState<HTMLDivElement | null>(null);
    const [box, setBox] = useState({ w: PALETTE_PREVIEW_W, h: PALETTE_PREVIEW_H });
    useEffect(() => {
        const el = measuredNode;
        if (!el) return;
        const ro = new ResizeObserver(() => {
            const w = Math.round(el.clientWidth);
            const h = Math.round(el.clientHeight);
            if (!w || !h) return;
            setBox(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
        });
        ro.observe(el);
        return () => ro.disconnect();
    }, [measuredNode]);

    // One node, two refs. Composed via useCallback so the identity is stable:
    // an inline arrow would hand React a new ref every render, which detaches
    // and re-attaches the shared IntersectionObserver each time.
    const setBoxNode = useCallback((node: HTMLDivElement | null) => {
        nearRef(node);
        setMeasuredNode(node);
    }, [nearRef]);

    // A shot already in the store — ours from a moment ago, or another client's.
    // Subscribed per hash, so one arriving screenshot re-renders one tile
    // instead of the whole catalog (see shotStore.ts).
    const stored = useShot(capture.store, hash);
    const epoch = capture.epoch;
    const [failed, setFailed] = useState(false);

    // A new snippet, or a rig reset, both mean the previous verdict no longer
    // applies.
    useEffect(() => { setFailed(false); }, [hash, epoch]);

    // The context value is rebuilt whenever a shot lands or the frame
    // background is sampled, so depending on it directly would make every tile
    // in the catalog cancel and re-queue its request on each of those — a
    // cancel/re-request storm through the whole list every time one component
    // finishes. Read it through a ref instead and key the effect on what
    // actually decides whether to ask: this tile's own visibility and state.
    const captureRef = useRef(capture);
    captureRef.current = capture;

    useEffect(() => {
        const cap = captureRef.current;
        if (!cap.enabled || !hasBeenNear || stored || failed) return;
        let cancelled = false;
        // Move it to the front of the queue: this tile is on screen now, and
        // whatever was requested earlier may be far above the fold by now.
        cap.bump(hash);
        void cap.request(hash, snippet).then((outcome) => {
            if (cancelled) return;
            if (outcome.status === 'ok') return; // the store now has it
            // The rig was reset, not a verdict on this component. The epoch bump
            // that accompanies it re-runs this effect against the new realm.
            if (outcome.reason === 'cancelled') return;
            if (outcome.reason === 'disabled') { setFailed(true); return; }
            // 'blank' and 'error' both mean this component cannot be
            // screenshotted usefully. 'timeout' likewise. All go live.
            if (import.meta.env.DEV) {
                console.info(
                    `[palette-capture] falling back to live preview (${outcome.reason})`,
                    outcome.message ?? '',
                );
            }
            setFailed(true);
        });
        // No cancel: the request stays queued on purpose (see paletteCaptureRig).
        // The shot is shared storage, so capturing a component that just scrolled
        // away is work the next viewer would otherwise pay for.
        return () => { cancelled = true; };
    }, [epoch, failed, hasBeenNear, hash, snippet, stored]);

    // `enabled` goes false when the rig's watchdog gives up. Tiles already
    // waiting on a request must react to that, not only ones that ask
    // afterwards and get a 'disabled' outcome back.
    const goLive = failed || !capture.enabled;

    const bg = capture.frameBackground || frameBackground || 'var(--ink-2)';

    return (
        // Fluid width, fixed aspect. `aspectRatio` rather than a height so the
        // box never disagrees with the image's proportions and the list never
        // shifts as tiles fill.
        <PreviewSlot
            ref={setBoxNode}
            width="100%"
            maxWidth={PALETTE_PREVIEW_W}
            aspectRatio={PALETTE_PREVIEW_ASPECT}
            background={bg}
        >
            {stored ? (
                <PreviewShot src={stored} />
            ) : goLive ? (
                <PalettePreviewGhost
                    snippet={snippet}
                    adapter={adapter}
                    slotWidth={box.w}
                    slotHeight={box.h}
                    framework={framework}
                    frameBackground={frameBackground}
                    fit="clip"
                />
            ) : (
                <PreviewPlaceholder spinning={hasBeenNear} />
            )}
        </PreviewSlot>
    );
};
