/**
 * Per-component subscription store for captured palette screenshots.
 *
 * Why this exists rather than a Map on the capture context: a catalog can be
 * hundreds of components (440 in the largest design system here), and both the
 * rig's current snippet and the set of stored shots change once per capture. If
 * either lives in state above the tile list, every capture re-renders every
 * tile — several hundred captures times several hundred tiles, which is enough
 * main-thread work that the queue never drains and the panel sits on spinners
 * for ever. It looks exactly like a hung gate and is not one.
 *
 * So a tile subscribes to its own snippet hash and re-renders only when that
 * one shot arrives. Same shape as `runtimeErrorStore` / `parseErrorStore`.
 */

type Listener = () => void;

export class ShotStore {
    private urls = new Map<string, string>();
    private listeners = new Map<string, Set<Listener>>();

    get(hash: string): string | undefined {
        return this.urls.get(hash);
    }

    subscribe(hash: string, cb: Listener): () => void {
        let set = this.listeners.get(hash);
        if (!set) { set = new Set(); this.listeners.set(hash, set); }
        set.add(cb);
        return () => {
            const s = this.listeners.get(hash);
            if (!s) return;
            s.delete(cb);
            if (s.size === 0) this.listeners.delete(hash);
        };
    }

    private notify(hash: string): void {
        const set = this.listeners.get(hash);
        if (!set) return;
        for (const cb of set) cb();
    }

    set(hash: string, url: string): void {
        if (this.urls.get(hash) === url) return;
        this.urls.set(hash, url);
        this.notify(hash);
    }

    /**
     * Reconcile against the authoritative set from the server, notifying only
     * the hashes that actually changed. The whole point is that one arriving
     * shot wakes one tile, so a blanket notify here would undo it.
     */
    replaceAll(next: Map<string, string>): void {
        const touched: string[] = [];
        for (const [hash, url] of next) {
            if (this.urls.get(hash) !== url) touched.push(hash);
        }
        for (const hash of this.urls.keys()) {
            if (!next.has(hash)) touched.push(hash);
        }
        if (touched.length === 0) return;
        this.urls = new Map(next);
        for (const hash of touched) this.notify(hash);
    }

    clear(): void {
        const hashes = [...this.urls.keys()];
        this.urls = new Map();
        for (const hash of hashes) this.notify(hash);
    }
}
