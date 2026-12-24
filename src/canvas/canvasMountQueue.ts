/**
 * FIFO concurrency limiter for booting canvas state-frame iframes (issue #158).
 *
 * Lazy-mount already trims the canvas to roughly the on-screen frames, but on
 * project open (or a big pan) a cluster of visible frames can want to boot at
 * the same instant, each evaluating the whole DS bundle in its own realm. This
 * caps how many boot concurrently so the load staggers instead of spiking.
 *
 * Kept separate from the palette's queue (`paletteMountQueue.ts`) so a busy
 * Components panel and a busy canvas do not share one budget and starve each
 * other.
 *
 * Safety: a granted slot is released when its iframe reports ready (see
 * FrameBody) or by the caller's unmount cleanup. FrameBody additionally arms a
 * watchdog auto-release, so a frame that never reports ready cannot wedge the
 * queue and strand later frames behind blank placeholders.
 */

export const MAX_CONCURRENT_CANVAS_BOOTS = 4;

type Release = () => void;

let active = 0;
const waiters: Array<(release: Release) => void> = [];

function grant(resolve: (release: Release) => void): void {
    active++;
    let released = false;
    const release: Release = () => {
        if (released) return;
        released = true;
        active--;
        const next = waiters.shift();
        if (next) grant(next);
    };
    resolve(release);
}

/**
 * Resolves with an idempotent `release` fn once a boot slot is free. A caller
 * that unmounts before its slot is granted should still `release()` once the
 * promise resolves (guard with a `cancelled` flag). Under FIFO grants the
 * abandoned waiter briefly takes its turn, then frees it for the next.
 */
export function acquireCanvasMountSlot(): Promise<Release> {
    return new Promise<Release>((resolve) => {
        if (active < MAX_CONCURRENT_CANVAS_BOOTS) {
            grant(resolve);
        } else {
            waiters.push(resolve);
        }
    });
}
