/**
 * Two-tier viewport-prioritized concurrency limiter for booting canvas
 * state-frame iframes (issue #158, Win #6).
 *
 * All state frames mount and stay mounted (issue #222) so pan/zoom never
 * thrashes iframe realms, but on project open (or a big pan) many frames can
 * want to boot at the same instant, each evaluating the whole DS bundle in its
 * own realm. This caps how many boot concurrently and prioritizes frames
 * currently intersecting the viewport:
 *
 *   - `'visible'` frames can use up to `MAX_CONCURRENT_CANVAS_BOOTS` (4) slots
 *     and always drain ahead of `'offscreen'` frames.
 *   - `'offscreen'` frames trickle-boot in the background only when no visible
 *     frames are waiting, capped at `MAX_CONCURRENT_OFFSCREEN_BOOTS` (2) so at
 *     least 2 slots stay immediately available if the user pans new frames into
 *     view, while still letting offscreen frames finish booting for
 *     `stateRenderStatus` and `autoHeight`.
 *   - Callers can pass a `token` and call `promoteCanvasMountSlot(token)` or
 *     `setCanvasMountPriority(token, priority)` if a queued frame pans into or
 *     out of view before its slot is granted.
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
export const MAX_CONCURRENT_OFFSCREEN_BOOTS = 2;

export type CanvasMountPriority = 'visible' | 'offscreen';
export type CanvasMountToken = string | symbol | object;
export type Release = () => void;

interface Waiter {
    resolve: (release: Release) => void;
    token?: CanvasMountToken;
}

let activeVisible = 0;
let activeOffscreen = 0;
const visibleWaiters: Waiter[] = [];
const offscreenWaiters: Waiter[] = [];

function grant(resolve: (release: Release) => void, tier: CanvasMountPriority): void {
    if (tier === 'visible') activeVisible++;
    else activeOffscreen++;
    let released = false;
    const release: Release = () => {
        if (released) return;
        released = true;
        if (tier === 'visible') activeVisible--;
        else activeOffscreen--;
        drain();
    };
    resolve(release);
}

function drain(): void {
    while (activeVisible + activeOffscreen < MAX_CONCURRENT_CANVAS_BOOTS) {
        if (visibleWaiters.length > 0) {
            const next = visibleWaiters.shift()!;
            grant(next.resolve, 'visible');
            continue;
        }
        if (offscreenWaiters.length > 0 && activeOffscreen < MAX_CONCURRENT_OFFSCREEN_BOOTS) {
            const next = offscreenWaiters.shift()!;
            grant(next.resolve, 'offscreen');
            continue;
        }
        break;
    }
}

/**
 * Resolves with an idempotent `release` fn once a boot slot is free. Defaults
 * to `'visible'` priority for backwards compatibility. A caller that unmounts
 * before its slot is granted should still `release()` once the promise resolves
 * (guard with a `cancelled` flag).
 */
export function acquireCanvasMountSlot(
    priority: CanvasMountPriority = 'visible',
    token?: CanvasMountToken,
): Promise<Release> {
    return new Promise<Release>((resolve) => {
        const waiter: Waiter = { resolve, token };
        if (priority === 'visible') {
            visibleWaiters.push(waiter);
        } else {
            offscreenWaiters.push(waiter);
        }
        drain();
    });
}

/**
 * Update the priority tier of a still-queued waiter identified by `token`.
 * No-op if the waiter was already granted or not found.
 */
export function setCanvasMountPriority(
    token: CanvasMountToken,
    priority: CanvasMountPriority,
): boolean {
    if (priority === 'visible') {
        const idx = offscreenWaiters.findIndex((w) => w.token === token);
        if (idx === -1) return false;
        const [waiter] = offscreenWaiters.splice(idx, 1);
        visibleWaiters.push(waiter);
        drain();
        return true;
    }
    const idx = visibleWaiters.findIndex((w) => w.token === token);
    if (idx === -1) return false;
    const [waiter] = visibleWaiters.splice(idx, 1);
    offscreenWaiters.push(waiter);
    drain();
    return true;
}

/**
 * Immediately promote a still-queued waiter to the front of the `'visible'`
 * queue (e.g. when the user pans an offscreen frame into the viewport) and
 * drain if a slot is available.
 */
export function promoteCanvasMountSlot(token: CanvasMountToken): boolean {
    const offIdx = offscreenWaiters.findIndex((w) => w.token === token);
    if (offIdx !== -1) {
        const [waiter] = offscreenWaiters.splice(offIdx, 1);
        visibleWaiters.unshift(waiter);
        drain();
        return true;
    }
    const visIdx = visibleWaiters.findIndex((w) => w.token === token);
    if (visIdx !== -1) {
        if (visIdx > 0) {
            const [waiter] = visibleWaiters.splice(visIdx, 1);
            visibleWaiters.unshift(waiter);
        }
        drain();
        return true;
    }
    return false;
}
