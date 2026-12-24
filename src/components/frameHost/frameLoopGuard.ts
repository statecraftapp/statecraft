/**
 * Permanent safety net for issue #222: bound runaway iframe reloads on a state
 * frame so a live/multi-asset design-system loop can never peg the WebKit
 * render process into a Force-Quit freeze again.
 *
 * A state frame reloads its iframe whenever the `srcdoc` string it is handed
 * changes (see `useIframeContainer`). `guardFrameSrcdoc` sits between the
 * memoised srcdoc and the `<iframe srcDoc>` / `useIframeContainer` consumers:
 * it counts srcdoc changes (each = one reload) in a rolling window and, past a
 * high threshold, FREEZES on the last-served document so the iframe stops
 * reloading. The ledger is module-scoped keyed by `stateId`, so it also
 * survives (and bounds) an IframeStateFrame remount loop.
 *
 * Called during render, but the "set-then-compare" flow makes it idempotent
 * under React StrictMode double-invocation (the second invoke sees an
 * unchanged srcdoc and is a no-op).
 */
import {
    SC_RELOAD_CAP,
    SC_RELOAD_WINDOW_MS,
    SC_RELOAD_BREAKER_MARKER,
} from '../../lib/scDebug';

const reloadTimes: Record<string, number[]> = {};
const frozenSrcdoc: Record<string, string> = {};
const tripped: Record<string, boolean> = {};

function now(): number {
    try {
        return performance.now();
    } catch {
        return 0;
    }
}

export function guardFrameSrcdoc(stateId: string, srcdoc: string): string {
    const last = frozenSrcdoc[stateId];
    if (last === undefined) {
        frozenSrcdoc[stateId] = srcdoc;
        return srcdoc;
    }
    if (last === srcdoc) {
        // No change — no reload. (Also the StrictMode second-invoke path.)
        return srcdoc;
    }

    // srcdoc changed => the iframe is about to reload. Rate-limit.
    const t = now();
    const arr = (reloadTimes[stateId] ?? []).filter((x) => t - x < SC_RELOAD_WINDOW_MS);
    arr.push(t);
    reloadTimes[stateId] = arr;

    if (arr.length > SC_RELOAD_CAP) {
        if (!tripped[stateId]) {
            tripped[stateId] = true;
            console.error(SC_RELOAD_BREAKER_MARKER, {
                stateId,
                reloadsInWindow: arr.length,
                windowMs: SC_RELOAD_WINDOW_MS,
            });
        }
        // FREEZE: keep serving the last document; don't advance `frozenSrcdoc`.
        return last;
    }

    // Under the cap — serve the fresh document and (if we had tripped) recover.
    if (tripped[stateId]) tripped[stateId] = false;
    frozenSrcdoc[stateId] = srcdoc;
    return srcdoc;
}
