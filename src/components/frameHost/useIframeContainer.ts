import { useEffect, useState } from 'react';

export interface IframeContainerHandle {
    iframeDoc: Document;
    iframeWindow: Window;
    innerContainer: HTMLElement;
}

/**
 * Waits for a same-origin iframe (loaded via `srcdoc`) to become ready and
 * returns its `#frame-root` container. The caller then uses `createPortal`
 * to render into `handle.innerContainer`, which keeps the iframe content
 * inside the parent's React tree so contexts (ProjectContext,
 * DesignSystemContext) propagate across the boundary.
 *
 * Returns `null` until the contentDocument is ready. Re-resolves when the
 * srcdoc changes (e.g. adapter swap creates a fresh document), and when
 * `instance` changes because the ref now points at a different iframe.
 */
export function useIframeContainer(
    iframeRef: React.RefObject<HTMLIFrameElement | null>,
    srcdoc: string,
    instance?: number | null,
): IframeContainerHandle | null {
    const [handle, setHandle] = useState<IframeContainerHandle | null>(null);

    useEffect(() => {
        const iframe = iframeRef.current;
        if (!iframe) return;
        let cancelled = false;

        const resolve = () => {
            if (cancelled) return;
            const doc = iframe.contentDocument;
            const win = iframe.contentWindow;
            if (!doc || !win) return;
            const container = doc.getElementById('frame-root');
            if (!container) return;
            setHandle({ iframeDoc: doc, iframeWindow: win, innerContainer: container });
        };

        const onLoad = () => resolve();
        iframe.addEventListener('load', onLoad);
        if (iframe.contentDocument?.readyState === 'complete') resolve();

        return () => {
            cancelled = true;
            iframe.removeEventListener('load', onLoad);
            setHandle(null);
        };
    }, [iframeRef, srcdoc, instance]);

    return handle;
}
