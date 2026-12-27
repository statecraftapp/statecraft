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

// Builds the Vue iframe importmap from `HOST_PEERS.vue`, using the in-browser
// Vue 3 + template compiler bundle so `<template>` blocks compile in-iframe.
// Follows the DS's `vueVersion:` to match the SFC compiler version. Only
// `DEFAULT_VUE_VERSION` is served from this origin; any other version without
// a bundled Vue omits Vue from the map and returns `missingRuntime`.
function buildVueImportmap(
    vueVersion: string,
    peers?: ReadonlyArray<{ specifier: string; url: string }>,
    ownPeers: Record<string, string> = {},
): { json: string; missingRuntime: string | null } {
    // `vue`, `@vue/runtime-core`, `@vue/runtime-dom`, and `@vue/shared` move
    // together as locked pins: Vue's vnode markers use `Symbol()`, so a second
    // runtime copy silently breaks rendering. A bundle shipping its own Vue
    // (`ownPeers.vue`) replaces all three runtime pins.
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
// Absolute because WebKit srcdoc frames resolve URLs against `about:srcdoc`.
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
    /* Pin color-scheme to data-theme, not the OS. "light dark" lets dark-mode
       macOS paint an opaque dark backdrop over the parent artboard in Chrome. */
    color-scheme: light;
    overflow: ${overflow};
}
:root[data-theme="dark"], :root[data-theme="dark"] body { color-scheme: dark; }
#frame-root {
    width: 100%;
    height: 100%;
}
/* Fixed, theme-independent selection blue (matches React builder). */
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
 * Builds the srcdoc for a Vue state frame. Mirrors `buildFrameSrcdoc` for the
 * shared shell (fonts, reset, stylesheets, tokens, Tailwind) and embeds an
 * in-iframe Vue 3 bootstrap (`window.__sc.mount`), since Vue has no cross-realm
 * `createPortal` equivalent. Compilation and runtime errors post via `sc:vue-error`.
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

    // Embed bundle config as JSON so the iframe bootstrap can import() it inside
    // the iframe realm (where the importmap pins `vue`). Absent for `css`/`none` DSes.
    const bundleConfig = adapter.vueIframeLoad
        ? `<script type="application/json" data-sc-bundle="config">${escapeCDataClose(
              JSON.stringify({
                  bundleJsUrl: adapter.vueIframeLoad.bundleJsUrl,
                  scopeNames: adapter.vueIframeLoad.scopeNames,
                  scopeNamespace: adapter.vueIframeLoad.scopeNamespace ?? null,
                  // Absolutise same-origin `/api/ds-assets` URLs so they resolve
                  // in WebKit srcdoc frames (`about:srcdoc` module base).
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

    // Runtime version: per-DS override or host default; must match `@vue/compiler-sfc`.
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

// Runs once on iframe load: imports Vue and publishes `window.__sc` for
// parent-driven template compilation and mounting. Kept as a raw string so Vite
// does not rewrite dynamic imports or top-level await.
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

// Scope populated by importing the DS bundle inside the iframe (where the
// importmap pins vue). Empty for kind: css / kind: none, whose scope arrives
// via mount(rawScope).
const iframeScope = {};
// App-install hook (e.g. Vuetify, PrimeVue, vue-i18n). Kept off iframeScope so
// mount() does not register it as a global functional component.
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
    // Namespace alias (mirrors resolverShared.ts:buildScope).
    if (config.scopeNamespace) {
        iframeScope[config.scopeNamespace] = bundleMod;
    }
    // Engineer-authored wrapper component baked into the bundle.
    if (bundleMod.frameComponent) {
        iframeScope.frameComponent = bundleMod.frameComponent;
    }
    // App-install hook baked into the bundle from build.frameInstall.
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
            // Rewrite /api/ds-assets/ to this page's origin so import.meta.url,
            // code-split chunks, and Web Workers stay same-origin (browsers
            // block cross-origin Workers).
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
            // Don't rethrow so mount() can still report missing component diagnostics.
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

// Extract the SFC's top-level <template>...</template> block, dropping
// <script> and <style>. Must match at the start of the source and ignore
// slot syntax (<template #name> / v-slot) so inner slot templates inside
// bare markup are not mistaken for an SFC opener.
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

let hintsMod = null;
{
    const cfgEl = document.querySelector('script[data-sc-bundle="config"]');
    let hostOrigin = null;
    if (cfgEl) {
        try { hostOrigin = JSON.parse(cfgEl.textContent || '{}').hostOrigin || null; } catch {}
    }
    if (hostOrigin) {
        try {
            hintsMod = await import(hostOrigin + '/canvas-runtime/runtime-error-hints.mjs');
        } catch {}
    }
}

function buildVueComponentStack(instance, info) {
    const lines = [];
    let cur = instance ? (instance.$ || instance) : null;
    let depth = 0;
    while (cur && depth < 10) {
        const type = cur.type || {};
        const name = type.name || type.__name || type.displayName || null;
        if (name && name !== 'Shell') {
            const suffix = depth === 0 && info ? ' (' + info + ')' : '';
            lines.push('at <' + name + '>' + suffix);
        }
        cur = cur.parent || null;
        depth++;
    }
    if (lines.length === 0 && info) {
        lines.push('at <StateTemplate> (' + info + ')');
    }
    return lines.length > 0 ? lines.join('\\n') : undefined;
}

function reportError(err, instance, info) {
    const message = (err && err.message) ? err.message : String(err);
    const rawStack = err && typeof err.stack === 'string' ? err.stack : undefined;
    const rawComponentStack = buildVueComponentStack(instance, info);
    const stack = rawStack && hintsMod && hintsMod.sanitizeStack
        ? hintsMod.sanitizeStack(rawStack)
        : rawStack;
    const componentStack = rawComponentStack && hintsMod && hintsMod.sanitizeComponentStack
        ? hintsMod.sanitizeComponentStack(rawComponentStack)
        : rawComponentStack;
    try {
        window.parent.postMessage(
            { type: 'sc:vue-error', message, stack, componentStack },
            '*',
        );
    } catch {
        // Parent gone or cross-origin.
    }
    return { message, stack, componentStack };
}

function renderVueErrorCard(payload, scope) {
    const hint = hintsMod && hintsMod.formatRuntimeErrorHint
        ? hintsMod.formatRuntimeErrorHint(payload.message, scope, payload.componentStack)
        : null;
    const offending = hintsMod && hintsMod.extractOffendingComponent
        ? hintsMod.extractOffendingComponent(payload.message, payload.componentStack)
        : null;
    const filtered = payload.stack && hintsMod && hintsMod.filterStackFrames
        ? hintsMod.filterStackFrames(payload.stack, 8)
        : null;
    const stackText = filtered && filtered.visible.length
        ? filtered.visible.map((f) => f.display).join('\\n')
        : payload.stack;
    const preStyle = {
        margin: '4px 0 0',
        padding: '8px',
        borderRadius: '6px',
        fontSize: '12px',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        background: 'rgba(0, 0, 0, 0.05)',
        color: '#b42318',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
    };
    const detailChildren = [h('pre', { style: preStyle }, String(payload.message))];
    if (payload.componentStack) {
        detailChildren.push(h('div', null, [
            h('div', { style: { fontSize: '11px', fontWeight: 600, opacity: 0.8 } }, 'Component tree'),
            h('pre', { style: preStyle }, payload.componentStack),
        ]));
    }
    if (stackText) {
        detailChildren.push(h('div', null, [
            h('div', { style: { fontSize: '11px', fontWeight: 600, opacity: 0.8 } }, 'Call stack'),
            h('pre', { style: preStyle }, stackText),
        ]));
    }
    return h(
        'div',
        {
            'data-sc-runtime-error': 'true',
            style: {
                padding: '16px',
                boxSizing: 'border-box',
                minHeight: '100%',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                gap: '8px',
                fontFamily: 'ui-sans-serif, system-ui, sans-serif',
                fontSize: '13px',
                lineHeight: 1.45,
                color: '#b42318',
                background: 'rgba(180, 35, 24, 0.06)',
                border: '1px solid rgba(180, 35, 24, 0.35)',
                borderRadius: '6px',
            },
        },
        [
            h('div', { style: { fontWeight: 600 } }, offending ? '<' + offending + '> cannot render' : 'This state cannot render'),
            hint ? h('div', { style: { opacity: 0.92 } }, [
                h('div', { style: { fontWeight: 500, marginBottom: '4px' } }, hint.title),
                h('div', { style: { opacity: 0.85 } }, hint.suggestion),
            ]) : null,
            h('details', null, [
                h('summary', { style: { cursor: 'pointer', opacity: 0.8, fontSize: '12px' } }, 'Technical details'),
                h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '8px' } }, detailChildren),
            ]),
        ],
    );
}

// Used only when createApp/mount itself failed (after app = null; resetMountedState()).
function renderImperativeFallbackError(payload, scope) {
    const rootEl = document.getElementById('frame-root');
    if (!rootEl) return;
    rootEl.textContent = '';
    const card = document.createElement('div');
    card.setAttribute('data-sc-runtime-error', 'true');
    card.style.cssText = 'padding:16px;box-sizing:border-box;min-height:100%;display:flex;flex-direction:column;justify-content:center;gap:8px;font-family:ui-sans-serif,system-ui,sans-serif;font-size:13px;line-height:1.45;color:#b42318;background:rgba(180,35,24,0.06);border:1px solid rgba(180,35,24,0.35);border-radius:6px;';
    const heading = document.createElement('div');
    heading.style.fontWeight = '600';
    const offending = hintsMod && hintsMod.extractOffendingComponent
        ? hintsMod.extractOffendingComponent(payload.message, payload.componentStack)
        : null;
    heading.textContent = offending ? '<' + offending + '> cannot render' : 'This state cannot render';
    card.appendChild(heading);
    const hint = hintsMod && hintsMod.formatRuntimeErrorHint
        ? hintsMod.formatRuntimeErrorHint(payload.message, scope, payload.componentStack)
        : null;
    if (hint) {
        const hintWrap = document.createElement('div');
        const t = document.createElement('div');
        t.style.cssText = 'font-weight:500;margin-bottom:4px;';
        t.textContent = hint.title;
        const s = document.createElement('div');
        s.style.opacity = '0.85';
        s.textContent = hint.suggestion;
        hintWrap.appendChild(t);
        hintWrap.appendChild(s);
        card.appendChild(hintWrap);
    }
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.style.cssText = 'cursor:pointer;opacity:0.8;font-size:12px;';
    summary.textContent = 'Technical details';
    details.appendChild(summary);
    const pre = document.createElement('pre');
    pre.style.cssText = 'margin:8px 0 0;padding:8px;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-word;background:rgba(0,0,0,0.05);color:#b42318;';
    pre.textContent = String(payload.message);
    details.appendChild(pre);
    card.appendChild(details);
    rootEl.appendChild(card);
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
    // Merge iframe bundle exports with parent-provided scope (parent wins on
    // collision so additionalModules can override), then materialize css-wrappers.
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
let activeError = null;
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
    activeError = null;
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
            // Wrap user template in FrameComponent when the bundle exports one
            // (e.g. Naive UI's NConfigProvider).
            // NOTE: inside a template literal; avoid backticks in comments.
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
                if (activeError) activeError.value = null;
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
            const errorRef = shallowRef(null);
            const Shell = defineComponent({
                name: 'Shell',
                setup() {
                    onErrorCaptured((err, instance, info) => {
                        errorRef.value = reportError(err, instance, info);
                        viewRef.value = null;
                        lastFinalTemplate = null;
                        return false;
                    });
                    return () => {
                        const captured = errorRef.value;
                        if (captured) {
                            return renderVueErrorCard(captured, scope);
                        }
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
                errorRef,
                bundleGen: bundleGeneration,
                rawScope: normalizedRaw,
                hasFrame,
                installFrame: iframeInstallFrame,
                finalTemplate,
                scopeVersion,
            };
            // Install app-level plugins before registering scope globals so
            // curated YAML scope[] entries win over plugin-registered globals.
            let installing = null;
            if (typeof iframeInstallFrame === 'function') {
                try {
                    installing = iframeInstallFrame(next);
                } catch (installErr) {
                    // Report and continue so partial mounts still render.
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
            const payload = reportError(err);
            if (app) {
                try { app.unmount(); } catch {}
                app = null;
            }
            resetMountedState();
            renderImperativeFallbackError(payload, iframeScope);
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
            // Register object/function scope entries as global components so
            // templates need no imports; setup() return still exposes non-components.
            if (scope && typeof scope === 'object') {
                for (const name of Object.keys(scope)) {
                    const value = scope[name];
                    if (value && (typeof value === 'function' || typeof value === 'object')) {
                        try {
                            next.component(name, value);
                        } catch {
                            // Skip non-component entries (handled by setup return).
                        }
                    }
                }
            }
            // Also register under PascalCase for templates using <FrameComponent>.
            if (hasFrame) {
                try { next.component('FrameComponent', scope.frameComponent); } catch (_e) { /* already registered */ }
            }
            next.config.errorHandler = (err, instance, info) => {
                const payload = reportError(err, instance, info);
                mountMeta.errorRef.value = payload;
            };
            next.mount('#frame-root');
            app = next;
            activeView = mountMeta.viewRef;
            activeError = mountMeta.errorRef;
            mountedBundleGen = mountMeta.bundleGen;
            mountedRawScope = mountMeta.rawScope;
            mountedHasFrame = mountMeta.hasFrame;
            mountedInstallFrame = mountMeta.installFrame;
            lastFinalTemplate = mountMeta.finalTemplate;
            lastScopeVersion = mountMeta.scopeVersion;
            window.parent.postMessage({ type: 'sc:vue-mounted' }, '*');
        } catch (err) {
            const payload = reportError(err);
            app = null;
            resetMountedState();
            renderImperativeFallbackError(payload, scope);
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
