import { absoluteImportmapUrls, buildFrameImportmapEntries } from '../../adapters/hostPeers';
import { DesignSystemAdapter } from '../../types/designSystem';
import { buildFrameSrcdoc, type BuildFrameSrcdocOptions } from './buildFrameSrcdoc';

/**
 * Build the srcdoc for a React state frame under Proposal A (per-state realm
 * isolation). Reuses `buildFrameSrcdoc` for the shared head shell (fonts,
 * base reset, design-system stylesheets, tokens, global CSS, Tailwind), then
 * injects:
 *   1. an importmap mirroring `index.html` so the iframe loads its OWN React +
 *      CSS-in-JS peers (separate realm; bytes HTTP-cached across frames),
 *   2. a JSON config block carrying the serialisable `reactIframeLoad` data,
 *   3. a bootstrap module that loads the DS bundle, reconstructs scope +
 *      providers locally, and publishes `window.__sc.mount(code, { themeMode })`.
 *
 * Unlike the legacy path, where parent React reaches in via `createPortal`, the
 * user's JS — react-live's transpile and eval, plus the DS bundle's module code —
 * runs inside the iframe realm. `document` and `window` access (modal portals,
 * global CSS injection, scroll-locks) therefore targets the iframe, which is why
 * the styleCache, containment and style-mirror workarounds are gone.
 *
 * Mirrors `buildVueFrameSrcdoc.ts`. Two outward diagnostic channels feed the
 * `_status.md` Layer 2 stream (see `reactLiveRuntime.ts`):
 *   - `{ type: 'sc:react-error', message, severity }`: one-shot boot or mount
 *     failures. `severity: 'warning'` means the frame may still render fine.
 *   - `{ type: 'sc:react-render', error }`: the authoritative per-render status
 *     from inside `LiveProvider`. `error: null` means this render is clean,
 *     which clears a previously-flagged state.
 */

// react-live ships sucrase; loading it in-iframe preserves the exact
// transpile/eval semantics of the legacy LiveProvider path rather than
// reimplementing them.
//
// The canvas serves its own build of react-live (`vite.canvas-runtime.config.ts`)
// with `react` left as a bare import. The frame's importmap then decides which
// React it runs on: the design system's own, when the bundle provides one, or
// the host's copy under /vendor/.
const REACT_LIVE_PATH = '/canvas-runtime/react-live.mjs';

/** Which routers the frame wraps each state in. See `frameRouters`. */
export interface FrameRouters {
    reactRouter: boolean;
    wouter: boolean;
}

/**
 * The routers a frame imports for router isolation: only those the bundle can
 * use. A bundle built with the repo's own bundler lists the packages it
 * provides (`ownPeers`), so a router missing from that list is one the
 * components cannot import, and the frame skips it. Any other bundle leaves
 * the routers external, so it may import the host's copies, and the frame
 * imports both.
 */
export function frameRouters(ownPeers: Record<string, string>): FrameRouters {
    if (Object.keys(ownPeers).length === 0) return { reactRouter: true, wouter: true };
    return {
        reactRouter: 'react-router-dom' in ownPeers,
        wouter: 'wouter' in ownPeers && 'wouter/memory-location' in ownPeers,
    };
}

// `react-live` is an iframe-only runtime peer the host page doesn't ship. It
// runs sucrase in-iframe; keeping it loaded the same way preserves the legacy
// `<LiveProvider>` transpile/eval semantics that react-live's parent-realm
// version had. It is passed as `alsoLocked` because it is this frame's own
// transpiler: a design system must not repoint it.
//
// Absolute rather than origin-relative: a srcdoc frame resolves importmap URLs
// against `about:srcdoc` in WebKit (issue #221).
function frameOnlyPins(origin: string): Record<string, string> {
    return { 'react-live': `${origin}${REACT_LIVE_PATH}` };
}

/**
 * Make a bundle-served URL absolute on this origin, for the same WebKit reason.
 * `/api/ds-assets/` is proxied by this origin; see the bundle import below.
 */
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
    // Reuse the shared head shell + empty #frame-root body.
    const base = buildFrameSrcdoc(adapter, options);

    // Inject the host origin so the in-srcdoc runtime can build a
    // fully-qualified same-origin URL for the /api/ds-assets bundle. A srcdoc
    // iframe's module-import base is `about:srcdoc` in WebKit (Safari /
    // WKWebView — the desktop shell, issue #221), so an origin-relative
    // "/api/..." import specifier fails with "does not resolve to a valid
    // URL". An absolute same-origin URL resolves in every engine and still
    // loads the bundle (+ its worker + chunks) through this origin's proxy.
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

    // Host baseline + this frame's own pins, with the design system's declared
    // `peers:` applied over any host pin that is not locked. See
    // `buildFrameImportmapEntries` for the rule; `buildVueFrameSrcdoc` shares it.
    const imports = absoluteImportmapUrls(
        buildFrameImportmapEntries('react', adapter.reactIframeLoad?.peers, frameOnlyPins(origin), ownPeers),
        origin,
    );
    const importmapJson = JSON.stringify({ imports }, null, 2);
    const importmapScript = `<script type="importmap">\n${escapeCDataClose(
        importmapJson,
    )}\n        </script>`;

    const bootstrapScript = `<script type="module">\n${REACT_BOOTSTRAP_MODULE}\n        </script>`;

    // Dev-server frames run Vite's client and React Fast Refresh's setup
    // before anything else. Module scripts run in document order.
    const preambleScripts = (adapter.reactIframeLoad?.preambles ?? [])
        .map((src) => `<script type="module" src="${escapeAttr(src)}"></script>`)
        .join('\n        ');
    const injected = `        ${importmapScript}\n        ${preambleScripts}\n        ${configScript}\n        ${bootstrapScript}\n    </body>`;
    return base.replace('    </body>', injected);
}

// Bootstrap module. Runs once on iframe load. Imports React + react-dom/client
// + react-live from the iframe's own importmap, loads the DS bundle, rebuilds
// scope + providers, and publishes `window.__sc.mount(code, { themeMode })`.
//
// Kept as a string (not transpiled by Vite) so the shipped runtime is exactly
// what executes inside the iframe. NOTE: this whole module lives inside a
// backtick template literal — no backticks anywhere below (including comments),
// or esbuild closes the literal early.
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
    try { window.parent.postMessage({ type: 'sc:react-error', message }, '*'); } catch (e) {}
    throw importErr;
}

// Boot-time diagnostics that are FATAL to rendering (the bundle didn't load at
// all) are held here and folded into every render report, so a frame whose DS
// never arrived stays flagged even if the JSX itself happens to transpile.
let bootError = null;
// The browser's own message when the bundle failed to load, such as a refused
// import of a Node built-in. While it is set, every name the bundle exports is
// missing, so the frame shows this rather than blaming the design system's
// scope.
let bundleLoadError = null;

// severity 'error'  -> the frame can't render; the parent flags the state.
// severity 'warning' -> worth a console line, but the frame may still be fine
//                       (a stray unresolved scope name, no router package, …).
// Defaulting to 'error' keeps every existing call site's meaning intact.
function report(message, severity) {
    const level = severity || 'error';
    try {
        window.parent.postMessage({ type: 'sc:react-error', message: String(message), severity: level }, '*');
    } catch (e) {}
}

function warn(message) { report(message, 'warning'); }

let cfg = { scopeNames: [] };
const cfgEl = document.querySelector('script[data-sc-bundle="config"]');
if (cfgEl) {
    try { cfg = JSON.parse(cfgEl.textContent || '{}'); }
    catch (parseErr) { warn('Bundle config parse failed: ' + (parseErr && parseErr.message || parseErr)); }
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

// Plain Levenshtein, mirroring src/adapters/runtimeErrorHints.ts. Small scopes
// (a few hundred keys) so no need for an optimized variant.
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

// "Foo is not defined" is the dominant realm failure — an identifier the JSX
// uses that the YAML scope never declared. We have the REAL scope object right
// here, so the near-match and the sample are exact rather than guessed.
function diagnose(message) {
    if (bundleLoadError) {
        return {
            name: null,
            title: 'The design system\u2019s bundle did not load.',
            suggestion: 'The browser said: ' + bundleLoadError + ' '
                + 'No component from the bundle can render until the bundle loads.',
        };
    }
    // A frame is about:srcdoc, whose origin is the STRING "null", so a URL
    // built against it throws (issue #299). opaqueOriginGuard repairs the two
    // bases we own; a base assembled by string concatenation cannot be
    // repaired, because location.origin is unforgeable. Mirrors the entry in
    // adapters/runtimeErrorHints.ts — that one reaches the editor card and
    // _status.md, this one is what a reader sees inside the frame. No
    // backticks anywhere in here: this whole module is a template literal.
    //
    // Match the base-URL message only. Chromium's "Failed to construct 'URL'"
    // prefixes every URL failure, so matching it blames the frame's origin for
    // an ordinary bad string.
    if (/Invalid base URL/i.test(String(message))) {
        return {
            name: null,
            title: 'A URL was built against the frame\u2019s origin, which does not exist.',
            suggestion: 'A state frame is an about:srcdoc document, so window.location.origin is '
                + 'the string "null" and cannot be a base URL. Statecraft repairs '
                + 'new URL(href, location.origin) automatically, so this was assembled another '
                + 'way \u2014 usually location.origin + path. Use a relative href, or '
                + 'document.baseURI as the base.',
        };
    }
    // react-live stores error.toString(), so the message arrives prefixed:
    // "ReferenceError: IconFoo is not defined". Tolerate the prefix.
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

// In-iframe stand-in for RuntimeErrorCard. Colours are hardcoded rather than
// var(--error) because this srcdoc ships the base reset only, never the host's
// index.css, so design tokens would resolve to nothing here.
function ErrorCard(props) {
    const d = diagnose(props.message);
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
            d && d.name ? '<' + d.name + '> can\\u2019t render' : 'This state can\\u2019t render'),
        d ? React.createElement('div', { style: { opacity: 0.92 } },
            React.createElement('div', { style: { fontWeight: 500, marginBottom: 4 } }, d.title),
            React.createElement('div', { style: { opacity: 0.85 } }, d.suggestion),
        ) : null,
        React.createElement('details', null,
            React.createElement('summary', { style: { cursor: 'pointer', opacity: 0.8, fontSize: 12 } }, 'Technical details'),
            React.createElement('pre', {
                style: {
                    marginTop: 8, padding: 8, borderRadius: 6, fontSize: 12,
                    whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                    background: 'rgba(0, 0, 0, 0.05)', color: '#b42318',
                },
            }, String(props.message)),
        ),
    );
}

// Renders EITHER the preview OR the error card, never both, and reports the
// current render status outward on every change. react-live's own LivePreview
// renders null when LiveProvider holds an error — that null over a white
// artboard is exactly the silent blank frame this replaces.
//
// No debounce (unlike the legacy path's PreviewOrError): the bundle is fully
// loaded before window.__sc is published, so scope is complete at first mount
// and there is no resolving window for an error to flash through.
let lastRenderError = null;
function PreviewOrError() {
    const ctx = React.useContext(LiveContext);
    const err = (ctx && ctx.error) || null;
    // A failed bundle comes first. The render error that follows it, such as
    // "Label is not defined", is only a result of the bundle being missing.
    const reported = bootError ? (err ? bootError + '\\n\\n' + err : bootError) : (err || null);
    React.useEffect(function () {
        lastRenderError = reported;
        try { window.parent.postMessage({ type: 'sc:react-render', error: reported }, '*'); } catch (e) {}
    }, [reported]);
    if (reported) return React.createElement(ErrorCard, { message: reported });
    return React.createElement(LivePreview, { style: { width: '100%', height: '100%' } });
}

// Reconstruct scope once on boot (the bundle + config are fixed for the life
// of the frame; only code + theme mode change per mount()).
const scope = {};
let bundleMod = null;
if (cfg.bundleJsUrl) {
    try {
        // Multi-asset (code-split / Web Worker) bundles must load SAME-ORIGIN as
        // this iframe — a cross-origin entry makes import.meta.url cross-origin
        // and the browser refuses a cross-origin Worker. Rewrite the
        // /api/ds-assets/ URL to an origin-relative path so it (and the worker +
        // chunks) load through this origin, which proxies to Convex.
        let bundleUrl = cfg.bundleJsUrl;
        try {
            const parsed = new URL(cfg.bundleJsUrl, location.href);
            if (parsed.pathname.indexOf('/api/ds-assets/') === 0) {
                // Absolute SAME-ORIGIN URL (not origin-relative): WebKit srcdoc
                // frames resolve module specifiers against about:srcdoc, so
                // "/api/..." fails. cfg.hostOrigin is this iframe's origin,
                // which proxies /api/ds-assets to Convex — keeps worker+chunks
                // same-origin while resolving in every engine (issue #221).
                bundleUrl = (cfg.hostOrigin || parsed.origin) + parsed.pathname + parsed.search;
            }
        } catch (rewriteErr) {}
        bundleMod = await import(bundleUrl);
        const missing = resolveByNames(bundleMod, cfg.scopeNames, cfg.scopeNamespace, scope);
        if (missing.length > 0) {
            // A declared-but-absent export leaves a hole in scope, but only
            // matters if the state's JSX actually reaches for it — in which
            // case react-live throws and the render report carries it. Warn.
            warn('Named export' + (missing.length === 1 ? '' : 's') + ' declared in YAML scope but not found in bundle: ' + missing.join(', '));
        }
        if (bundleMod.frameComponent) scope.frameComponent = bundleMod.frameComponent;
    } catch (bundleErr) {
        bundleLoadError = String(bundleErr && bundleErr.message || bundleErr);
        bootError = 'Failed to load design-system bundle: ' + bundleLoadError;
        report(bootError);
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

// Routing isolation. DS components frequently call react-router / wouter hooks
// at render (Link, useNavigate, useLocation) and crash with no provider above
// them. Mount inert in-memory providers so they resolve a context instead.
// Mirrors the parent-realm CanvasRouterIsolation; both sides resolve the
// routing package via the iframe importmap to the same instance, so the
// provider context reaches the bundle's consumers. Best-effort — a DS that
// doesn't use routing still renders if these imports fail.
//
// cfg.routers names the routers the bundle can use (see frameRouters). A
// router the bundle cannot import is not loaded at all.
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
        // The same code, theme and scope as the last mount, such as when the
        // canvas swaps in a frame it has already mounted: rendering again
        // would rebuild the tree, and react-live would show nothing while it
        // compiles. Report the last render instead.
        if (root && lastMount && lastMount.code === code && lastMount.mode === mode && lastMount.scope === liveScope) {
            window.parent.postMessage({ type: 'sc:react-mounted' }, '*');
            try { window.parent.postMessage({ type: 'sc:react-render', error: lastRenderError }, '*'); } catch (e) {}
            return;
        }
        lastMount = { code: code, opts: opts, mode: mode, scope: liveScope };
        postToDevServer(code);
        try {
            let providersTree = null;
            if (cfg.providers && cfg.providers.length) {
                const providerSource = bundleMod ? Object.assign({}, scope, bundleMod) : scope;
                try { providersTree = resolveProviders(providerSource, cfg.providers, mode); }
                catch (provErr) { report('Provider resolution failed: ' + (provErr && provErr.message || provErr)); }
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
            report(mountErr && mountErr.message || mountErr);
        }
    },
    unmount() {
        if (root) { try { root.unmount(); } catch (e) {} root = null; }
    },
};

window.parent.postMessage({ type: 'sc:react-ready' }, '*');
`.trim();
