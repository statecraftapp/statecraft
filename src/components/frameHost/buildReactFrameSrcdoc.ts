import { absoluteImportmapUrls, buildFrameImportmapEntries } from '../../adapters/hostPeers';
import { DesignSystemAdapter } from '../../types/designSystem';
import { buildFrameSrcdoc, type BuildFrameSrcdocOptions } from './buildFrameSrcdoc';

/**
 * Build the srcdoc for an isolated React state frame (mirroring
 * `buildVueFrameSrcdoc.ts`). Reuses `buildFrameSrcdoc` for the shared head
 * shell, then injects a per-frame importmap (own React + CSS-in-JS peers),
 * serialised `reactIframeLoad` config, and a bootstrap module publishing
 * `window.__sc.mount(code, { themeMode })` and reporting `sc:react-error` /
 * `sc:react-render` diagnostics.
 */

// Canvas serves its own `react-live` build (`vite.canvas-runtime.config.ts`)
// with `react` left bare so the frame's importmap selects either the design
// system's React or the host's copy under /vendor/.
const REACT_LIVE_PATH = '/canvas-runtime/react-live.mjs';

export interface FrameRouters {
    reactRouter: boolean;
    wouter: boolean;
}

/**
 * Returns which routers the frame should import for router isolation. Bundles
 * with `ownPeers` only load routers they declare; other bundles may import
 * host routers so both are loaded.
 */
export function frameRouters(ownPeers: Record<string, string>): FrameRouters {
    if (Object.keys(ownPeers).length === 0) return { reactRouter: true, wouter: true };
    return {
        reactRouter: 'react-router-dom' in ownPeers,
        wouter: 'wouter' in ownPeers && 'wouter/memory-location' in ownPeers,
    };
}

// `react-live` is an iframe-only peer passed as `alsoLocked` so a design system
// cannot repoint the frame's transpiler. Absolute URL because WebKit resolves
// srcdoc importmap entries against `about:srcdoc`.
function frameOnlyPins(origin: string): Record<string, string> {
    return { 'react-live': `${origin}${REACT_LIVE_PATH}` };
}

/** Make `/api/ds-assets/` URLs absolute on this origin (WebKit resolves relative srcdoc URLs against `about:srcdoc`). */
function sameOriginAssetUrl(url: string, origin: string): string {
    try {
        const parsed = new URL(url, origin);
        if (parsed.pathname.indexOf('/api/ds-assets/') === 0) {
            return origin + parsed.pathname + parsed.search;
        }
        return parsed.href;
    } catch {
        return url;
    }
}

function escapeAttr(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function escapeCDataClose(s: string): string {
    return s.replace(/<\/(script|style)/gi, '<\\/$1');
}

export function buildReactFrameSrcdoc(
    adapter: DesignSystemAdapter,
    options: BuildFrameSrcdocOptions = {},
): string {
    const base = buildFrameSrcdoc(adapter, options);

    // Inject host origin so the in-srcdoc runtime builds absolute same-origin
    // URLs for `/api/ds-assets` bundles: WebKit (Safari / WKWebView) resolves
    // origin-relative module specifiers against `about:srcdoc` and fails.
    const origin = window.location.origin;
    const ownPeers = Object.fromEntries(
        Object.entries(adapter.reactIframeLoad?.ownPeers ?? {}).map(([spec, url]) => [
            spec,
            sameOriginAssetUrl(url, origin),
        ]),
    );
    const config = {
        ...(adapter.reactIframeLoad ?? { scopeNames: [] }),
        hostOrigin: origin,
        routers: frameRouters(ownPeers),
    };
    const configScript = `<script type="application/json" data-sc-bundle="config">${escapeCDataClose(
        JSON.stringify(config),
    )}</script>`;

    // Host baseline + frame pins, with DS `peers:` overriding non-locked host pins.
    const imports = absoluteImportmapUrls(
        buildFrameImportmapEntries('react', adapter.reactIframeLoad?.peers, frameOnlyPins(origin), ownPeers),
        origin,
    );
    const importmapJson = JSON.stringify({ imports }, null, 2);
    const importmapScript = `<script type="importmap">\n${escapeCDataClose(
        importmapJson,
    )}\n        </script>`;

    const bootstrapScript = `<script type="module">\n${REACT_BOOTSTRAP_MODULE}\n        </script>`;

    // Dev-server frames run Vite's client and React Fast Refresh setup before
    // other module scripts.
    const preambleScripts = (adapter.reactIframeLoad?.preambles ?? [])
        .map((src) => `<script type="module" src="${escapeAttr(src)}"></script>`)
        .join('\n        ');
    const injected = `        ${importmapScript}\n        ${preambleScripts}\n        ${configScript}\n        ${bootstrapScript}\n    </body>`;
    return base.replace('    </body>', injected);
}

// Bootstrap module run once on iframe load. Imports React, react-dom/client,
// and react-live from the iframe importmap, loads the DS bundle, builds scope
// and providers, and exposes `window.__sc.mount(code, { themeMode })`.
//
// Kept as a raw string so Vite does not transpile it. Do not use backticks
// anywhere inside this template literal (including comments).
const REACT_BOOTSTRAP_MODULE = `
let React, createRoot, LiveProvider, LivePreview, LiveContext;
try {
    React = (await import('react')).default;
    createRoot = (await import('react-dom/client')).createRoot;
    const RL = await import('react-live');
    LiveProvider = RL.LiveProvider;
    LivePreview = RL.LivePreview;
    LiveContext = RL.LiveContext;
} catch (importErr) {
    const message = 'React runtime import failed: ' + (importErr && importErr.message || importErr);
    const stack = importErr && typeof importErr.stack === 'string' ? importErr.stack : undefined;
    try { window.parent.postMessage({ type: 'sc:react-error', message, stack }, '*'); } catch (e) {}
    throw importErr;
}

// Fatal boot-time error (e.g. bundle failed to load), included in every render report.
let bootError = null;
let bootStack = null;
// Browser error message when bundle import fails; shown instead of missing-scope errors.
let bundleLoadError = null;

// severity: 'error' flags the state in the parent; 'warning' logs without blocking.
function report(message, severity, stack, componentStack) {
    const level = severity || 'error';
    try {
        window.parent.postMessage({
            type: 'sc:react-error',
            message: String(message),
            severity: level,
            stack: typeof stack === 'string' ? stack : undefined,
            componentStack: typeof componentStack === 'string' ? componentStack : undefined,
        }, '*');
    } catch (e) {}
}

function warn(message) { report(message, 'warning'); }

let cfg = { scopeNames: [] };
const cfgEl = document.querySelector('script[data-sc-bundle="config"]');
if (cfgEl) {
    try { cfg = JSON.parse(cfgEl.textContent || '{}'); }
    catch (parseErr) { warn('Bundle config parse failed: ' + (parseErr && parseErr.message || parseErr)); }
}

// Best-effort load of shared runtime error hints + stack sanitization helpers
// from the canvas origin so in-iframe frames match host-rendered cards.
let hintsMod = null;
if (cfg.hostOrigin) {
    try {
        hintsMod = await import(cfg.hostOrigin + '/canvas-runtime/runtime-error-hints.mjs');
    } catch (hintsErr) {}
}

const ALIAS_RE = /^([\\w$]+)\\s+as\\s+([A-Za-z_$][\\w$]*)$/;

function resolveModulePath(mod, path) {
    const parts = path.split('.');
    let cur = mod;
    for (const p of parts) { if (cur == null) return undefined; cur = cur[p]; }
    return cur;
}

function resolveByNames(mod, names, namespace, target) {
    const missing = [];
    for (const name of (names || [])) {
        const m = ALIAS_RE.exec(name);
        if (m) {
            const src = m[1], alias = m[2];
            if (src in mod) target[alias] = mod[src]; else missing.push(name);
        } else if (name in mod) {
            target[name] = mod[name];
        } else {
            missing.push(name);
        }
    }
    if (namespace) target[namespace] = mod;
    return missing;
}

function makeCssComponent(spec) {
    const tag = spec.tag;
    const defaultClass = spec.defaultClass;
    const variants = spec.variants || {};
    const slots = spec.slots || [];
    function Component(props) {
        const userClassName = props.className;
        const children = props.children;
        const classParts = [];
        if (defaultClass) classParts.push(defaultClass);
        const attrs = {};
        for (const k in props) {
            if (k === 'className' || k === 'children') continue;
            const v = props[k];
            const vd = variants[k];
            if (vd === undefined) { attrs[k] = v; continue; }
            if (typeof vd === 'string') { if (v) classParts.push(vd); }
            else if (vd && typeof vd === 'object') { const c = vd[String(v)]; if (c) classParts.push(c); }
        }
        if (userClassName) classParts.push(String(userClassName));
        const className = classParts.join(' ');
        return React.createElement(tag, Object.assign({}, attrs, { className: className || undefined }), children);
    }
    Component.displayName = spec.tagName;
    for (const slot of slots) {
        const slotTag = slot.tag, slotClass = slot.className, slotName = slot.name;
        function Slot(props) {
            const userClassName = props.className;
            const children = props.children;
            const cp = [];
            if (slotClass) cp.push(slotClass);
            const rest = {};
            for (const k in props) { if (k !== 'className' && k !== 'children') rest[k] = props[k]; }
            if (userClassName) cp.push(String(userClassName));
            const cn = cp.join(' ');
            return React.createElement(slotTag, Object.assign({}, rest, { className: cn || undefined }), children);
        }
        Slot.displayName = spec.tagName + '.' + slotName;
        Component[slotName] = Slot;
    }
    return Component;
}

function resolveDynamicValue(value, mod, mode) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(function (v) { return resolveDynamicValue(v, mod, mode); });
    const obj = value;
    if (typeof obj.$ref === 'string') {
        const r = resolveModulePath(mod, obj.$ref);
        if (r === undefined) throw new Error('$ref ' + obj.$ref + ' not found in bundle');
        return r;
    }
    if (typeof obj.$factory === 'string') {
        const f = resolveModulePath(mod, obj.$factory);
        if (typeof f !== 'function') throw new Error('$factory ' + obj.$factory + ' is not a function export');
        const rawArgs = Array.isArray(obj.$args) ? obj.$args : [];
        const args = rawArgs.map(function (a) { return resolveDynamicValue(a, mod, mode); });
        return f.apply(null, args);
    }
    if (obj.$mode && typeof obj.$mode === 'object') {
        const modes = obj.$mode;
        const picked = (mode && mode in modes) ? modes[mode] : Object.values(modes)[0];
        return resolveDynamicValue(picked, mod, mode);
    }
    const out = {};
    for (const k in obj) out[k] = resolveDynamicValue(obj[k], mod, mode);
    return out;
}

function resolveProviders(mod, providers, mode) {
    return (providers || []).map(function (p) {
        const P = mod[p.import];
        if (!P) throw new Error('providers[].import ' + p.import + ' not found in bundle');
        const props = resolveDynamicValue(p.props || {}, mod, mode);
        const siblings = (p.siblings || []).map(function (s) {
            const S = mod[s.import];
            if (!S) throw new Error('providers[].siblings[].import ' + s.import + ' not found in bundle');
            return { Component: S, props: resolveDynamicValue(s.props || {}, mod, mode) };
        });
        return { Component: P, props: props, siblings: siblings };
    });
}

function buildProvidersTree(resolved, children) {
    let node = children;
    for (let i = resolved.length - 1; i >= 0; i--) {
        const entry = resolved[i];
        const sib = entry.siblings.map(function (s, idx) {
            return React.createElement(s.Component, Object.assign({ key: '__sib_' + i + '_' + idx }, s.props));
        });
        node = React.createElement.apply(React, [entry.Component, entry.props].concat(sib, [node]));
    }
    return node;
}

// Plain Levenshtein fallback when runtime-error-hints.mjs is unavailable.
function editDistance(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = new Array(n + 1), curr = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
        curr[0] = i;
        for (let j = 1; j <= n; j++) {
            const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
            curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        for (let j = 0; j <= n; j++) prev[j] = curr[j];
    }
    return prev[n];
}

// Diagnose runtime errors using shared runtime-error-hints.mjs when available,
// with an inline fallback for minimal/offline environments.
function diagnose(message, componentStack) {
    if (bundleLoadError) {
        return {
            name: null,
            title: 'The design system\\u2019s bundle did not load.',
            suggestion: 'The browser said: ' + bundleLoadError + ' '
                + 'No component from the bundle can render until the bundle loads.',
        };
    }
    if (hintsMod && typeof hintsMod.formatRuntimeErrorHint === 'function') {
        const hint = hintsMod.formatRuntimeErrorHint(String(message), scope, componentStack);
        const name = typeof hintsMod.extractOffendingComponent === 'function'
            ? hintsMod.extractOffendingComponent(String(message), componentStack)
            : null;
        if (hint || name) {
            return {
                name: name,
                title: hint ? hint.title : null,
                suggestion: hint ? hint.suggestion : null,
            };
        }
        return null;
    }
    if (/Invalid base URL/i.test(String(message))) {
        return {
            name: null,
            title: 'A URL was built against the frame\\u2019s origin, which does not exist.',
            suggestion: 'A state frame is an about:srcdoc document, so window.location.origin is '
                + 'the string "null" and cannot be a base URL. Statecraft repairs '
                + 'new URL(href, location.origin) automatically, so this was assembled another '
                + 'way \\u2014 usually location.origin + path. Use a relative href, or '
                + 'document.baseURI as the base.',
        };
    }
    const undef = /^\\s*(?:[A-Za-z]*Error:\\s*)?([\\w$]+) is not defined\\s*$/.exec(String(message));
    if (!undef || !/^[A-Z]/.test(undef[1])) return null;
    const name = undef[1];
    const keys = Object.keys(scope).filter(function (k) { return /^[A-Z]/.test(k); });
    const near = keys
        .map(function (k) { return { k: k, d: editDistance(name.toLowerCase(), k.toLowerCase()) }; })
        .filter(function (s) { return s.d > 0 && s.d <= Math.max(2, Math.floor(s.k.length / 3)); })
        .sort(function (a, b) { return a.d - b.d; })
        .slice(0, 3)
        .map(function (s) { return s.k; });
    const sample = keys.slice(0, 6);
    return {
        name: name,
        title: name + ' isn\\u2019t in this design system\\u2019s scope.',
        suggestion: (near.length ? 'Did you mean ' + near.join(', ') + '? ' : '')
            + (sample.length ? 'Available: ' + sample.join(', ') + (keys.length > 6 ? ', \\u2026' : '') + '. ' : '')
            + 'If it should be available, add it to the design system YAML scope: list.',
    };
}

// In-iframe error card. Uses hardcoded colors because the host index.css is not loaded in srcdoc.
function ErrorCard(props) {
    const hasState = typeof React.useState === 'function';
    const fullState = hasState ? React.useState(false) : [false, function () {}];
    const showFull = fullState[0], setShowFull = fullState[1];
    const copyState = hasState ? React.useState(false) : [false, function () {}];
    const copied = copyState[0], setCopied = copyState[1];

    const d = diagnose(props.message, props.componentStack);
    const cleanStack = props.stack && hintsMod && hintsMod.sanitizeStack
        ? hintsMod.sanitizeStack(props.stack)
        : props.stack;
    const cleanComponentStack = props.componentStack && hintsMod && hintsMod.sanitizeComponentStack
        ? hintsMod.sanitizeComponentStack(props.componentStack)
        : props.componentStack;
    const filtered = cleanStack && hintsMod && hintsMod.filterStackFrames
        ? hintsMod.filterStackFrames(cleanStack, 8)
        : null;
    const displayedStack = filtered && filtered.all.length
        ? (showFull ? filtered.all : filtered.visible).map(function (f) { return f.display; }).join('\\n')
        : cleanStack;

    const preStyle = {
        margin: '4px 0 0', padding: 8, borderRadius: 6, fontSize: 12,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        background: 'rgba(0, 0, 0, 0.05)', color: '#b42318',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    };
    const btnStyle = {
        background: 'transparent', border: '1px solid rgba(180, 35, 24, 0.35)',
        borderRadius: 4, color: '#b42318', cursor: 'pointer', fontSize: 11, padding: '2px 8px',
    };

    function handleCopy() {
        const text = hintsMod && hintsMod.formatErrorForCopy
            ? hintsMod.formatErrorForCopy({
                message: String(props.message),
                hintTitle: d && d.title || undefined,
                hintSuggestion: d && d.suggestion || undefined,
                componentStack: cleanComponentStack,
                stack: cleanStack,
            })
            : String(props.message);
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(function () {
                setCopied(true);
                setTimeout(function () { setCopied(false); }, 1800);
            }).catch(function () {});
        }
    }

    return React.createElement(
        'div',
        {
            'data-sc-runtime-error': 'true',
            style: {
                padding: 16, boxSizing: 'border-box', minHeight: '100%',
                display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 8,
                fontFamily: 'ui-sans-serif, system-ui, sans-serif', fontSize: 13, lineHeight: 1.45,
                color: '#b42318', background: 'rgba(180, 35, 24, 0.06)',
                border: '1px solid rgba(180, 35, 24, 0.35)', borderRadius: 6,
            },
        },
        React.createElement('div', { style: { fontWeight: 600 } },
            d && d.name ? '<' + d.name + '> cannot render' : 'This state cannot render'),
        d && (d.title || d.suggestion) ? React.createElement('div', { style: { opacity: 0.92 } },
            d.title ? React.createElement('div', { style: { fontWeight: 500, marginBottom: 4 } }, d.title) : null,
            d.suggestion ? React.createElement('div', { style: { opacity: 0.85 } }, d.suggestion) : null,
        ) : null,
        React.createElement('details', null,
            React.createElement('summary', { style: { cursor: 'pointer', opacity: 0.8, fontSize: 12 } }, 'Technical details'),
            React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
                React.createElement('pre', { style: preStyle }, String(props.message)),
                cleanComponentStack ? React.createElement('div', null,
                    React.createElement('div', { style: { fontSize: 11, fontWeight: 600, opacity: 0.8 } }, 'Component tree'),
                    React.createElement('pre', { style: preStyle }, cleanComponentStack),
                ) : null,
                displayedStack ? React.createElement('div', null,
                    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
                        React.createElement('span', { style: { fontSize: 11, fontWeight: 600, opacity: 0.8 } }, 'Call stack'),
                        filtered && filtered.hiddenCount > 0 ? React.createElement('button', {
                            type: 'button',
                            style: btnStyle,
                            onClick: function () { setShowFull(!showFull); },
                        }, showFull ? 'Show fewer frames' : 'Show full stack (' + filtered.all.length + ' frames)') : null,
                    ),
                    React.createElement('pre', { style: preStyle }, displayedStack),
                ) : null,
                React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
                    React.createElement('button', { type: 'button', style: btnStyle, onClick: handleCopy }, copied ? 'Copied' : 'Copy details'),
                ),
            ),
        ),
    );
}

// Renders either LivePreview or ErrorCard and posts sc:react-render status.
// No debounce is needed because the bundle is loaded before window.__sc is exposed.
let lastRenderStatus = { error: null, stack: undefined, componentStack: undefined };
function PreviewOrError() {
    const ctx = React.useContext(LiveContext);
    const err = (ctx && ctx.error) || null;
    const rawStack = (ctx && ctx.errorStack) || (bootError ? bootStack : null);
    const rawComponentStack = (ctx && ctx.componentStack) || null;
    // Prioritize bundle boot errors over downstream missing-identifier render errors.
    const reported = bootError ? (err ? bootError + '\\n\\n' + err : bootError) : (err || null);
    const stack = reported && rawStack
        ? (hintsMod && hintsMod.sanitizeStack ? hintsMod.sanitizeStack(rawStack) : rawStack)
        : undefined;
    const componentStack = reported && rawComponentStack
        ? (hintsMod && hintsMod.sanitizeComponentStack ? hintsMod.sanitizeComponentStack(rawComponentStack) : rawComponentStack)
        : undefined;
    React.useEffect(function () {
        lastRenderStatus = { error: reported, stack: stack, componentStack: componentStack };
        try {
            window.parent.postMessage({
                type: 'sc:react-render',
                error: reported,
                stack: stack,
                componentStack: componentStack,
            }, '*');
        } catch (e) {}
    }, [reported, stack, componentStack]);
    if (reported) {
        return React.createElement(ErrorCard, {
            message: reported,
            stack: stack,
            componentStack: componentStack,
        });
    }
    return React.createElement(LivePreview, { style: { width: '100%', height: '100%' } });
}

// Reconstruct scope once on boot (bundle and config are fixed for the frame's lifetime).
const scope = {};
let bundleMod = null;
if (cfg.bundleJsUrl) {
    try {
        // Rewrite /api/ds-assets/ URLs to this origin so code-split chunks and
        // Web Workers stay same-origin (proxied to Backend).
        let bundleUrl = cfg.bundleJsUrl;
        try {
            const parsed = new URL(cfg.bundleJsUrl, location.href);
            if (parsed.pathname.indexOf('/api/ds-assets/') === 0) {
                // Absolute same-origin URL so WebKit srcdoc frames resolve it instead of failing against about:srcdoc.
                bundleUrl = (cfg.hostOrigin || parsed.origin) + parsed.pathname + parsed.search;
            }
        } catch (rewriteErr) {}
        bundleMod = await import(bundleUrl);
        const missing = resolveByNames(bundleMod, cfg.scopeNames, cfg.scopeNamespace, scope);
        if (missing.length > 0) {
            // Warn on declared exports missing from the bundle (only fatal if referenced by JSX).
            warn('Named export' + (missing.length === 1 ? '' : 's') + ' declared in YAML scope but not found in bundle: ' + missing.join(', '));
        }
        if (bundleMod.frameComponent) scope.frameComponent = bundleMod.frameComponent;
    } catch (bundleErr) {
        bundleLoadError = String(bundleErr && bundleErr.message || bundleErr);
        bootError = 'Failed to load design-system bundle: ' + bundleLoadError;
        bootStack = bundleErr && typeof bundleErr.stack === 'string' ? bundleErr.stack : null;
        report(bootError, 'error', bootStack);
    }
}
for (const am of (cfg.additionalModules || [])) {
    try {
        const m = await import(am.url);
        resolveByNames(m, am.scopeNames, am.scopeNamespace, scope);
    } catch (amErr) {
        warn('Failed to load additional module ' + am.url + ': ' + (amErr && amErr.message || amErr));
    }
}
for (const w of (cfg.cssWrappers || [])) {
    scope[w.tagName] = makeCssComponent(w);
}
if (cfg.assets) scope.assets = cfg.assets;

// Mount inert in-memory router providers so components calling react-router
// or wouter hooks do not crash. Best-effort; only routers listed in cfg.routers
// are imported.
const routers = cfg.routers || { reactRouter: true, wouter: true };
let MemoryRouter = null, WouterRouter = null, wouterHook = null;
if (routers.reactRouter) {
    try {
        MemoryRouter = (await import('react-router-dom')).MemoryRouter || null;
    } catch (routerErr) {
        warn('react-router isolation unavailable (continuing): ' + (routerErr && routerErr.message || routerErr));
    }
}
if (routers.wouter) {
    try {
        WouterRouter = (await import('wouter')).Router || null;
        wouterHook = (await import('wouter/memory-location')).memoryLocation({ path: '/' }).hook;
    } catch (routerErr) {
        WouterRouter = null;
        warn('wouter isolation unavailable (continuing): ' + (routerErr && routerErr.message || routerErr));
    }
}
function wrapRouterIsolation(node) {
    let out = node;
    if (WouterRouter && wouterHook) out = React.createElement(WouterRouter, { hook: wouterHook }, out);
    if (MemoryRouter) out = React.createElement(MemoryRouter, null, out);
    return out;
}

let root = null;

// On a dev server, send each new version of the code to the server so CSS
// tools that scan files see its classes without waiting for sync. Posts are
// sent one at a time, and only the newest waiting code is sent next.
const frameId = 'f' + Math.random().toString(36).slice(2, 12);
let postedCode = null;
let waitingCode = null;
let posting = false;
let latestCode = null;
// Set when the server must rebuild the stylesheet even for code it has.
let forceNext = false;
function postToDevServer(code) {
    if (!cfg.devServerOrigin) return;
    latestCode = code;
    if (code === postedCode && !forceNext) return;
    waitingCode = code;
    if (posting) return;
    posting = true;
    const next = waitingCode;
    const force = forceNext;
    waitingCode = null;
    forceNext = false;
    const url = cfg.devServerOrigin + '/__statecraft/frame?id=' + frameId + (force ? '&force=1' : '');
    fetch(url, { method: 'POST', body: next })
        .catch(function () {})
        .then(function () {
            postedCode = next;
            posting = false;
            if (waitingCode !== null) postToDevServer(waitingCode);
        });
}

// A stylesheet update sent before Vite's websocket connects is lost. When it
// connects, ask the server to rebuild the stylesheet for the latest code.
const viteClient = (cfg.preambles || []).find(function (src) { return src.endsWith('@vite/client'); });
if (cfg.devServerOrigin && viteClient) {
    import(viteClient).then(function (client) {
        client.createHotContext('/@statecraft/frame').on('vite:ws:connect', function () {
            if (latestCode === null) return;
            forceNext = true;
            postToDevServer(latestCode);
        });
    }).catch(function () {});
}

// The scope object react-live compiles against. A new object makes react-live
// compile the code again, so it is replaced only when the bundle's exports
// change.
let liveScope = scope;
let lastMount = null;

// On a Vite dev server, an edit that no component module accepts, such as a
// file that also exports a constant, reaches the generated entry. The entry
// passes its new exports here. Mount the current code again with them, in
// place of a full reload of the frame.
window.addEventListener('statecraft:entry-update', function (event) {
    const next = event.detail;
    if (!next) return;
    bundleMod = next;
    resolveByNames(next, cfg.scopeNames, cfg.scopeNamespace, scope);
    if (next.frameComponent) scope.frameComponent = next.frameComponent;
    liveScope = Object.assign({}, scope);
    if (lastMount) window.__sc.mount(lastMount.code, lastMount.opts);
});

window.__sc = {
    ready: true,
    mount(code, opts) {
        const mode = (opts && opts.themeMode) || 'light';
        // Skip re-rendering if code, theme, and scope are unchanged to avoid a blank flash.
        if (root && lastMount && lastMount.code === code && lastMount.mode === mode && lastMount.scope === liveScope) {
            window.parent.postMessage({ type: 'sc:react-mounted' }, '*');
            try {
                window.parent.postMessage({
                    type: 'sc:react-render',
                    error: lastRenderStatus.error,
                    stack: lastRenderStatus.stack,
                    componentStack: lastRenderStatus.componentStack,
                }, '*');
            } catch (e) {}
            return;
        }
        lastMount = { code: code, opts: opts, mode: mode, scope: liveScope };
        postToDevServer(code);
        try {
            let providersTree = null;
            if (cfg.providers && cfg.providers.length) {
                const providerSource = bundleMod ? Object.assign({}, scope, bundleMod) : scope;
                try { providersTree = resolveProviders(providerSource, cfg.providers, mode); }
                catch (provErr) {
                    report(
                        'Provider resolution failed: ' + (provErr && provErr.message || provErr),
                        'error',
                        provErr && typeof provErr.stack === 'string' ? provErr.stack : undefined,
                    );
                }
            }
            const live = React.createElement(
                LiveProvider,
                { code: code, scope: liveScope },
                wrapRouterIsolation(React.createElement(PreviewOrError, null)),
            );
            let tree = live;
            if (scope.frameComponent) tree = React.createElement(scope.frameComponent, null, tree);
            if (providersTree) tree = buildProvidersTree(providersTree, tree);
            if (!root) root = createRoot(document.getElementById('frame-root'));
            root.render(tree);
            window.parent.postMessage({ type: 'sc:react-mounted' }, '*');
        } catch (mountErr) {
            report(
                mountErr && mountErr.message || mountErr,
                'error',
                mountErr && typeof mountErr.stack === 'string' ? mountErr.stack : undefined,
            );
        }
    },
    unmount() {
        if (root) { try { root.unmount(); } catch (e) {} root = null; }
    },
};

window.parent.postMessage({ type: 'sc:react-ready' }, '*');
`.trim();
