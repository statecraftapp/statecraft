import { useEffect, useState } from 'react';
import type { IframeReadyPayload } from '../../canvas/IframeStateFrame';

/**
 * How far a state frame has got towards showing something.
 *
 *   booting    — no frame document yet
 *   importing  — the srcdoc document loaded; its bootstrap module (and with it
 *                the design-system bundle) is still being imported
 *   rendering  — the bootstrap published `window.__sc`; we're waiting on the
 *                first mount
 *   mounted    — the frame has painted
 */
export type FrameStage = 'booting' | 'importing' | 'rendering' | 'mounted';

export interface FrameMountStatus {
    stage: FrameStage;
    /** Latest runtime error reported by the frame, or null. */
    error: string | null;
}

interface ScSurface {
    ready?: boolean;
}

/** What one frame message changes. `error: null` clears the shown error. */
export interface FrameMessageUpdate {
    stage?: FrameStage;
    error?: string | null;
}

/**
 * Read one message from a state frame. Returns `null` for anything that is not
 * from `innerWindow` itself, so a message from another frame or from the page
 * that hosts the frame cannot move the stage or set an error.
 */
export function readFrameMessage(
    e: Pick<MessageEvent, 'source' | 'data'>,
    innerWindow: Window,
): FrameMessageUpdate | null {
    if (e.source !== innerWindow) return null;
    const msg = e.data;
    if (!msg || typeof msg !== 'object') return null;
    switch (msg.type) {
        case 'sc:vue-ready':
        case 'sc:react-ready':
            return { stage: 'rendering' };
        case 'sc:vue-mounted':
        case 'sc:react-mounted':
            // Mounted does not clear an error. A Vue render error does not
            // throw out of `mount`, so the frame posts the error first and
            // "mounted" after it. The error stays until the frame reloads
            // or the state changes (`renderKey` in `useFrameMountStatus`).
            return { stage: 'mounted' };
        case 'sc:vue-error':
            return { error: typeof msg.message === 'string' ? msg.message : 'Vue runtime error' };
        case 'sc:react-error':
            // `severity: 'warning'` is a console warning the frame
            // forwards for the developer; it is not a failed render.
            if (msg.severity === 'warning') return null;
            return { error: typeof msg.message === 'string' ? msg.message : 'React runtime error' };
        case 'sc:react-render':
            // Authoritative per-render verdict: a string is the current
            // error, `null` clears whatever was showing.
            return { error: typeof msg.error === 'string' ? msg.error : null };
        default:
            return null;
    }
}

/**
 * Tracks a state frame's `booting -> importing -> rendering -> mounted` lifecycle
 * and runtime errors. `IframeReadyPayload` fires on `load` before the DS bundle
 * imports, so this combines two signals:
 * - Frame `postMessage` events (`sc:vue-*` / `sc:react-*`) for errors and `importing` vs `rendering`.
 * - A `MutationObserver` on `#frame-root` (plus a `__sc.ready` probe for pre-listener races),
 *   since the legacy React portal path emits no mount message; a first child means painted.
 */
export function useFrameMountStatus(
    framePayload: IframeReadyPayload | null,
    /**
     * Changes when the frame is given a different state to render, such as
     * on a Play transition. A reported error is cleared then, and kept
     * until then.
     */
    renderKey?: string,
): FrameMountStatus {
    const [stage, setStage] = useState<FrameStage>('booting');
    const [error, setError] = useState<string | null>(null);

    // A new state starts with no error. This runs after the frame component
    // has handed the frame its new source, and before the frame's messages
    // about that source arrive, since those are delivered as later tasks.
    useEffect(() => {
        setError(null);
    }, [renderKey]);

    useEffect(() => {
        if (!framePayload) {
            setStage('booting');
            setError(null);
            return;
        }
        const { innerWindow, innerContainer } = framePayload;

        // Stage only ever moves forward within one frame document — a
        // re-mount (a Play transition pushes new source into the same iframe)
        // must not drop the overlay back over a frame that is already painted.
        const advance = (next: FrameStage) =>
            setStage((prev) => (RANK[next] > RANK[prev] ? next : prev));

        // Already-ready probe: the bootstrap module runs before `load`, so the
        // `sc:*-ready` message can predate this listener.
        const sc = (innerWindow as unknown as { __sc?: ScSurface }).__sc;
        advance(sc?.ready ? 'rendering' : 'importing');
        if (innerContainer.firstElementChild) advance('mounted');

        const onMessage = (e: MessageEvent) => {
            const update = readFrameMessage(e, innerWindow);
            if (!update) return;
            if (update.stage) advance(update.stage);
            if (update.error !== undefined) setError(update.error);
        };
        window.addEventListener('message', onMessage);

        // First child in #frame-root = painted, on every render path.
        const observer = new MutationObserver(() => {
            if (innerContainer.firstElementChild) {
                advance('mounted');
                observer.disconnect();
            }
        });
        observer.observe(innerContainer, { childList: true });

        return () => {
            window.removeEventListener('message', onMessage);
            observer.disconnect();
        };
    }, [framePayload]);

    return { stage, error };
}

const RANK: Record<FrameStage, number> = {
    booting: 0,
    importing: 1,
    rendering: 2,
    mounted: 3,
};
