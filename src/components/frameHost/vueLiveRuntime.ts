/**
 * Parent-side controller for a Vue state frame's iframe runtime.
 *
 * The iframe boots a small ESM module (see `buildVueFrameSrcdoc`) that
 * publishes `window.__sc = { mount, unmount }`. This wrapper waits for that
 * surface to appear, then proxies parent-side `setSource(code, scope)` calls
 * into the iframe's `mount`. Errors caught inside the iframe are forwarded
 * back via `postMessage`; subscribers register through `onError`.
 *
 * Same-origin srcdoc iframes let us reach across realms via
 * `iframe.contentWindow.__sc` directly — postMessage is reserved for the
 * error/ready *signals* from inside the iframe outward, where the iframe
 * doesn't have a stable handle on the parent.
 */
export interface VueIframeApi {
    ready: boolean;
    mount(source: string, scope: Record<string, unknown>): void;
    unmount(): void;
}

export interface VueRuntimeErrorDetails {
    stack?: string;
    componentStack?: string;
}

export interface VueRuntimeHandle {
    /**
     * Push a new source string into the iframe. Calls the iframe's
     * `__sc.mount(source, scope)`. Safe to call before ready — the runtime
     * queues the latest pending source and applies it once the iframe
     * publishes `__sc`.
     */
    setSource(source: string, scope: Record<string, unknown>): void;
    /**
     * Subscribe to runtime errors (compile / setup / render). Returns an
     * unsubscribe function. Errors are deduped per render — only the most
     * recent error per `setSource` call is delivered.
     */
    onError(cb: (message: string, details?: VueRuntimeErrorDetails) => void): () => void;
    /**
     * Resolves once the iframe's bootstrap module has run and `__sc` is
     * callable. Useful for tests; production callers can just call
     * `setSource` and rely on the queue.
     */
    whenReady(): Promise<void>;
    /**
     * Tear down listeners. The caller is responsible for the iframe element
     * itself; this only unhooks parent-side bookkeeping.
     */
    dispose(): void;
}

export function createVueRuntimeHandle(
    iframeWindow: Window,
): VueRuntimeHandle {
    const errorListeners = new Set<(message: string, details?: VueRuntimeErrorDetails) => void>();
    const readyResolvers: Array<() => void> = [];
    let pending: { source: string; scope: Record<string, unknown> } | null = null;

    const getApi = (): VueIframeApi | null => {
        const api = (iframeWindow as unknown as { __sc?: VueIframeApi }).__sc;
        return api && api.ready ? api : null;
    };

    const flushPending = () => {
        const api = getApi();
        if (!api || !pending) return;
        const { source, scope } = pending;
        pending = null;
        api.mount(source, scope);
    };

    // Same-origin: we can listen for postMessage on the iframe's own window.
    // Filtering by source keeps stray messages from other iframes out.
    const onMessage = (e: MessageEvent) => {
        if (e.source !== iframeWindow) return;
        const data = e.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'sc:vue-ready') {
            flushPending();
            while (readyResolvers.length) {
                const r = readyResolvers.shift();
                r?.();
            }
        } else if (data.type === 'sc:vue-error') {
            const message = typeof data.message === 'string' ? data.message : 'Vue runtime error';
            const details: VueRuntimeErrorDetails = {
                stack: typeof data.stack === 'string' ? data.stack : undefined,
                componentStack: typeof data.componentStack === 'string' ? data.componentStack : undefined,
            };
            for (const cb of errorListeners) cb(message, details);
        }
    };
    window.addEventListener('message', onMessage);

    return {
        setSource(source, scope) {
            pending = { source, scope };
            // If the iframe is already ready, flush immediately. Otherwise
            // the message handler above will drain `pending` on ready.
            flushPending();
        },
        onError(cb) {
            errorListeners.add(cb);
            return () => {
                errorListeners.delete(cb);
            };
        },
        whenReady() {
            if (getApi()) return Promise.resolve();
            return new Promise<void>((resolve) => {
                readyResolvers.push(resolve);
            });
        },
        dispose() {
            window.removeEventListener('message', onMessage);
            errorListeners.clear();
            readyResolvers.length = 0;
            pending = null;
            const api = getApi();
            if (api) {
                try { api.unmount(); } catch { /* noop */ }
            }
        },
    };
}
