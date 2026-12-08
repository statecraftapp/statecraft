import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Lazy-mount helper for the components palette (issue #158).
 *
 * A large design system renders one live iframe per component tile, each
 * evaluating the entire DS bundle in its own realm — hundreds of tiles = a
 * frozen panel. This hook lets a tile defer mounting its iframe until it is
 * near the viewport.
 *
 * `hasBeenNear` LATCHES `true` on the first intersection and never flips back:
 * this is lazy-MOUNT, not virtualize. Once a tile has booted we keep it (the
 * iframe cost is paid; unmounting would only churn). The palette is a real
 * native-scroll container so an IntersectionObserver composes cleanly here
 * (the canvas, a CSS-transform layer, needs the analytic path instead).
 *
 * Observers are shared per scroll `root` (module-keyed) so 200 tiles share one
 * IntersectionObserver rather than each owning their own.
 */

type Entry = {
    observer: IntersectionObserver;
    callbacks: Map<Element, () => void>;
};

// One observer per (root, rootMargin) pair. `null` root => viewport.
const registry = new Map<string, Entry>();

function keyFor(root: Element | null, rootMargin: string): string {
    // Elements aren't valid Map keys-as-strings; stamp a stable id on the node.
    let rootId = 'viewport';
    if (root) {
        const el = root as Element & { __scNearObsId?: string };
        if (!el.__scNearObsId) el.__scNearObsId = `r${(registry.size + 1)}-${rootMargin}`;
        rootId = el.__scNearObsId;
    }
    return `${rootId}::${rootMargin}`;
}

function getEntry(root: Element | null, rootMargin: string): Entry {
    const key = keyFor(root, rootMargin);
    let entry = registry.get(key);
    if (!entry) {
        const callbacks = new Map<Element, () => void>();
        const observer = new IntersectionObserver(
            (entries) => {
                for (const e of entries) {
                    if (!e.isIntersecting) continue;
                    const cb = callbacks.get(e.target);
                    if (cb) {
                        // Latch + stop watching this element; it's done.
                        observer.unobserve(e.target);
                        callbacks.delete(e.target);
                        cb();
                    }
                }
            },
            { root: root ?? null, rootMargin },
        );
        entry = { observer, callbacks };
        registry.set(key, entry);
    }
    return entry;
}

/**
 * Returns `[refCallback, hasBeenNear]`. Attach `refCallback` to the element you
 * want to lazily reveal; `hasBeenNear` flips to `true` (once, permanently) when
 * that element first comes within `rootMargin` of the scroll `root`.
 */
export function useNearViewport(opts: {
    root: Element | null;
    rootMargin?: string;
}): [(node: Element | null) => void, boolean] {
    const { root, rootMargin = '600px 0px' } = opts;
    const [hasBeenNear, setHasBeenNear] = useState(false);
    const nodeRef = useRef<Element | null>(null);
    const hasBeenNearRef = useRef(false);

    const stopObserving = useCallback(() => {
        const node = nodeRef.current;
        if (!node) return;
        const entry = registry.get(keyFor(root, rootMargin));
        if (entry) {
            entry.observer.unobserve(node);
            entry.callbacks.delete(node);
        }
    }, [root, rootMargin]);

    const refCallback = useCallback(
        (node: Element | null) => {
            // Detaching from the previous node.
            if (nodeRef.current && nodeRef.current !== node) stopObserving();
            nodeRef.current = node;
            if (!node || hasBeenNearRef.current) return;
            const entry = getEntry(root, rootMargin);
            entry.callbacks.set(node, () => {
                hasBeenNearRef.current = true;
                setHasBeenNear(true);
            });
            entry.observer.observe(node);
        },
        [root, rootMargin, stopObserving],
    );

    useEffect(() => stopObserving, [stopObserving]);

    return [refCallback, hasBeenNear];
}
