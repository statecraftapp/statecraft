/**
 * Parent-side controller for a React state frame's iframe runtime
 * (Proposal A — per-state realm isolation).
 *
 * The iframe boots an ESM module (see `buildReactFrameSrcdoc`) that loads the
 * design-system bundle in its OWN realm, reconstructs scope + providers from
 * the serialisable config embedded in the srcdoc, and publishes
 * `window.__sc = { mount, unmount }`. This wrapper waits for that surface,
 * then proxies parent-side `setSource(compiledCode, themeMode)` calls into the
 * iframe's `mount`. Errors caught inside the iframe come back via
 * `postMessage`; subscribers register through `onError`.
 *
 * Mirrors `vueLiveRuntime.ts`. The two differ only in message tags and the
 * mount payload: React pushes pre-transpiled code + the active theme mode
 * (the iframe rebuilds its per-mode provider tree on each mount); the bundle
 * config itself is baked into the srcdoc, not pushed here.
 *
 * Same-origin srcdoc iframes let us reach `iframe.contentWindow.__sc`
 * directly; postMessage is reserved for the ready/error/mounted *signals*
 * flowing outward, where the iframe has no stable handle on the parent.
 */
export interface ReactMountOptions {
    /** Active theme mode. The iframe picks the matching pre-resolved provider
     * tree (`$mode` markers) for this mount. */
    themeMode: 'light' | 'dark';
}

export interface ReactIframeApi {
    ready: boolean;
    mount(compiledCode: string, options: ReactMountOptions): void;
    unmount(): void;
}

/**
 * `warning` means the frame may still render correctly — a declared-but-absent
 * scope name, a missing router package. `error` means it can't.
 */
export type ReactRuntimeSeverity = 'error' | 'warning';

export interface ReactRuntimeHandle {
    /**
     * Push transpiled code + the active theme mode into the iframe. Calls the
     * iframe's `__sc.mount`. Safe to call before ready — the latest pending
     * payload is queued and applied once the iframe publishes `__sc`.
     */
    setSource(compiledCode: string, options: ReactMountOptions): void;
    /**
     * Subscribe to one-shot boot/mount diagnostics. Returns an unsubscribe
     * function. For the per-render verdict use `onRenderStatus` — this channel
     * fires for things that happen outside `LiveProvider` and never clears.
     */
    onError(cb: (message: string, severity: ReactRuntimeSeverity) => void): () => void;
    /**
     * Subscribe to the authoritative per-render status from inside the
     * iframe's `LiveProvider`. Fires on every render with the current error, or
     * `null` when the render is clean — so a subscriber can both flag and
     * un-flag the state. Returns an unsubscribe function.
     */
    onRenderStatus(cb: (error: string | null) => void): () => void;
    /** Resolves once the iframe bootstrap has run and `__sc` is callable. */
    whenReady(): Promise<void>;
    /** Tear down parent-side bookkeeping. The caller owns the iframe element. */
    dispose(): void;
}

export function createReactRuntimeHandle(iframeWindow: Window): ReactRuntimeHandle {
    const errorListeners = new Set<(message: string, severity: ReactRuntimeSeverity) => void>();
    const renderStatusListeners = new Set<(error: string | null) => void>();
    const readyResolvers: Array<() => void> = [];
    let pending: { compiledCode: string; options: ReactMountOptions } | null = null;
    // The code last mounted. A frame on a webpack or Rspack dev server reloads
    // itself when the build's JavaScript changes, and needs its code again.
    let mounted: { compiledCode: string; options: ReactMountOptions } | null = null;

    const getApi = (): ReactIframeApi | null => {
        const api = (iframeWindow as unknown as { __sc?: ReactIframeApi }).__sc;
        return api && api.ready ? api : null;
    };

    const flushPending = () => {
        const api = getApi();
        if (!api || !pending) return;
        const { compiledCode, options } = pending;
        mounted = pending;
        pending = null;
        api.mount(compiledCode, options);
    };

    const onMessage = (e: MessageEvent) => {
        if (e.source !== iframeWindow) return;
        const data = e.data;
        if (!data || typeof data !== 'object') return;
        if (data.type === 'sc:react-ready') {
            if (!pending && mounted) pending = mounted;
            flushPending();
            while (readyResolvers.length) {
                const r = readyResolvers.shift();
                r?.();
            }
        } else if (data.type === 'sc:react-error') {
            const message = typeof data.message === 'string' ? data.message : 'React runtime error';
            const severity: ReactRuntimeSeverity = data.severity === 'warning' ? 'warning' : 'error';
            for (const cb of errorListeners) cb(message, severity);
        } else if (data.type === 'sc:react-render') {
            const error = typeof data.error === 'string' && data.error ? data.error : null;
            for (const cb of renderStatusListeners) cb(error);
        }
    };
    window.addEventListener('message', onMessage);

    return {
        setSource(compiledCode, options) {
            pending = { compiledCode, options };
            flushPending();
        },
        onError(cb) {
            errorListeners.add(cb);
            return () => {
                errorListeners.delete(cb);
            };
        },
        onRenderStatus(cb) {
            renderStatusListeners.add(cb);
            return () => {
                renderStatusListeners.delete(cb);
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
            renderStatusListeners.clear();
            readyResolvers.length = 0;
            pending = null;
            mounted = null;
            const api = getApi();
            if (api) {
                try { api.unmount(); } catch { /* noop */ }
            }
        },
    };
}
