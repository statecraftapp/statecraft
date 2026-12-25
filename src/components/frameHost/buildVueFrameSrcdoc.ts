import {
    absoluteImportmapUrls,
    buildFrameImportmapEntries,
    DEFAULT_VUE_VERSION,
    vueRuntimeUrl,
    vueSharedUrl,
} from '../../adapters/hostPeers';
import { DesignSystemAdapter, FontSpec } from '../../types/designSystem';
import type { BuildFrameSrcdocOptions } from './buildFrameSrcdoc';
import { CUSTOM_ELEMENTS_DEDUPE_SHIM } from './customElementsShim';
import { OPAQUE_ORIGIN_URL_GUARD } from './opaqueOriginGuard';
import { HISTORY_SECURITY_ERROR_GUARD } from './historyGuard';

// Vue 3 runtime + template compiler in a single ESM bundle. The frame uses
// the in-browser bundle rather than the runtime-only one because state code
// is authored as a `<template>` string and compiled at mount time inside
// the iframe. v1 only supports `<template>` blocks; `<script setup>` macros
// need @vue/compiler-sfc, which has Node-only dependencies, so it's deferred
// to a follow-up task.
//
// Derived from `HOST_PEERS.vue` (issue #74's single source of truth). The
// runtime version follows the design system's `vueVersion:`, so the runtime
// matches the version the bundle's SFCs were compiled against (#177).
// Statecraft serves only `DEFAULT_VUE_VERSION` from its own origin. For any
// other version, with no Vue in the bundle, the importmap leaves Vue out and
// `missingRuntime` says why, so the frame reports it.
function buildVueImportmap(
    vueVersion: string,
    peers?: ReadonlyArray<{ specifier: string; url: string }>,
    ownPeers: Record<string, string> = {},
): { json: string; missingRuntime: string | null } {
    // The `vueVersion:`-resolved runtime, handed to the merge as pins a design
    // system cannot displace. All four move together deliberately; see the
    // `@vue/runtime-core` note in `hostPeers.ts`. A second Vue runtime copy
    // mints vnodes the first copy silently refuses to render, because Vue's
    // markers are `Symbol()` rather than `Symbol.for()`. Re-pointed together so
    // a design system's `vueVersion:` can't move `vue` while leaving the
    // aliases on the default.
    //
    // Before issue #276 the safety property here was the spread ORDER, which
    // could not tell a singleton contract apart from a version preference. It
    // is `PeerEntry.locked` now, shared with the React frame builder.
    //
    // A bundle from the repo's own bundler ships the repo's Vue, with the
    // template compiler, as its `vue` peer. That one file replaces all three
    // runtime pins, so every import of the runtime reaches the components' Vue.
    const ownVue = ownPeers.vue;
    const runtimeUrl = ownVue ?? vueRuntimeUrl(vueVersion);
    const sharedUrl = vueSharedUrl(vueVersion);
    const runtimeKeys = ['vue', '@vue/runtime-core', '@vue/runtime-dom'];
    const pinnedRuntime: Record<string, string> = {};
    if (runtimeUrl !== null) for (const key of runtimeKeys) pinnedRuntime[key] = runtimeUrl;
    if (sharedUrl !== null) pinnedRuntime['@vue/shared'] = sharedUrl;
    const imports = buildFrameImportmapEntries('vue', peers, pinnedRuntime, ownPeers);
    // Without a copy of this version, the host's default copy must not stand
    // in for it: a bundle compiled for one Vue version can fail on another.
    if (runtimeUrl === null) for (const key of runtimeKeys) delete imports[key];
    if (sharedUrl === null) delete imports['@vue/shared'];
    const missingRuntime =
        runtimeUrl === null
            ? `Statecraft has its own copy of Vue ${DEFAULT_VUE_VERSION} only, but this design system sets ` +
              `vueVersion: ${vueVersion}. Remove vueVersion, or build with the repo’s own bundler ` +
              'so the bundle brings its own Vue.'
            : null;
    return {
        json: JSON.stringify({ imports: absoluteImportmapUrls(imports, window.location.origin) }, null, 2),
        missingRuntime,
    };
}

// Inter and JetBrains Mono, served from this page's origin (public/fonts/).
// Absolute, because a srcdoc frame resolves URLs against `about:srcdoc` in
// WebKit (issue #221).
function fontLinks(): string {
    return `<link href="${window.location.origin}/fonts/fonts.css" rel="stylesheet">`;
}

function buildBaseReset(scrollable: boolean): string {
    const overflow = scrollable ? 'auto' : 'hidden';
    return `
html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    background: transparent;
    font-family: 'Inter', system-ui, -apple-system, sans-serif;
    /* Tie color-scheme to the in-app theme (data-theme), never the OS. "light
       dark" lets a dark-mode Mac resolve the iframe to dark, making Chrome paint
       an OPAQUE dark canvas backdrop over the artboard surface the parent paints
       behind the iframe (issue #35). Pinned "light" by default; dark opts in
       below only on an explicit in-app switch. See the React builder for the
       full note. */
    color-scheme: light;
    overflow: ${overflow};
}
:root[data-theme="dark"], :root[data-theme="dark"] body { color-scheme: dark; }
#frame-root {
    width: 100%;
    height: 100%;
}
/* Fixed, theme-independent contrast blue. See the React builder for the
   full note — mirrored here so Vue frames match. */
:root { --sc-selection: #2f81f7; }
`.trim();
}

// The Tailwind Play CDN script (v3.4.17), served from this page's origin
// (public/vendor/). Absolute for the same WebKit reason as `fontLinks`.
function tailwindScriptUrl(): string {
    return `${window.location.origin}/vendor/tailwindcss-play-3.4.17.js`;
}

function escapeCDataClose(s: string): string {
    return s.replace(/<\/(script|style)/gi, '<\\/$1');
}

function escapeHtmlAttr(s: string): string {
    return s.replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** See the same helper in buildReactFrameSrcdoc: a `/api/ds-assets/` URL is
 * loaded through this page's origin, so it resolves in WebKit srcdoc frames. */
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

/**
 * Build the srcdoc for a Vue state frame. Mirrors `buildFrameSrcdoc` (React)
 * for the shared shell (fonts, base reset, design-system stylesheets, tokens,
 * global CSS, Tailwind) and additionally embeds a Vue runtime bootstrap that
 * exposes `window.__sc.mount(source, scope)` for the parent to drive.
 *
 * The Vue runtime lives inside the iframe, unlike React, which stays in the
 * parent and reaches in via `createPortal`. Vue has no cross-realm portal
 * equivalent: the app and its reactive proxies have to live in the same realm
 * as the DOM nodes they touch.
 *
 * Errors from compilation, setup, or render are forwarded to the parent via
 * `window.parent.postMessage({ type: 'sc:vue-error', message })` so the same
 * `_status.md` Layer 2 stream the React path uses keeps working.
 */
export function buildVueFrameSrcdoc(
    adapter: DesignSystemAdapter,
    options: BuildFrameSrcdocOptions = {},
): string {
    const stylesheetLinks = (adapter.frameStylesheets ?? [])
        .map(href => `<link rel="stylesheet" href="${escapeHtmlAttr(href)}">`)
        .join('\n        ');

    const customFonts = adapter.frameFonts?.length
        ? buildFontsBlock(adapter.frameFonts)
        : '';

    const tokensCss = adapter.frameTokensCss
        ? `<style data-sc="tokens">${escapeCDataClose(adapter.frameTokensCss)}</style>`
        : '';

    const globalCss = adapter.frameGlobalCss
        ? `<style data-sc="global">${escapeCDataClose(adapter.frameGlobalCss)}</style>`
        : '';

    const tailwind = adapter.frameTailwind?.enabled
        ? buildTailwindBlock(adapter.frameTailwind)
        : '';

    // Bundle config: when the design system has a JS bundle to load (any
    // source kind that hands the iframe a URL: `local`, `npm`, `url`),
    // we embed it as a JSON-typed `<script>` so the bootstrap module can
    // read it and dynamically `import()` from inside the iframe. The
    // parent skips `dynamicEsmImport` for Vue (the parent realm has no
    // `vue` in its importmap; loading there would throw "specifier vue
    // was not remapped"). Absent for `kind: css` / `kind: none` Vue
    // designs, where there's no bundle to fetch.
    const bundleConfig = adapter.vueIframeLoad
        ? `<script type="application/json" data-sc-bundle="config">${escapeCDataClose(
              JSON.stringify({
                  bundleJsUrl: adapter.vueIframeLoad.bundleJsUrl,
                  scopeNames: adapter.vueIframeLoad.scopeNames,
                  scopeNamespace: adapter.vueIframeLoad.scopeNamespace ?? null,
                  // See buildReactFrameSrcdoc: absolutise the same-origin
                  // /api/ds-assets URL so it resolves in WebKit srcdoc frames
                  // (about:srcdoc module base). Issue #221.
                  hostOrigin: window.location.origin,
                  devServerOrigin: adapter.vueIframeLoad.devServerOrigin ?? null,
                  preambles: adapter.vueIframeLoad.preambles ?? [],
              }),
          )}</script>`
        : '';

    const origin = window.location.origin;
    const ownPeers = Object.fromEntries(
        Object.entries(adapter.vueIframeLoad?.ownPeers ?? {}).map(([spec, url]) => [
            spec,
            sameOriginAssetUrl(url, origin),
        ]),
    );
    // Dev-server frames run the dev server's client before anything else.
    // Module scripts run in document order.
    const preambleScripts = (adapter.vueIframeLoad?.preambles ?? [])
        .map((src) => `<script type="module" src="${escapeHtmlAttr(src)}"></script>`)
        .join('\n        ');

    // Runtime version: the per-DS override (matching the scratch compiler pin)
    // or the host default. Compiler and runtime must agree, so this is the same
    // value the bundler used for `@vue/compiler-sfc` (#177).
    const importmap = buildVueImportmap(
        adapter.vueIframeLoad?.vueVersion ?? DEFAULT_VUE_VERSION,
        adapter.vueIframeLoad?.peers,
        ownPeers,
    );
    const missingRuntimeScript = importmap.missingRuntime
        ? `<script type="application/json" data-sc-missing-runtime>${escapeCDataClose(
              JSON.stringify(importmap.missingRuntime),
          )}</script>`
        : '';

    return `<!doctype html>
<html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        ${CUSTOM_ELEMENTS_DEDUPE_SHIM}
        ${HISTORY_SECURITY_ERROR_GUARD}
        ${OPAQUE_ORIGIN_URL_GUARD}
        ${fontLinks()}
        ${customFonts}
        ${stylesheetLinks}
        <style>${buildBaseReset(options.scrollable ?? false)}</style>
        ${tokensCss}
        ${globalCss}
        ${tailwind}
    </head>
    <body>
        <div id="frame-root"></div>
        ${bundleConfig}
        ${missingRuntimeScript}
        <script type="importmap">
${escapeCDataClose(importmap.json)}
        </script>
        ${preambleScripts}
        <script type="module">
${VUE_BOOTSTRAP_MODULE}
        </script>
    </body>
</html>`;
}

// Bootstrap module. Runs once on iframe load. Imports Vue runtime, then
// publishes `window.__sc` so the parent can call `mount(source, scope)` to
// (re)compile and (re)mount a state's <template>.
//
// Kept as a string, untranspiled by Vite, so the shipped runtime is exactly
// what executes inside the iframe, with no surprises from bundler rewrites of
// dynamic imports or top-level await.
const VUE_BOOTSTRAP_MODULE = `
let createApp;
let defineComponent;
let h;
let shallowRef;
let nextTick;
let onErrorCaptured;
try {
    const missingEl = document.querySelector('script[data-sc-missing-runtime]');
    if (missingEl) throw new Error(JSON.parse(missingEl.textContent || '""'));
    const mod = await import('vue');
    createApp = mod.createApp;
    defineComponent = mod.defineComponent;
    h = mod.h;
    shallowRef = mod.shallowRef;
    nextTick = mod.nextTick;
    onErrorCaptured = mod.onErrorCaptured;
} catch (importErr) {
    const message = 'Vue import failed: ' + (importErr && importErr.message || importErr);
    try { window.parent.postMessage({ type: 'sc:vue-error', message }, '*'); } catch {}
    throw importErr;
}

// Iframe-loaded bundle scope. For Vue design systems whose source kind
// requires loading a JS module (kind: live / npm / url), the parent
// hands us a config block via <script data-sc-bundle="config"> instead
// of pre-loading the bundle itself. The host's importmap doesn't pin
// 'vue', so a parent-realm import would throw "specifier vue was not
// remapped". We dynamically import the bundle here, where the iframe's
// importmap (above) does pin 'vue', and validate the YAML scope[] names
// against its exports. Errors postMessage back via 'sc:vue-error' so the
// _status.md Layer 2 stream picks them up.
//
// Empty for kind: css / kind: none Vue. Those still arrive with their
// scope built parent-side (CSS-wrapper specs / native HTML), passed via
// mount(rawScope) and merged below.
const iframeScope = {};
// installFrame is the v1.1 app-install hook, deliberately kept off
// iframeScope: mount() registers every scope entry as a global component, and a
// plain
// function there would be registered as a functional component under the name
// "installFrame". Libraries that install as a plugin rather than a wrapper
// component (Vuetify's createVuetify, PrimeVue, vue-i18n) arrive here.
let iframeInstallFrame = null;
const ALIAS_RE = /^([\\w$]+)\\s+as\\s+([A-Za-z_$][\\w$]*)$/;
// Copy the bundle's exports into iframeScope. Returns the scope names the
// bundle does not export.
function applyBundle(config, bundleMod) {
    const missing = [];
    for (const name of (config.scopeNames || [])) {
        const aliasMatch = ALIAS_RE.exec(name);
        if (aliasMatch) {
            const source = aliasMatch[1];
            const alias = aliasMatch[2];
            if (source in bundleMod) {
                iframeScope[alias] = bundleMod[source];
            } else {
                missing.push(name);
            }
        } else if (name in bundleMod) {
            iframeScope[name] = bundleMod[name];
        } else {
            missing.push(name);
        }
    }
    // Namespace alias: bind the entire module under this key so
    // templates can do <NaiveUI.NButton> etc. Mirrors
    // resolverShared.ts:buildScope namespace behaviour.
    if (config.scopeNamespace) {
        iframeScope[config.scopeNamespace] = bundleMod;
    }
    // frameComponent is the engineer's provider wrapper, baked
    // into the bundle by the daemon. Picked up by mount() below
    // exactly the way kind:css scope handles it parent-side.
    if (bundleMod.frameComponent) {
        iframeScope.frameComponent = bundleMod.frameComponent;
    }
    // installFrame is the app-install half of the frame contract,
    // baked into the bundle by the daemon from build.frameInstall.
    // Called by mount() on the app instance before it mounts.
    if (typeof bundleMod.installFrame === 'function') {
        iframeInstallFrame = bundleMod.installFrame;
    }
    return missing;
}

let bundleGeneration = 0;
let lastMountArgs = null;
const bundleConfigEl = document.querySelector('script[data-sc-bundle="config"]');
if (bundleConfigEl) {
    let config = null;
    try {
        config = JSON.parse(bundleConfigEl.textContent || '{}');
    } catch (parseErr) {
        const message = 'Bundle config JSON parse failed: ' + (parseErr && parseErr.message || parseErr);
        try { window.parent.postMessage({ type: 'sc:vue-error', message }, '*'); } catch {}
    }
    if (config && config.bundleJsUrl) {
        try {
            // Multi-asset (code-split / Web Worker) bundles must load
            // same-origin as this iframe. A cross-origin entry makes
            // import.meta.url cross-origin, and the browser refuses to spawn a
            // cross-origin Worker, even a module worker, so the bundle mounts
            // but the worker dies. Rewrite the /api/ds-assets/ URL to an
            // origin-relative path so
            // it loads through this origin (which proxies to Backend), making
            // import.meta.url + the worker + chunk URLs all same-origin.
            let bundleUrl = config.bundleJsUrl;
            try {
                const parsed = new URL(config.bundleJsUrl, location.href);
                if (parsed.pathname.indexOf('/api/ds-assets/') === 0) {
                    // Absolute same-origin URL rather than origin-relative:
                    // WebKit srcdoc frames resolve module specifiers against
                    // about:srcdoc, so "/api/..." fails. See buildReactFrameSrcdoc.
                    bundleUrl = (config.hostOrigin || parsed.origin) + parsed.pathname + parsed.search;
                }
            } catch (rewriteErr) {}
            const bundleMod = await import(bundleUrl);
            const missing = applyBundle(config, bundleMod);
            // On a Vite dev server, an edit that no module accepts, such as a
            // .ts file that also exports a constant, reaches the generated
            // entry. The entry passes its new exports here. Mount the current
            // template again with them, in place of a full reload.
            window.addEventListener('statecraft:entry-update', function (event) {
                if (!event.detail) return;
                bundleGeneration++;
                applyBundle(config, event.detail);
                if (lastMountArgs) window.__sc.mount(lastMountArgs[0], lastMountArgs[1]);
            });
            if (missing.length > 0) {
                const message = 'Named export' + (missing.length === 1 ? '' : 's')
                    + " declared in YAML scope but not found in bundle: " + missing.join(', ');
                try { window.parent.postMessage({ type: 'sc:vue-error', message }, '*'); } catch {}
            }
        } catch (bundleErr) {
            const message = 'Failed to load design-system bundle: ' + (bundleErr && bundleErr.message || bundleErr);
            try { window.parent.postMessage({ type: 'sc:vue-error', message }, '*'); } catch {}
            // Don't rethrow. Let mount() surface a follow-up error when
            // it tries to register components that aren't in iframeScope,
            // so the user gets both the load failure and the rendering
            // attempt's diagnostics.
        }
    }
}

let app = null;

// On a dev server, send each new version of the code to the server so CSS
// tools that scan files see its classes without waiting for sync. Mirrors the
// React frame: posts go one at a time, and only the newest waiting code is
// sent next.
const devCfg = (function () {
    try { return JSON.parse((bundleConfigEl && bundleConfigEl.textContent) || '{}'); } catch { return {}; }
})();
const frameId = 'f' + Math.random().toString(36).slice(2, 12);
let postedCode = null;
let waitingCode = null;
let posting = false;
let latestCode = null;
let forceNext = false;
function postToDevServer(code) {
    if (!devCfg.devServerOrigin) return;
    latestCode = code;
    if (code === postedCode && !forceNext) return;
    waitingCode = code;
    if (posting) return;
    posting = true;
    const next = waitingCode;
    const force = forceNext;
    waitingCode = null;
    forceNext = false;
    const url = devCfg.devServerOrigin + '/__statecraft/frame?id=' + frameId + (force ? '&force=1' : '');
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
const viteClient = (devCfg.preambles || []).find(function (src) { return src.endsWith('@vite/client'); });
if (devCfg.devServerOrigin && viteClient) {
    import(viteClient).then(function (client) {
        client.createHotContext('/@statecraft/frame').on('vite:ws:connect', function () {
            if (latestCode === null) return;
            forceNext = true;
            postToDevServer(latestCode);
        });
    }).catch(function () {});
}

// CSS-wrapper specs come from resolver.ts buildCssScope when the DS is
// kind: css and framework: vue. The parent realm cannot construct Vue
// components that use this iframe's h(), so it sends serialisable specs
// and we materialise them here. Each spec turns into one Vue component
// for the parent tagName plus one for every slot, registered under
// 'Parent.Slot' so templates can use <Card.Header>.
function buildVueClass(parts, attrsClass) {
    const out = parts.slice();
    if (attrsClass) {
        if (typeof attrsClass === 'string') {
            out.push(attrsClass);
        } else if (Array.isArray(attrsClass)) {
            for (const c of attrsClass) if (c) out.push(String(c));
        } else if (typeof attrsClass === 'object') {
            for (const k in attrsClass) {
                if (attrsClass[k]) out.push(k);
            }
        }
    }
    return out.join(' ') || undefined;
}

function materializeVueCssScope(scope) {
    if (!scope || typeof scope !== 'object') return scope;
    const out = {};
    for (const key in scope) {
        const value = scope[key];
        if (value && typeof value === 'object' && value.__scKind === 'css-wrapper-vue') {
            const tagName = value.tagName;
            const tag = value.tag;
            const defaultClass = value.defaultClass;
            const variants = value.variants || {};
            const slots = value.slots || [];
            out[tagName] = defineComponent({
                name: tagName,
                inheritAttrs: false,
                setup(_props, ctx) {
                    return () => {
                        const attrs = ctx.attrs || {};
                        const classParts = [];
                        if (defaultClass) classParts.push(defaultClass);
                        const remaining = {};
                        for (const k in attrs) {
                            if (k === 'class') continue;
                            const v = attrs[k];
                            const variantDef = variants[k];
                            if (variantDef === undefined) {
                                remaining[k] = v;
                                continue;
                            }
                            if (typeof variantDef === 'string') {
                                if (v) classParts.push(variantDef);
                            } else if (typeof variantDef === 'object' && variantDef !== null) {
                                const c = variantDef[String(v)];
                                if (c) classParts.push(c);
                            }
                        }
                        return h(tag, {
                            ...remaining,
                            class: buildVueClass(classParts, attrs.class),
                        }, ctx.slots.default ? ctx.slots.default() : null);
                    };
                },
            });
            for (const slot of slots) {
                const slotKey = tagName + '.' + slot.name;
                const slotTag = slot.tag;
                const slotClass = slot.className;
                out[slotKey] = defineComponent({
                    name: slotKey,
                    inheritAttrs: false,
                    setup(_props, ctx) {
                        return () => {
                            const attrs = ctx.attrs || {};
                            const classParts = [];
                            if (slotClass) classParts.push(slotClass);
                            const remaining = {};
                            for (const k in attrs) {
                                if (k !== 'class') remaining[k] = attrs[k];
                            }
                            return h(slotTag, {
                                ...remaining,
                                class: buildVueClass(classParts, attrs.class),
                            }, ctx.slots.default ? ctx.slots.default() : null);
                        };
                    },
                });
            }
        } else {
            out[key] = value;
        }
    }
    return out;
}

// Extract the SFC's <template>...</template> block. Anything outside it is
// dropped (no <script setup>, no <style>). See the file header.
//
// The block must be the first thing in the source, and must not be a named
// slot. Matching "the first <template> anywhere" silently destroyed every
// state that used a slot: for
//
//     <div><main><VPageHeader><template #icon><Icon/></template></VPageHeader>...
//
// the inner <template #icon> was taken as the SFC opener, so everything before
// it (the div, the main, the component's own tag) was cut away and the frame
// rendered a bare icon with no page around it. Found 2026-09-01 on a halo-dev
// import, where it read as the agent having invented the layout; the committed
// source was correct and the frame was eating it.
function extractTemplate(source) {
    // Skip leading whitespace and HTML comments so a commented SFC still matches.
    const lead = /^(?:\\s|<!--[\\s\\S]*?-->)*/.exec(source)[0];
    const rest = source.slice(lead.length);
    const open = /^<template(\\s[^>]*)?>/i.exec(rest);
    if (!open) return source;
    // <template #icon> / <template v-slot:icon> is slot syntax, not an SFC block.
    if (/(^|\\s)(#|v-slot)/i.test(open[1] || '')) return source;
    const startIdx = lead.length + open[0].length;
    const closeIdx = source.toLowerCase().lastIndexOf('</template>');
    if (closeIdx <= startIdx) return source.slice(startIdx);
    return source.slice(startIdx, closeIdx);
}

function reportError(err) {
    const message = (err && err.message) ? err.message : String(err);
    try {
        window.parent.postMessage(
            { type: 'sc:vue-error', message },
            '*',
        );
    } catch {
        // Parent gone or cross-origin, so there is nothing useful to do.
    }
}

const EMPTY_RAW_SCOPE = Object.freeze({});

function shallowEqualObjects(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (let i = 0; i < keysA.length; i++) {
        const k = keysA[i];
        if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
    }
    return true;
}

// Memoize materializeVueCssScope by (bundleGeneration, rawScope) so repeated
// keystrokes don't rebuild CSS wrapper component definitions on every edit.
let scopeVersion = 0;
let cachedScopeBundleGen = -1;
let cachedRawScope = null;
let cachedMaterializedScope = null;

function resolveScope(normalizedRaw) {
    if (
        cachedMaterializedScope !== null
        && cachedScopeBundleGen === bundleGeneration
        && shallowEqualObjects(cachedRawScope, normalizedRaw)
    ) {
        return cachedMaterializedScope;
    }
    // Merge: iframe-loaded bundle exports first (kind: live /
    // npm / url Vue), then whatever the parent passed (kind: css
    // wrapper specs, additionalModules, etc). Parent values win
    // on collision so a workspace's additionalModules can layer
    // over the primary bundle if explicitly declared.
    // Materialise any css-wrapper specs into Vue components
    // afterwards. Non-spec entries pass through unchanged.
    const merged = { ...iframeScope, ...normalizedRaw };
    cachedMaterializedScope = materializeVueCssScope(merged);
    cachedScopeBundleGen = bundleGeneration;
    cachedRawScope = normalizedRaw;
    scopeVersion++;
    return cachedMaterializedScope;
}

// Persistent-shell state for the guarded fast path. When the app is already
// mounted and neither the bundle, rawScope, hasFrame, nor iframeInstallFrame
// changed, we swap activeView.value inside the existing shell instead of
// tearing down and recreating the entire Vue app and its plugins.
let activeView = null;
let mountedBundleGen = -1;
let mountedRawScope = null;
let mountedHasFrame = false;
let mountedInstallFrame = null;
let lastFinalTemplate = null;
let lastScopeVersion = -1;

// Counts mount calls, so a mount that waits for an async installFrame or
// nextTick does not finish after a newer one has started.
let mountGeneration = 0;

function resetMountedState() {
    activeView = null;
    mountedBundleGen = -1;
    mountedRawScope = null;
    mountedHasFrame = false;
    mountedInstallFrame = null;
    lastFinalTemplate = null;
    lastScopeVersion = -1;
}

window.__sc = {
    ready: true,
    mount(source, rawScope) {
        lastMountArgs = [source, rawScope];
        postToDevServer(source || '');
        try {
            const normalizedRaw = rawScope || EMPTY_RAW_SCOPE;
            const scope = resolveScope(normalizedRaw);
            const userTemplate = extractTemplate(source || '').trim() || '<div></div>';
            // Frame component support: when the bundle exports a
            // frameComponent (set via --frame on init-local), wrap the
            // user's template in <FrameComponent>...</FrameComponent>.
            // Vue's <slot/> inside the frame renders the children,
            // mirroring how React's frame uses {children}. Themed Vue
            // libraries (e.g., Naive UI's <NConfigProvider>) need this
            // wrapper to apply theme tokens.
            // NOTE: this whole module is inside a template literal in
            // buildVueFrameSrcdoc.ts; backticks in comments would close it
            // early, so identifiers here are not backtick-quoted.
            const hasFrame = !!(scope && scope.frameComponent != null
                && (typeof scope.frameComponent === 'function' || typeof scope.frameComponent === 'object'));
            const finalTemplate = hasFrame
                ? '<FrameComponent>' + userTemplate + '</FrameComponent>'
                : userTemplate;

            if (app && finalTemplate === lastFinalTemplate && scopeVersion === lastScopeVersion) {
                return;
            }

            const generation = ++mountGeneration;
            const canFastSwap =
                app !== null
                && activeView !== null
                && bundleGeneration === mountedBundleGen
                && hasFrame === mountedHasFrame
                && iframeInstallFrame === mountedInstallFrame
                && shallowEqualObjects(normalizedRaw, mountedRawScope);

            if (canFastSwap) {
                activeView.value = defineComponent({
                    template: userTemplate,
                    setup() {
                        return scope || {};
                    },
                });
                lastFinalTemplate = finalTemplate;
                lastScopeVersion = scopeVersion;
                nextTick().then(() => {
                    if (generation !== mountGeneration) return;
                    window.parent.postMessage({ type: 'sc:vue-mounted' }, '*');
                });
                return;
            }

            if (app) {
                app.unmount();
                app = null;
            }
            resetMountedState();

            const viewRef = shallowRef(
                defineComponent({
                    template: userTemplate,
                    setup() {
                        return scope || {};
                    },
                }),
            );
            const Shell = defineComponent({
                setup() {
                    onErrorCaptured((err) => {
                        reportError(err);
                        viewRef.value = null;
                        lastFinalTemplate = null;
                        return false;
                    });
                    return () => {
                        const view = viewRef.value;
                        const child = view ? h(view) : null;
                        if (hasFrame) {
                            return h(
                                scope.frameComponent,
                                null,
                                child ? { default: () => child } : undefined,
                            );
                        }
                        return child;
                    };
                },
            });
            const next = createApp(Shell);
            const mountMeta = {
                viewRef,
                bundleGen: bundleGeneration,
                rawScope: normalizedRaw,
                hasFrame,
                installFrame: iframeInstallFrame,
                finalTemplate,
                scopeVersion,
            };
            // Install app-level plugins before registering scope globals, so a
            // name the YAML scope[] declares still wins over the same name the
            // plugin registered. Vuetify installs all ~90 of its components
            // globally; the DS's curated scope is the authority on what the
            // palette offers, so it must be applied last.
            // NOTE: this whole module is inside a template literal in
            // buildVueFrameSrcdoc.ts; backticks in comments would close it
            // early, so identifiers here are not backtick-quoted.
            let installing = null;
            if (typeof iframeInstallFrame === 'function') {
                try {
                    installing = iframeInstallFrame(next);
                } catch (installErr) {
                    // Surface and keep going: a half-installed plugin still
                    // renders more of the frame than a blank one, and the
                    // error card tells the user which half failed.
                    reportError(installErr);
                }
            }
            // An install that returns a promise, such as the Nuxt app a Nuxt
            // design system creates, finishes before the frame mounts.
            if (installing && typeof installing.then === 'function') {
                installing.then(
                    () => finishMount(next, scope, hasFrame, generation, mountMeta),
                    (installErr) => {
                        reportError(installErr);
                        finishMount(next, scope, hasFrame, generation, mountMeta);
                    },
                );
                return;
            }
            finishMount(next, scope, hasFrame, generation, mountMeta);
        } catch (err) {
            reportError(err);
        }
    },
    unmount() {
        mountGeneration++;
        if (app) {
            try { app.unmount(); } catch { /* noop */ }
            app = null;
        }
        resetMountedState();
    },
};

function finishMount(next, scope, hasFrame, generation, mountMeta) {
        if (generation !== mountGeneration) return;
        try {
            // Register every entry of scope that looks like a Vue component
            // (plain object or function) as a global component, so templates
            // can use them by name without per-state import boilerplate. The
            // scope-as-setup-return path above is still kept so non-component
            // values (refs, primitives) are also reachable from the template.
            if (scope && typeof scope === 'object') {
                for (const name of Object.keys(scope)) {
                    const value = scope[name];
                    if (value && (typeof value === 'function' || typeof value === 'object')) {
                        try {
                            next.component(name, value);
                        } catch {
                            // Some scope entries (refs, plain data) won't be
                            // valid component definitions. Skip them silently;
                            // the setup-return path covers them.
                        }
                    }
                }
            }
            // Also register the frame under PascalCase. Vue resolves
            // component tag names by string-matching the registered key,
            // so registering under both keys (frameComponent + FrameComponent)
            // tolerates camelCase-only bundles where the wrapping template
            // uses <FrameComponent>.
            if (hasFrame) {
                try { next.component('FrameComponent', scope.frameComponent); } catch (_e) { /* already registered */ }
            }
            next.config.errorHandler = (err) => reportError(err);
            next.mount('#frame-root');
            app = next;
            activeView = mountMeta.viewRef;
            mountedBundleGen = mountMeta.bundleGen;
            mountedRawScope = mountMeta.rawScope;
            mountedHasFrame = mountMeta.hasFrame;
            mountedInstallFrame = mountMeta.installFrame;
            lastFinalTemplate = mountMeta.finalTemplate;
            lastScopeVersion = mountMeta.scopeVersion;
            window.parent.postMessage({ type: 'sc:vue-mounted' }, '*');
        } catch (err) {
            reportError(err);
        }
}

window.parent.postMessage({ type: 'sc:vue-ready' }, '*');
`.trim();

const FONT_FILE_RE = /\.(woff2?|ttf|otf|eot)(\?|$)/i;

function buildFontsBlock(fonts: FontSpec[]): string {
    const links: string[] = [];
    const faces: string[] = [];
    for (const font of fonts) {
        if (FONT_FILE_RE.test(font.url)) {
            const parts: string[] = [
                `  font-family: "${font.family}";`,
                `  src: url("${font.url}");`,
            ];
            if (font.weight) parts.push(`  font-weight: ${font.weight};`);
            if (font.style) parts.push(`  font-style: ${font.style};`);
            if (font.display) parts.push(`  font-display: ${font.display};`);
            faces.push(`@font-face {\n${parts.join('\n')}\n}`);
        } else {
            links.push(`<link rel="stylesheet" href="${escapeHtmlAttr(font.url)}">`);
        }
    }
    const faceStyle = faces.length
        ? `<style data-sc="fonts">${escapeCDataClose(faces.join('\n'))}</style>`
        : '';
    return [...links, faceStyle].filter(Boolean).join('\n        ');
}

function buildTailwindBlock(tw: NonNullable<DesignSystemAdapter['frameTailwind']>): string {
    const configScript = tw.config
        ? `<script>window.tailwind = window.tailwind || {}; window.tailwind.config = ${escapeCDataClose(JSON.stringify(tw.config))};</script>`
        : '';
    const cdn = `<script src="${tailwindScriptUrl()}"></script>`;
    const customCss = tw.customCss
        ? `<style type="text/tailwindcss">${escapeCDataClose(tw.customCss)}</style>`
        : '';
    return `${configScript}\n        ${cdn}\n        ${customCss}`;
}
