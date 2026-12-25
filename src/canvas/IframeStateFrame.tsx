// Single frame-host component for isolated origins (`canvas.*` and `play.*`).
// Never mount this in the editor bundle (`editor.*`), where `srcdoc` frames
// would inherit the editor's origin and auth state (issue #311).
import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LiveProvider } from 'react-live';
import { CanvasRouterIsolation } from './routerIsolation';
import { PreviewOrError, ReportLiveError } from '../components/DebouncedLiveError';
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

const EMPTY_SCOPE: Record<string, unknown> = Object.freeze({});

/**
 * Placeholder JSX rendered in place of any code the banned-identifier
 * walker has flagged. Defined as a string so react-live / the Vue runtime
 * just renders the message instead of evaluating the user's policy-
 * violating source. Single string with no banned identifiers itself.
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
     * Authoring framework for `codeToRender`. React (default, omitted) renders
     * JSX via react-live and a parent-side createPortal. Vue renders a
     * `<template>`-based SFC via an in-iframe Vue 3 runtime (see
     * `buildVueFrameSrcdoc` + `createVueRuntimeHandle`). Common iframe
     * concerns (theme mode, key/wheel forwarding, element-id stamping) apply
     * regardless of framework.
     */
    framework?: 'react' | 'vue';
}

/**
 * Renders a state frame inside a same-origin iframe. React is reused from the
 * parent via `createPortal`, so ProjectContext / DesignSystemContext /
 * callbacks pass through the boundary unchanged.
 *
 * The iframe owns its own <head>, stylesheet list, fonts, and frame-scoped
 * outline/hover CSS — nothing leaks into the host document.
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
    // React realm-isolation path: active whenever the adapter carries the
    // serialisable iframe-load config (the resolver populates it for every
    // React adapter). Vue always uses its own in-iframe path.
    const useReactRealm = framework === 'react' && !!adapter.reactIframeLoad;
    const srcdoc = useMemo(
        () => {
            if (framework === 'vue') return buildVueFrameSrcdoc(adapter, { scrollable });
            if (useReactRealm) return buildReactFrameSrcdoc(adapter, { scrollable });
            return buildFrameSrcdoc(adapter, { scrollable });
        },
        [adapter, scrollable, framework, useReactRealm],
    );
    // #222: bound runaway reloads — freeze past a rolling-window cap.
    // `guardedSrcdoc` is what actually reaches the iframe.
    const guardedSrcdoc = guardFrameSrcdoc(stateId, srcdoc);
    // Frames that run their code inside the iframe (Vue, and the React realm
    // path) keep the document they loaded until a replacement has rendered
    // behind them (see `useFrameSwap`). The legacy path loads new documents
    // in place.
    const inFrameRuntime = framework === 'vue' || useReactRealm;
    const [shown, setShown] = useState<ShownFrame>(() => ({ key: 0, srcdoc: guardedSrcdoc }));
    const activeSrcdoc = inFrameRuntime ? shown.srcdoc : guardedSrcdoc;
    const handle = useIframeContainer(iframeRef, activeSrcdoc, shown.key);

    // Security: if the banned-identifier walker flagged this state, render
    // a benign placeholder instead of handing the source to react-live or
    // the Vue runtime. Either evaluator would otherwise eval a policy-
    // violating reference into the editor realm where it can read
    // localStorage auth tokens. `useParseError` is debounced so transient
    // mid-typing bans don't flicker, matching what the editor banner shows.
    const parseError = useParseError(stateId);
    // Run the banned-identifier walker at the render boundary so the canvas is
    // self-protecting regardless of which surface authored the edit. This used
    // to be driven only by the in-iframe code editor's keystroke handler; with
    // the editor lifted out (issue #154), validating here covers code edits
    // from the floating Code window, Properties, agents, and the sync folder
    // alike. Writes `banned-identifier` to the canvas-side parseErrorStore,
    // which the `useParseError(stateId)` read above then swaps to a placeholder.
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
     * Stamp the source markers — `data-element-id`, `data-pid` and
     * `data-transition` — onto every DOM node in the rendered preview,
     * including nodes whose React component dropped them on the floor by not
     * spreading props onto its root element. Without this, engineer-authored
     * components (`function Card({ title, children }) { return <div>...</div>;
     * }`) couldn't be click-selected, commented on, or wired to a transition,
     * because the markers arrived as props and never reached the DOM.
     *
     * The MutationObserver covers re-renders, async updates, and lazy
     * mounts: any new DOM node gets stamped as soon as it's inserted.
     * Observers don't cross shadow boundaries, so the stamper hands back every
     * open shadow root it finds and we observe those too. Cheap idempotent path
     * for well-behaved components — they already carry the markers via prop
     * forwarding, so the stamper's `hasAttribute` guard short-circuits before
     * any fiber lookup.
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

        // Initial pass after the portal mounts. Subsequent renders ride
        // through the observers.
        observe(root);
        stamp();
        return () => observers.forEach((obs) => obs.disconnect());
    }, [handle]);

    // Mirror the current theme mode onto the iframe's root element as
    // `data-theme`, which is what the `[data-theme="dark"]` rules emitted by
    // `tokensCssFromYaml` (Phase B) key off. Runs whenever the handle or
    // mode changes — including the initial iframe load.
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

    /**
     * React realm path: drive the in-iframe runtime via createReactRuntimeHandle.
     * The iframe boots with `window.__sc.mount` published by its bootstrap
     * module (see buildReactFrameSrcdoc); this bridges parent-side code/theme
     * changes into that surface and forwards runtime errors. Skipped unless the
     * realm flag + reactIframeLoad opt us in, so the legacy createPortal path
     * stays the sole driver otherwise (no double-mount).
     *
     * Both diagnostic channels land in the shared `runtimeErrorStore`, which is
     * what the RuntimeErrorCard, the StatesPanel dot, `attachErrorBridge` →
     * `stateRenderStatus` → `_status.md` and `statecraft project errors` all
     * read. Until this was wired the realm path only ever wrote to the console,
     * so a state that threw at render was a silent blank frame while every
     * other surface reported it healthy.
     */
    const reactRuntimeRef = useRef<ReactRuntimeHandle | null>(null);
    useEffect(() => {
        if (!useReactRealm || !handle) return;
        const runtime = createReactRuntimeHandle(handle.iframeWindow);
        runtime.onError((message, severity) => {
            if (severity === 'warning') {
                console.warn('[React realm] ' + stateId + ':', message);
                return;
            }
            console.error('[React realm] ' + stateId + ':', message);
            setRuntimeError(stateId, message);
        });
        // The per-render verdict — authoritative, and the only thing that can
        // clear a previously-flagged state.
        runtime.onRenderStatus((error) => {
            if (error) {
                console.error('[React realm] ' + stateId + ':', error);
                setRuntimeError(stateId, error);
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

    /**
     * Forward keydown events that fire inside the iframe up to the host window,
     * so Canvas-level shortcuts (copy/paste, delete, arrow reorder, Escape, C/N
     * toggles) keep working when focus is inside a frame. We suppress forwarding
     * while the user is typing into an INPUT / TEXTAREA / contentEditable so
     * keystrokes don't double-fire as host shortcuts.
     */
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
            // Cancel WebKit's "Backspace navigates back" default (issue #221):
            // inside the desktop WKWebView a Backspace here pops the top-level
            // history, silently discarding editor state. No-op in browsers.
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
        iframeWindow.addEventListener('keydown', forward);
        return () => iframeWindow.removeEventListener('keydown', forward);
    }, [handle]);

    /**
     * Forward wheel events from inside the iframe up to the host so the
     * Canvas zoom/pan gesture handler receives them. Without this, a wheel
     * event inside a frame (e.g. while the user is inline-editing text) stays
     * trapped in the iframe's window and the browser applies its default
     * page-zoom behaviour, scaling the whole app instead of the canvas.
     * Coordinates are translated from iframe-viewport space into host-viewport
     * space via the iframe's bounding rect.
     */
    useEffect(() => {
        if (!handle) return;
        const { iframeWindow } = handle;
        const iframeEl = iframeRef.current;
        if (!iframeEl) return;
        const forwardWheel = (e: WheelEvent) => {
            if (e.ctrlKey || e.metaKey) e.preventDefault();
            // Scale-aware translation into host-viewport space: the frame iframe
            // sits inside the CSS-scale()d canvas transform layer, so its local
            // clientX/Y must be multiplied by the frame's rendered scale before
            // being added to its host rect. Omitting the scale made ctrl+wheel
            // zoom drift to the screen edges in Chrome/Firefox (no GestureEvents).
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

    /**
     * Vue path: drive the in-iframe runtime via createVueRuntimeHandle. The
     * iframe boots with `window.__sc.mount` published by its bootstrap
     * module; this effect bridges parent-side code/scope changes into that
     * surface and forwards runtime errors to the existing
     * `stateRenderStatus` channel via the same shape react-live errors use.
     *
     * Skipped entirely when framework === 'react' so the React render path
     * (LiveProvider + createPortal below) stays the sole driver and there's
     * zero risk of double-mount.
     */
    const vueRuntimeRef = useRef<VueRuntimeHandle | null>(null);

    useEffect(() => {
        if (framework !== 'vue') return;
        if (!handle) return;
        const runtime = createVueRuntimeHandle(handle.iframeWindow);
        runtime.onError((message) => {
            // Same channel the React realm uses: console for the developer,
            // runtimeErrorStore for every product surface (error card, states
            // dot, `_status.md`). The Vue runtime has no "this render was
            // clean" signal, so a successful re-mount is what clears it —
            // see the setSource effect below.
            console.error('[Vue] ' + stateId + ':', message);
            setRuntimeError(stateId, message);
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
        // `handle` is in deps so this re-fires AFTER the runtime-creating
        // effect above has run on the same commit (handle null → ready
        // transition). Without it, the runtime gets created but setSource
        // never gets called for the initial mount, leaving the iframe ready
        // but unrendered.
        if (!handle) return;
        const runtime = vueRuntimeRef.current;
        if (!runtime) return;
        // Optimistically clear before re-mounting: the Vue runtime reports
        // failures but never success, so without this a fixed template would
        // stay flagged until the frame was recreated.
        clearRuntimeError(stateId);
        runtime.setSource(safeCodeToRender, adapter.scope ?? EMPTY_SCOPE);
    }, [framework, handle, safeCodeToRender, adapter.scope, stateId]);

    // Selection / hover outline CSS for Vue. Mirrors the <style> block inside
    // the React `liveContent` tree below — but Vue early-returns the bare
    // <iframe>, so there is no parent React tree painting into the iframe doc.
    // Imperatively manage a single <style data-sc="vue-selection"> element in
    // the iframe head and rewrite its content as selection state changes.
    useEffect(() => {
        // Imperative selection/hover outline for the in-iframe runtimes (Vue
        // and the React realm path), which have no parent React tree painting
        // a <style> into the iframe doc. Legacy React injects it via the
        // LiveProvider tree below instead.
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
        // Key on adapter id so any pending→ready transition (or a DS swap)
        // remounts LiveProvider and clears any error cached in LiveContext
        // from the previous render.
        //
        // `<CanvasRouterIsolation>` mounts inert no-op providers for every
        // routing library the canvas knows about (react-router-dom,
        // wouter). Without it, a DS component doing `<Link to="/foo">`
        // crashes with `useContext(NavigationContext) is null` because
        // the canvas never mounts a real `<Router>`.
        <LiveProvider key={adapter.id} code={safeCodeToRender} scope={adapter.scope}>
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
        </LiveProvider>
    );

    // Wrap order, innermost out:
    //   LiveProvider (rendered JSX)
    //     FrameComponent (engineer's wrapper from kind: live — context mocks,
    //       per-frame query client, route stub) — closest to the JSX so it can
    //       read from any provider declared above it
    //       ThemeWrapper (YAML providers — design-system theme, locale, etc.)
    const inFrameComponent = FrameComponent ? (
        <FrameComponent>{liveContent}</FrameComponent>
    ) : liveContent;

    const themed = Wrapper ? (
        <Wrapper>{inFrameComponent}</Wrapper>
    ) : (
        <div style={{ width: '100%', height: '100%' }}>{inFrameComponent}</div>
    );

    const cached = themed;

    // In-iframe runtimes (Vue, and the React realm path) render only the
    // iframe; mounting happens via the in-iframe runtime driven by the effects
    // above. There is no parent-side React tree to portal in.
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

