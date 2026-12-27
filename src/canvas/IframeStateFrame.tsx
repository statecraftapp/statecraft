// Single frame-host component for isolated origins (`canvas.*` and `play.*`).
// Never mount this in the editor bundle (`editor.*`), where `srcdoc` frames
// would inherit the editor's origin and auth state.
import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CanvasRouterIsolation } from './routerIsolation';
import { PreviewOrError, ReportLiveError, StateLiveProvider } from '../components/DebouncedLiveError';
import { DesignSystemAdapter } from '../types/designSystem';
import { buildFrameSrcdoc } from '../components/frameHost/buildFrameSrcdoc';
import { buildVueFrameSrcdoc } from '../components/frameHost/buildVueFrameSrcdoc';
import { createVueRuntimeHandle, type VueRuntimeHandle } from '../components/frameHost/vueLiveRuntime';
import { buildReactFrameSrcdoc } from '../components/frameHost/buildReactFrameSrcdoc';
import { createReactRuntimeHandle, type ReactRuntimeHandle } from '../components/frameHost/reactLiveRuntime';
import { useIframeContainer } from '../components/frameHost/useIframeContainer';
import { useFrameSwap, type ShownFrame } from '../components/frameHost/useFrameSwap';
import { guardFrameSrcdoc } from '../components/frameHost/frameLoopGuard';
import { toHostCoords } from '../components/frameHost/frameCoords';
import { useDesignSystem } from '../store/DesignSystemContext';
import { stampElementIds } from '../utils/stampElementIds';
import { useParseError } from '../utils/parseErrorStore';
import { setRuntimeError, clearRuntimeError } from '../utils/runtimeErrorStore';
import { validateStateJsx } from '../utils/astUtils';
import { validateVueTemplate } from '../utils/vueAstUtils';
import {
    IFRAME_COPY_EVENT,
    IFRAME_PASTE_EVENT,
    type IframeCopyDetail,
    type IframePasteDetail,
} from '../utils/externalPaste';

const EMPTY_SCOPE: Record<string, unknown> = Object.freeze({});

/**
 * Placeholder markup rendered when the banned-identifier check flags a state.
 * Kept as static strings with no banned identifiers.
 */
const BANNED_PLACEHOLDER_REACT =
    `<div style={{padding:'1.5rem',color:'#ffb870',background:'rgba(255,165,0,0.08)',border:'1px solid rgba(255,165,0,0.35)',borderRadius:8,fontFamily:'system-ui,sans-serif',fontSize:14,lineHeight:1.5}}>` +
    `<div style={{fontWeight:600,marginBottom:'.4rem'}}>Security policy blocked render</div>` +
    `Remove the disallowed identifier highlighted in the editor banner to render this state.` +
    `</div>`;
const BANNED_PLACEHOLDER_VUE =
    `<template>` +
    `<div style="padding:1.5rem;color:#ffb870;background:rgba(255,165,0,0.08);border:1px solid rgba(255,165,0,0.35);border-radius:8px;font-family:system-ui,sans-serif;font-size:14px;line-height:1.5">` +
    `<div style="font-weight:600;margin-bottom:0.4rem">Security policy blocked render</div>` +
    `Remove the disallowed identifier highlighted in the editor banner to render this state.` +
    `</div>` +
    `</template>`;

export interface IframeStateFrameHandle {
    iframe: HTMLIFrameElement | null;
    innerContainer: HTMLElement | null;
    innerDocument: Document | null;
    innerWindow: Window | null;
}

export interface IframeReadyPayload {
    iframe: HTMLIFrameElement;
    innerContainer: HTMLElement;
    innerDocument: Document;
    innerWindow: Window;
}

interface Props {
    codeToRender: string;
    stateId: string;
    adapter: DesignSystemAdapter;
    selectedElementIds: string[];
    hoveredElementId: string | null;
    innerRef?: React.Ref<IframeStateFrameHandle>;
    /**
     * Fires when the iframe's contentDocument is ready. Canvas uses this to
     * attach native event listeners (click/pointerdown/mousemove) against the
     * inner document and to retarget element queries.
     */
    onReady?: (payload: IframeReadyPayload | null) => void;
    /**
     * When true, the iframe body scrolls instead of clipping. Canvas leaves
     * this off (frames are sized exactly); Play turns it on since the iframe
     * is full-viewport and user JSX can exceed it.
     */
    scrollable?: boolean;
    /**
     * Authoring framework for `codeToRender`. Defaults to `'react'` (rendered via
     * react-live + `createPortal` on the legacy path, or an in-iframe runtime when
     * `adapter.reactIframeLoad` is set). `'vue'` uses the in-iframe Vue 3 runtime
     * (`buildVueFrameSrcdoc` + `createVueRuntimeHandle`).
     */
    framework?: 'react' | 'vue';
}

/**
 * Renders a state frame inside a same-origin iframe on the isolated canvas host
 * (`canvas.<domain>`, no editor auth). Legacy React reuses the host's React via
 * `createPortal`; `useReactRealm` and Vue boot an in-iframe runtime.
 *
 * Stylesheets, fonts, and selection CSS stay scoped inside the iframe `<head>`.
 */
export const IframeStateFrame: React.FC<Props> = ({
    codeToRender,
    stateId,
    adapter,
    selectedElementIds,
    hoveredElementId,
    innerRef,
    onReady,
    scrollable = false,
    framework = 'react',
}) => {
    const iframeRef = useRef<HTMLIFrameElement>(null);
    // In-iframe React runtime is active whenever the adapter provides reactIframeLoad.
    const useReactRealm = framework === 'react' && !!adapter.reactIframeLoad;
    const srcdoc = useMemo(
        () => {
            if (framework === 'vue') return buildVueFrameSrcdoc(adapter, { scrollable });
            if (useReactRealm) return buildReactFrameSrcdoc(adapter, { scrollable });
            return buildFrameSrcdoc(adapter, { scrollable });
        },
        [adapter, scrollable, framework, useReactRealm],
    );
    // Freeze srcdoc updates past a rolling-window reload cap.
    const guardedSrcdoc = guardFrameSrcdoc(stateId, srcdoc);
    // In-iframe runtimes keep the current document visible until the replacement
    // renders in a standby iframe (see `useFrameSwap`).
    const inFrameRuntime = framework === 'vue' || useReactRealm;
    const [shown, setShown] = useState<ShownFrame>(() => ({ key: 0, srcdoc: guardedSrcdoc }));
    const activeSrcdoc = inFrameRuntime ? shown.srcdoc : guardedSrcdoc;
    const handle = useIframeContainer(iframeRef, activeSrcdoc, shown.key);

    // Validate at the render boundary so edits from any surface are checked.
    // Pass 0ms debounce so `banned-identifier` blocks render immediately.
    const parseError = useParseError(stateId, 0);
    useEffect(() => {
        if (framework === 'vue') validateVueTemplate(stateId, codeToRender);
        else validateStateJsx(stateId, codeToRender);
    }, [codeToRender, stateId, framework]);
    const safeCodeToRender = parseError?.kind === 'banned-identifier'
        ? (framework === 'vue' ? BANNED_PLACEHOLDER_VUE : BANNED_PLACEHOLDER_REACT)
        : codeToRender;

    useImperativeHandle(
        innerRef,
        () => ({
            iframe: iframeRef.current,
            innerContainer: handle?.innerContainer ?? null,
            innerDocument: handle?.iframeDoc ?? null,
            innerWindow: handle?.iframeWindow ?? null,
        }),
        [handle],
    );

    useEffect(() => {
        if (!onReady) return;
        if (handle && iframeRef.current) {
            onReady({
                iframe: iframeRef.current,
                innerContainer: handle.innerContainer,
                innerDocument: handle.iframeDoc,
                innerWindow: handle.iframeWindow,
            });
            return () => onReady(null);
        }
    }, [handle, onReady]);

    /**
     * Stamps `data-element-id`, `data-pid`, and `data-transition` onto rendered DOM
     * nodes whose React components didn't forward props onto their root element.
     * Observes mutations on `innerContainer` and any discovered open shadow roots;
     * `hasAttribute` fast-paths nodes that already received markers via props.
     */
    useEffect(() => {
        if (!handle) return;
        const root = handle.innerContainer;
        const observed = new WeakSet<ShadowRoot>();
        const observers: MutationObserver[] = [];

        const stamp = () => {
            stampElementIds(root, (shadowRoot) => {
                if (observed.has(shadowRoot)) return;
                observed.add(shadowRoot);
                observe(shadowRoot);
            });
        };
        const observe = (target: Node) => {
            const obs = new MutationObserver(stamp);
            obs.observe(target, { childList: true, subtree: true });
            observers.push(obs);
        };

        observe(root);
        stamp();
        return () => observers.forEach((obs) => obs.disconnect());
    }, [handle]);

    // Mirror `themeMode` onto the iframe root as `data-theme`, which
    // `[data-theme="dark"]` rules from `tokensCssFromYaml` key off.
    const { themeMode } = useDesignSystem();
    const swap = useFrameSwap({
        enabled: inFrameRuntime,
        framework,
        handle,
        shown,
        srcdoc: guardedSrcdoc,
        code: safeCodeToRender,
        themeMode,
        scope: adapter.scope ?? {},
        onSwap: setShown,
    });
    useEffect(() => {
        if (!handle) return;
        handle.iframeDoc.documentElement.setAttribute('data-theme', themeMode);
    }, [handle, themeMode]);

    // React realm path: drives `window.__sc.mount` via `createReactRuntimeHandle`
    // and routes render errors/status into `runtimeErrorStore`.
    const reactRuntimeRef = useRef<ReactRuntimeHandle | null>(null);
    useEffect(() => {
        if (!useReactRealm || !handle) return;
        const runtime = createReactRuntimeHandle(handle.iframeWindow);
        runtime.onError((message, severity, details) => {
            if (severity === 'warning') {
                console.warn('[React realm] ' + stateId + ':', message);
                return;
            }
            console.error('[React realm] ' + stateId + ':', message);
            setRuntimeError(stateId, message, {
                source: 'react',
                stack: details?.stack,
                componentStack: details?.componentStack,
            });
        });
        // Per-render status is the only signal that clears a previously flagged state.
        runtime.onRenderStatus((error, details) => {
            if (error) {
                console.error('[React realm] ' + stateId + ':', error);
                setRuntimeError(stateId, error, {
                    source: 'react',
                    stack: details?.stack,
                    componentStack: details?.componentStack,
                });
            } else {
                clearRuntimeError(stateId);
            }
        });
        reactRuntimeRef.current = runtime;
        return () => {
            runtime.dispose();
            reactRuntimeRef.current = null;
            clearRuntimeError(stateId);
        };
    }, [useReactRealm, handle, stateId]);

    useEffect(() => {
        if (!useReactRealm || !handle) return;
        const runtime = reactRuntimeRef.current;
        if (!runtime) return;
        runtime.setSource(safeCodeToRender, { themeMode });
    }, [useReactRealm, handle, safeCodeToRender, themeMode, stateId]);

    // Forward keydown events to the host window so Canvas shortcuts work when
    // focus is inside a frame, except while typing in editable elements.
    useEffect(() => {
        if (!handle) return;
        const { iframeWindow, iframeDoc } = handle;
        const isEditable = (el: Element | null) => {
            if (!el) return false;
            const tag = el.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
            return (el as HTMLElement).isContentEditable;
        };
        const forward = (e: KeyboardEvent) => {
            if (isEditable(iframeDoc.activeElement)) return;
            // Cancel WebKit's "Backspace navigates back" default in WKWebView
            // so Backspace cannot pop top-level history and discard editor state.
            if (e.key === 'Backspace') e.preventDefault();
            window.dispatchEvent(new KeyboardEvent('keydown', {
                key: e.key,
                code: e.code,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
                altKey: e.altKey,
                repeat: e.repeat,
                bubbles: true,
                cancelable: true,
            }));
        };
        const forwardCopy = (e: ClipboardEvent) => {
            if (isEditable(iframeDoc.activeElement)) return;
            if (iframeWindow.getSelection()?.toString()) return;
            const dt = e.clipboardData;
            if (!dt) return;
            const detail: IframeCopyDetail = {
                setText: (text: string) => {
                    dt.setData('text/plain', text);
                    e.preventDefault();
                },
            };
            window.dispatchEvent(new CustomEvent<IframeCopyDetail>(IFRAME_COPY_EVENT, { detail }));
        };
        const forwardPaste = (e: ClipboardEvent) => {
            if (isEditable(iframeDoc.activeElement)) return;
            const dt = e.clipboardData;
            if (!dt) return;
            const files: File[] = [];
            for (const item of Array.from(dt.items ?? [])) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const f = item.getAsFile();
                    if (f) files.push(f);
                }
            }
            const text = dt.getData('text/plain') || '';
            if (files.length > 0 || text) {
                e.preventDefault();
            }
            const detail: IframePasteDetail = { text, files };
            window.dispatchEvent(new CustomEvent<IframePasteDetail>(IFRAME_PASTE_EVENT, { detail }));
        };
        iframeWindow.addEventListener('keydown', forward);
        iframeWindow.addEventListener('copy', forwardCopy);
        iframeWindow.addEventListener('paste', forwardPaste);
        return () => {
            iframeWindow.removeEventListener('keydown', forward);
            iframeWindow.removeEventListener('copy', forwardCopy);
            iframeWindow.removeEventListener('paste', forwardPaste);
        };
    }, [handle]);

    // Forward wheel events to the host for Canvas zoom/pan so ctrl+wheel does not
    // trigger browser page zoom inside the iframe.
    useEffect(() => {
        if (!handle) return;
        const { iframeWindow } = handle;
        const iframeEl = iframeRef.current;
        if (!iframeEl) return;
        const forwardWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) e.preventDefault();
            // Translate local coordinates through the iframe's rendered CSS scale
            // so ctrl+wheel zoom anchors accurately in Chrome/Firefox.
            const { x, y } = toHostCoords(iframeEl, e.clientX, e.clientY);
            iframeEl.dispatchEvent(new WheelEvent('wheel', {
                deltaX: e.deltaX,
                deltaY: e.deltaY,
                deltaZ: e.deltaZ,
                deltaMode: e.deltaMode,
                clientX: x,
                clientY: y,
                ctrlKey: e.ctrlKey,
                metaKey: e.metaKey,
                shiftKey: e.shiftKey,
                altKey: e.altKey,
                bubbles: true,
                cancelable: true,
            }));
        };
        iframeWindow.addEventListener('wheel', forwardWheel, { passive: false });
        return () => iframeWindow.removeEventListener('wheel', forwardWheel);
    }, [handle]);

    // Vue path: drives `window.__sc.mount` via `createVueRuntimeHandle` and forwards
    // errors to `runtimeErrorStore`.
    const vueRuntimeRef = useRef<VueRuntimeHandle | null>(null);

    useEffect(() => {
        if (framework !== 'vue') return;
        if (!handle) return;
        const runtime = createVueRuntimeHandle(handle.iframeWindow);
        runtime.onError((message, details) => {
            // Vue runtime reports errors only; successful re-mounts clear the error below.
            console.error('[Vue] ' + stateId + ':', message);
            setRuntimeError(stateId, message, {
                source: 'vue',
                stack: details?.stack,
                componentStack: details?.componentStack,
            });
        });
        vueRuntimeRef.current = runtime;
        return () => {
            runtime.dispose();
            vueRuntimeRef.current = null;
            clearRuntimeError(stateId);
        };
    }, [framework, handle, stateId]);

    useEffect(() => {
        if (framework !== 'vue') return;
        // Depends on `handle` so this runs after the runtime-creating effect on mount.
        if (!handle) return;
        const runtime = vueRuntimeRef.current;
        if (!runtime) return;
        // Clear before re-mounting since the Vue runtime only reports failures, not success.
        clearRuntimeError(stateId);
        runtime.setSource(safeCodeToRender, adapter.scope ?? EMPTY_SCOPE);
    }, [framework, handle, safeCodeToRender, adapter.scope, stateId]);

    useEffect(() => {
        // Inject selection/hover CSS imperatively for in-iframe runtimes (legacy
        // React renders the <style> inside LiveProvider below).
        if (!(framework === 'vue' || useReactRealm)) return;
        if (!handle) return;
        const doc = handle.iframeDoc;
        const STYLE_ID = 'sc-vue-selection-style';
        let styleEl = doc.getElementById(STYLE_ID) as HTMLStyleElement | null;
        if (!styleEl) {
            styleEl = doc.createElement('style');
            styleEl.id = STYLE_ID;
            styleEl.setAttribute('data-sc', 'vue-selection');
            doc.head.appendChild(styleEl);
        }
        const selectedSelector = selectedElementIds.length
            ? selectedElementIds.map(id => `[data-element-id="${id}"]`).join(', ')
            : '[data-element-id="__none__"]';
        styleEl.textContent = `
            ${selectedSelector} {
                outline: 2px solid var(--sc-selection) !important;
                outline-offset: 2px;
                position: relative;
                z-index: 10;
            }
            ${selectedElementIds.map(id => `[data-element-id="${id}"] [data-element-id="${id}"] { outline: none !important; }`).join('\n')}
            [data-element-id="${hoveredElementId ?? '__none__'}"] {
                outline: 1px dashed var(--sc-selection);
                outline-offset: 1px;
            }
            [data-element-id="${hoveredElementId ?? '__none__'}"] [data-element-id="${hoveredElementId ?? '__none__'}"] {
                outline: none !important;
            }
            [data-dragging="true"] {
                opacity: 0.4 !important;
            }
            [data-sc-editing="true"],
            [data-sc-editing="true"]:hover {
                outline: 2px solid var(--sc-selection) !important;
                outline-offset: 2px;
                cursor: text !important;
                user-select: text;
            }
        `;
    }, [framework, useReactRealm, handle, selectedElementIds, hoveredElementId]);

    const Wrapper = adapter.ThemeWrapper;
    const FrameComponent = adapter.frameComponent;

    const liveContent = (
        // Key on adapter id to remount StateLiveProvider and clear cached errors on DS swap.
        // CanvasRouterIsolation provides no-op router contexts (react-router-dom, wouter)
        // so DS components using <Link> do not crash without a real <Router>.
        <StateLiveProvider key={adapter.id} code={safeCodeToRender} scope={adapter.scope}>
            <style>{`
                /* Outline selected elements based on data-element-id */
                ${selectedElementIds.map(id => `[data-element-id="${id}"]`).join(', ') || '[data-element-id="__none__"]'} {
                    outline: 2px solid var(--sc-selection) !important;
                    outline-offset: 2px;
                    position: relative;
                    z-index: 10;
                }
                /* Keep the outline only on the topmost node for each selected id */
                ${selectedElementIds.map(id => `[data-element-id="${id}"] [data-element-id="${id}"] { outline: none !important; }`).join('\n')}
                /* JS-driven hover outline (overlay blocks native :hover) */
                [data-element-id="${hoveredElementId ?? '__none__'}"] {
                    outline: 1px dashed var(--sc-selection);
                    outline-offset: 1px;
                }
                [data-element-id="${hoveredElementId ?? '__none__'}"] [data-element-id="${hoveredElementId ?? '__none__'}"] {
                    outline: none !important;
                }
                /* Dim the element being dragged */
                [data-dragging="true"] {
                    opacity: 0.4 !important;
                }
                /* Override selection/hover styling while a text is being edited in place */
                [data-sc-editing="true"],
                [data-sc-editing="true"]:hover {
                    outline: 2px solid var(--sc-selection) !important;
                    outline-offset: 2px;
                    cursor: text !important;
                    user-select: text;
                }
            `}</style>
            <CanvasRouterIsolation>
                <PreviewOrError
                    previewStyle={{ width: '100%', height: '100%' }}
                    realm="frame"
                    scope={adapter.scope}
                />
            </CanvasRouterIsolation>
            <ReportLiveError stateId={stateId} />
        </StateLiveProvider>
    );

    // Wrap order (innermost out): LiveProvider -> FrameComponent -> ThemeWrapper.
    // FrameComponent sits inside ThemeWrapper so it can read YAML providers.
    const inFrameComponent = FrameComponent ? (
        <FrameComponent>{liveContent}</FrameComponent>
    ) : liveContent;

    const themed = Wrapper ? (
        <Wrapper>{inFrameComponent}</Wrapper>
    ) : (
        <div style={{ width: '100%', height: '100%' }}>{inFrameComponent}</div>
    );

    const cached = themed;

    // In-iframe runtimes render only the iframe; mounting is handled by effects above.
    if (inFrameRuntime) {
        const frameStyle: React.CSSProperties = {
            width: '100%',
            height: '100%',
            border: 0,
            display: 'block',
            background: 'transparent',
        };
        // The hidden copy comes after the frame on screen, so removing the
        // old frame does not move the copy in the DOM and reload it.
        return (
            <div style={{ position: 'relative', width: '100%', height: '100%' }}>
                <iframe key={shown.key} ref={iframeRef} srcDoc={shown.srcdoc} title="state-frame" style={frameStyle} />
                {swap.standby && (
                    <iframe
                        key={swap.standby.key}
                        ref={swap.standbyRef}
                        srcDoc={swap.standby.srcdoc}
                        title="state-frame-loading"
                        aria-hidden
                        tabIndex={-1}
                        style={{ ...frameStyle, position: 'absolute', inset: 0, visibility: 'hidden', pointerEvents: 'none' }}
                    />
                )}
            </div>
        );
    }

    return (
        <>
            <iframe
                ref={iframeRef}
                srcDoc={guardedSrcdoc}
                title="state-frame"
                style={{
                    width: '100%',
                    height: '100%',
                    border: 0,
                    display: 'block',
                    background: 'transparent',
                }}
            />
            {handle && createPortal(cached, handle.innerContainer)}
        </>
    );
};

