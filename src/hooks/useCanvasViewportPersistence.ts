import { useEffect, useRef } from 'react';
import { CanvasTransform, MIN_SCALE, MAX_SCALE } from './useCanvasTransform';

// Per-project canvas viewport (pan + zoom) persistence.
//
// On open, restore the viewport the user last left if we have one, otherwise
// zoom-to-fit so they see as much content as possible (a fresh project's first
// frame sits at canvas coord (64, 64), which reads as jammed top-left without
// this). The dock layout already persists per-project under
// `statecraft-dock-layout:${projectId}`; this mirrors that convention.
//
// Lives canvas-side: the canvas iframe has `allow-same-origin`, a stable origin
// (it receives projectId as a query param), and working localStorage, so this
// needs no bridge plumbing. Persistence is therefore per-browser/per-device,
// exactly like the dock layout.

const STORAGE_PREFIX = 'statecraft-canvas-viewport:';
const PERSIST_DEBOUNCE_MS = 400;
// Mirror the in-canvas loading overlay's 3s escape hatch: if frames never report
// ready (e.g. a broken DS bundle), still apply a sane fit instead of stranding
// the user at the top-left origin.
const FIT_FALLBACK_MS = 2500;

function storageKey(projectId: string): string {
    return `${STORAGE_PREFIX}${projectId}`;
}

function readSavedViewport(projectId: string): CanvasTransform | null {
    try {
        const raw = localStorage.getItem(storageKey(projectId));
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<CanvasTransform>;
        const { x, y, scale } = parsed;
        if (
            typeof x !== 'number' || !Number.isFinite(x) ||
            typeof y !== 'number' || !Number.isFinite(y) ||
            typeof scale !== 'number' || !Number.isFinite(scale) ||
            scale < MIN_SCALE || scale > MAX_SCALE
        ) {
            return null;
        }
        return { x, y, scale };
    } catch {
        // Malformed JSON or localStorage blocked: treat as no saved view.
        return null;
    }
}

function writeSavedViewport(projectId: string, t: CanvasTransform): void {
    try {
        localStorage.setItem(storageKey(projectId), JSON.stringify(t));
    } catch {
        // Storage full or blocked. Non-fatal; the viewport just won't persist.
    }
}

interface UseCanvasViewportPersistenceOptions {
    projectId: string | null | undefined;
    /** True once all visible frames have rendered and measured, which is when zoomToFit is meaningful. */
    allFramesReady: boolean;
    /** Live transform value to persist. */
    transform: CanvasTransform;
    /** Immediate (non-animated) setter, used to restore a saved view. */
    setTransform: (next: CanvasTransform) => void;
    /** Animated fit-to-content, used when there is no saved view. */
    zoomToFit: () => void;
    /**
     * Whether to restore + persist (edit mode only). When false (snapshot view,
     * read-only Play/preview) we still fit-on-open, but never read or write the
     * saved viewport so those contexts don't pollute the edit-mode key.
     */
    enabled: boolean;
}

/**
 * On project open: restore the saved viewport if one exists (edit mode only),
 * otherwise zoom-to-fit once frames are ready. Then, in edit mode, debounce-
 * persist the viewport as the user pans/zooms.
 */
export function useCanvasViewportPersistence({
    projectId,
    allFramesReady,
    transform,
    setTransform,
    zoomToFit,
    enabled,
}: UseCanvasViewportPersistenceOptions): void {
    // The project id we've already applied an initial view for. Once set,
    // restore/fit won't re-fire. That guards against lazy-mount briefly
    // flipping `allFramesReady` false mid-pan (same hazard the overlay's
    // `overlayDismissedRef` guards against in Canvas.tsx).
    const initializedForRef = useRef<string | null>(null);

    // Latest values read inside timers/effects without re-subscribing.
    const allFramesReadyRef = useRef(allFramesReady);
    allFramesReadyRef.current = allFramesReady;
    const zoomToFitRef = useRef(zoomToFit);
    zoomToFitRef.current = zoomToFit;
    const setTransformRef = useRef(setTransform);
    setTransformRef.current = setTransform;
    // Latest transform, for flushing on project-change / unmount.
    const latestTransformRef = useRef(transform);
    latestTransformRef.current = transform;

    // --- Restore-or-fit on open (re-runs when the project changes) ---
    useEffect(() => {
        if (!projectId) return;
        if (initializedForRef.current === projectId) return;

        const saved = enabled ? readSavedViewport(projectId) : null;
        if (saved) {
            // Restore is measurement-free, so apply immediately without waiting
            // for frames to render.
            setTransformRef.current(saved);
            initializedForRef.current = projectId;
            return;
        }

        // No saved view: fit once frames have rendered (zoomToFit reads measured
        // content size). If they're already ready, fit now; the fallback timer
        // covers projects whose frames never report ready.
        const markAndFit = () => {
            if (initializedForRef.current === projectId) return;
            initializedForRef.current = projectId;
            zoomToFitRef.current();
        };

        if (allFramesReadyRef.current) {
            markAndFit();
            return;
        }

        const fallback = setTimeout(() => {
            if (initializedForRef.current === projectId) return;
            markAndFit();
        }, FIT_FALLBACK_MS);
        return () => clearTimeout(fallback);
    }, [projectId, enabled, allFramesReady]);

    // --- Debounced persist on change (edit mode, after initial view applied) ---
    // Cleanup only clears the pending timer, so rapid pan/zoom updates keep
    // rescheduling and we write at most once per ~400ms idle, rather than on
    // every rAF-flushed transform tick.
    useEffect(() => {
        if (!enabled || !projectId) return;
        // Don't persist before we've applied the initial view, else the first
        // saved value would be the transient {0,0,1} default and we'd never
        // fit-on-first-open.
        if (initializedForRef.current !== projectId) return;

        const id = projectId;
        const snapshot = transform;
        const handle = setTimeout(() => {
            writeSavedViewport(id, snapshot);
        }, PERSIST_DEBOUNCE_MS);
        return () => clearTimeout(handle);
    }, [enabled, projectId, transform]);

    // Flush the latest viewport on project-change / unmount so a pan immediately
    // followed by a project switch (within the debounce window) isn't lost.
    useEffect(() => {
        if (!enabled || !projectId) return;
        const id = projectId;
        return () => {
            if (initializedForRef.current === id) {
                writeSavedViewport(id, latestTransformRef.current);
            }
        };
    }, [enabled, projectId]);
}
