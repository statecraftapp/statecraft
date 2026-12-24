import { useEffect, useRef, useState } from 'react';
import type { IframeContainerHandle } from './useIframeContainer';
import { useIframeContainer } from './useIframeContainer';
import { createReactRuntimeHandle } from './reactLiveRuntime';
import { createVueRuntimeHandle } from './vueLiveRuntime';

/** Shows the new copy anyway when it has not rendered by then. */
const SWAP_TIMEOUT_MS = 10_000;

/**
 * After the copy says it has rendered, it is shown once its root has content
 * and has not changed for `QUIET_MS`. react-live compiles the code in an
 * effect after the first render, so the first render holds only an empty
 * wrapper. A copy still changing after `CONTENT_WAIT_MS` is shown anyway.
 */
const QUIET_MS = 30;
const CONTENT_WAIT_MS = 1_000;

/** Messages a copy sends when its first render is done, or has failed. */
const RENDERED = new Set(['sc:react-render', 'sc:vue-mounted', 'sc:vue-error']);

export interface ShownFrame {
    key: number;
    srcdoc: string;
}

export interface FrameSwap {
    /** The copy being loaded behind the frame on screen, if any. */
    standby: ShownFrame | null;
    standbyRef: React.RefObject<HTMLIFrameElement>;
}

interface Options {
    enabled: boolean;
    framework: 'react' | 'vue';
    /** The frame on screen. */
    handle: IframeContainerHandle | null;
    /** The document the frame on screen was loaded from. */
    shown: ShownFrame;
    /** The newest document for this frame. */
    srcdoc: string;
    code: string;
    themeMode: 'light' | 'dark';
    scope: Record<string, unknown>;
    /** Makes the copy the frame on screen. */
    onSwap: (frame: ShownFrame) => void;
}

/**
 * Replaces a frame without the frame going blank.
 *
 * Two things replace a frame:
 * - A new document for it, such as after the design system is published
 *   again.
 * - A frame on a dev server that cannot update in place, such as Next.js,
 *   posting `sc:frame-reload`. The canvas answers with `sc:frame-reload-ack`.
 *
 * Either way, the canvas loads a hidden copy behind the frame on screen and
 * mounts the frame's code in it. When the copy has rendered, it becomes the
 * frame on screen and the old one is removed. The copy comes after the old
 * iframe in the DOM, so removing the old one does not move the copy, and the
 * copy does not load again.
 */
export function useFrameSwap({
    enabled,
    framework,
    handle,
    shown,
    srcdoc,
    code,
    themeMode,
    scope,
    onSwap,
}: Options): FrameSwap {
    const [standby, setStandby] = useState<ShownFrame | null>(null);
    const nextKey = useRef(1);
    const standbyRef = useRef<HTMLIFrameElement>(null);

    const latest = useRef({ code, themeMode, scope, onSwap, srcdoc });
    latest.current = { code, themeMode, scope, onSwap, srcdoc };

    // A new document for the frame: load it behind the one on screen.
    useEffect(() => {
        if (!enabled || srcdoc === shown.srcdoc) {
            setStandby(null);
            return;
        }
        setStandby({ key: nextKey.current++, srcdoc });
    }, [enabled, srcdoc, shown.srcdoc]);

    // The frame on screen asks for a new copy of itself.
    useEffect(() => {
        if (!enabled || !handle) return;
        const win = handle.iframeWindow;
        const onMessage = (e: MessageEvent) => {
            if (e.source !== win) return;
            if (!e.data || e.data.type !== 'sc:frame-reload') return;
            win.postMessage({ type: 'sc:frame-reload-ack' }, '*');
            // A later request starts again, so the copy has the newest code.
            setStandby({ key: nextKey.current++, srcdoc: latest.current.srcdoc });
        };
        window.addEventListener('message', onMessage);
        return () => window.removeEventListener('message', onMessage);
    }, [enabled, handle]);

    const ready = useIframeContainer(standbyRef, standby?.srcdoc ?? '', standby?.key ?? null);

    // Mount the frame's code in the copy, and show the copy once it renders.
    const runtime = useRef<{ setSource: (code: string) => void } | null>(null);
    useEffect(() => {
        if (!ready || !standby) return;
        const frame = standby;
        const win = ready.iframeWindow;
        const root = ready.innerContainer;
        ready.iframeDoc.documentElement.setAttribute('data-theme', latest.current.themeMode);

        let swapped = false;
        let observer: MutationObserver | null = null;
        let contentTimer: ReturnType<typeof setTimeout> | null = null;
        let frameRequest = 0;
        const swap = () => {
            if (swapped) return;
            swapped = true;
            latest.current.onSwap(frame);
            setStandby((current) => (current?.key === frame.key ? null : current));
        };
        const swapWhenSettled = () => {
            if (observer) return;
            let changedAt = performance.now();
            observer = new MutationObserver(() => {
                changedAt = performance.now();
            });
            observer.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
            const check = () => {
                if (swapped) return;
                if (root.childElementCount > 0 && performance.now() - changedAt >= QUIET_MS) swap();
                else frameRequest = requestAnimationFrame(check);
            };
            frameRequest = requestAnimationFrame(check);
            contentTimer = setTimeout(swap, CONTENT_WAIT_MS);
        };
        const onMessage = (e: MessageEvent) => {
            if (e.source !== win || !e.data) return;
            const type = e.data.type;
            if (type === 'sc:react-error' && e.data.severity !== 'warning') swap();
            else if (RENDERED.has(type)) swapWhenSettled();
        };
        window.addEventListener('message', onMessage);
        const timer = setTimeout(swap, SWAP_TIMEOUT_MS);

        let dispose: () => void;
        if (framework === 'vue') {
            const vue = createVueRuntimeHandle(win);
            vue.setSource(latest.current.code, latest.current.scope);
            runtime.current = { setSource: (next) => vue.setSource(next, latest.current.scope) };
            dispose = () => vue.dispose();
        } else {
            const react = createReactRuntimeHandle(win);
            react.setSource(latest.current.code, { themeMode: latest.current.themeMode });
            runtime.current = { setSource: (next) => react.setSource(next, { themeMode: latest.current.themeMode }) };
            dispose = () => react.dispose();
        }
        return () => {
            clearTimeout(timer);
            if (contentTimer) clearTimeout(contentTimer);
            cancelAnimationFrame(frameRequest);
            observer?.disconnect();
            window.removeEventListener('message', onMessage);
            runtime.current = null;
            dispose();
        };
    }, [ready, standby, framework]);

    // Code edited while the copy loads goes to the copy too.
    useEffect(() => {
        runtime.current?.setSource(code);
    }, [code]);

    return { standby, standbyRef };
}
