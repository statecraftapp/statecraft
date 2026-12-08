/**
 * FIFO concurrency limiter for booting palette preview iframes (issue #158).
 *
 * Even with lazy-mount, scrolling a large design system can bring dozens of
 * tiles "near" the viewport at once. Each tile's iframe evaluates the entire DS
 * bundle in its own realm — letting all of them boot simultaneously re-creates
 * the freeze we're trying to fix. This module-level queue caps how many tiles
 * are *booting* (mounted-but-not-yet-ready) at any moment.
 *
 * Usage: a near tile calls `acquireMountSlot()`, awaits the returned release
 * fn, mounts its iframe, then calls `release()` from the iframe's onReady. The
 * release frees the slot for the next waiter. Already-booted tiles hold no slot
 * (the cap is on concurrent *boots*, not on how many iframes exist at rest).
 */

export const MAX_CONCURRENT_BOOTS = 4;

type Release = () => void;

let active = 0;
const waiters: Array<(release: Release) => void> = [];

function grant(resolve: (release: Release) => void): void {
    active++;
    let released = false;
    const release: Release = () => {
        if (released) return; // idempotent — safe to call from onReady + cleanup
        released = true;
        active--;
        const next = waiters.shift();
        if (next) grant(next);
    };
    resolve(release);
}

/**
 * Resolves with a `release` fn once a boot slot is free. Call `release()` when
 * the iframe reports ready (or on unmount) to free the slot. `release()` is
 * idempotent.
 *
 * A caller that unmounts before its slot is granted should still `release()` the
 * slot once the promise resolves (guard with a `cancelled` flag): the queue
 * grants in FIFO order, so an abandoned waiter briefly takes its turn then frees
 * it for the next — self-healing, no separate cancel path needed.
 */
export function acquireMountSlot(): Promise<Release> {
    return new Promise<Release>((resolve) => {
        if (active < MAX_CONCURRENT_BOOTS) {
            grant(resolve);
        } else {
            waiters.push(resolve);
        }
    });
}
