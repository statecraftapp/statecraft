import { useEffect, useState, useCallback, RefObject } from 'react';

export interface FrameRect {
    left: number;
    top: number;
    width: number;
    height: number;
}

export function useFramePositions(
    stateIds: string[],
    transformLayerRef: RefObject<HTMLDivElement | null>,
    // Bump this whenever frames move without resizing, e.g. a live
    // name-drag or a layout re-pin. ResizeObserver only fires on size
    // changes, so position-only moves would otherwise leave arrows stale.
    measureToken?: unknown
): Map<string, FrameRect> {
    const [positions, setPositions] = useState<Map<string, FrameRect>>(new Map());

    const measure = useCallback(() => {
        const layer = transformLayerRef.current;
        if (!layer) return;

        const layerRect = layer.getBoundingClientRect();
        // Derive the actual current visual scale from the DOM itself.
        // This is always correct, even mid-CSS-transition, because both
        // getBoundingClientRect and offsetWidth are read at the same instant.
        const currentScale = layerRect.width / layer.offsetWidth || 1;
        const next = new Map<string, FrameRect>();

        for (const id of stateIds) {
            const el = document.getElementById(`frame-${id}`);
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            next.set(id, {
                left: (rect.left - layerRect.left) / currentScale,
                top: (rect.top - layerRect.top) / currentScale,
                width: rect.width / currentScale,
                height: rect.height / currentScale,
            });
        }

        setPositions(next);
    }, [stateIds, transformLayerRef]);

    useEffect(() => {
        const layer = transformLayerRef.current;
        if (!layer) return;

        // Initial measurement after layout
        requestAnimationFrame(measure);

        // Observe frame elements for resize
        const ro = new ResizeObserver(() => {
            requestAnimationFrame(measure);
        });

        for (const id of stateIds) {
            const el = document.getElementById(`frame-${id}`);
            if (el) ro.observe(el);
        }

        // Also observe the layer itself (for overall size changes)
        ro.observe(layer);

        return () => ro.disconnect();
    }, [stateIds, transformLayerRef, measure]);

    // Re-measure on demand when frames move without resizing (drag / re-pin).
    useEffect(() => {
        measure();
    }, [measureToken, measure]);

    return positions;
}
