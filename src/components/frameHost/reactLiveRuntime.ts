/**
 * Parent-side controller for a React state frame's in-iframe runtime.
 *
 * The iframe boots an ESM module (see `buildReactFrameSrcdoc`) that loads the
 * design-system bundle in its own realm, builds scope and providers from the
 * embedded config, and exposes `window.__sc = { mount, unmount }`.
 *
 * Same-origin srcdoc iframes allow direct calls to `iframe.contentWindow.__sc`;
 * `postMessage` carries ready, error, and render-status signals back to the parent.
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
 * `'warning'` means the frame may still render (e.g. missing scope name or
 * router package). `'error'` means rendering failed.
 */
export type ReactRuntimeSeverity = 'error' | 'warning';

export interface ReactRuntimeErrorDetails {
    stack?: string;
    componentStack?: string;
}

export interface ReactRuntimeHandle {
    /**
     * Pushes transpiled code and active theme mode to `__sc.mount`. Calls before
     * ready are queued and applied once `__sc` is published.
     */
    setSource(compiledCode: string, options: ReactMountOptions): void;
    /**
     * Subscribes to one-shot boot/mount diagnostics outside `LiveProvider` (never
     * clears). Use `onRenderStatus` for per-render status.
     */
    onError(
        cb: (message: string, severity: ReactRuntimeSeverity, details?: ReactRuntimeErrorDetails) => void,
    ): () => void;
    /**
     * Subscribes to per-render status from the iframe's `LiveProvider`. Fires on
     * every render with the error string, or `null` when clean.
     */
    onRenderStatus(
        cb: (error: string | null, details?: ReactRuntimeErrorDetails) => void,
    ): () => void;
    /** Resolves once the iframe bootstrap has run and `__sc` is callable. */
    whenReady(): Promise<void>;
    /** Tear down parent-side bookkeeping. The caller owns the iframe element. */
    dispose(): void;
}

export function createReactRuntimeHandle(iframeWindow: Window): ReactRuntimeHandle {
    const errorListeners = new Set<
        (message: string, severity: ReactRuntimeSeverity, details?: ReactRuntimeErrorDetails) => void
    >();
    const renderStatusListeners = new Set<
        (error: string | null, details?: ReactRuntimeErrorDetails) => void
    >();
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
            const details: ReactRuntimeErrorDetails = {
                stack: typeof data.stack === 'string' ? data.stack : undefined,
                componentStack: typeof data.componentStack === 'string' ? data.componentStack : undefined,
            };
            for (const cb of errorListeners) cb(message, severity, details);
        } else if (data.type === 'sc:react-render') {
            const error = typeof data.error === 'string' && data.error ? data.error : null;
            const details: ReactRuntimeErrorDetails | undefined = error
                ? {
                      stack: typeof data.stack === 'string' ? data.stack : undefined,
                      componentStack: typeof data.componentStack === 'string' ? data.componentStack : undefined,
                  }
                : undefined;
            for (const cb of renderStatusListeners) cb(error, details);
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
