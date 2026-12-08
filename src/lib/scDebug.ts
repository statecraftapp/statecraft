/**
 * Permanent safety-net thresholds for the live/multi-asset design-system iframe
 * loop that could peg the WebKit render process into a Force-Quit freeze
 * (issue #222). Two runaway mechanisms are bounded far above normal use, so a
 * looping frame trips a cap instead of freezing the whole app:
 *
 *   - the reload-breaker (`frameHost/frameLoopGuard.ts`) — caps iframe reloads
 *     per rolling window, then freezes on the last-served document;
 *   - the worker-spawn cap (the head-shim in `frameHost/buildFrameSrcdoc.ts`) —
 *     caps Web Worker spawns per rolling window, returning an inert stub past it.
 *
 * A healthy frame reloads a handful of times over a session and a multi-asset
 * bundle spawns 1-2 workers, so these only ever trip on the pathological loop.
 */

export const SC_RELOAD_CAP = 20;
export const SC_RELOAD_WINDOW_MS = 5000;
export const SC_WORKER_CAP = 30;
export const SC_WORKER_WINDOW_MS = 5000;

// Distinct console markers so a repro / bug report can be grepped.
export const SC_RELOAD_BREAKER_MARKER = '[sc:222] RELOAD-BREAKER tripped';
export const SC_WORKER_CAP_MARKER = '[sc:222] WORKER-CAP tripped';
