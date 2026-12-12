import { DesignSystemAdapter, FontSpec } from '../../types/designSystem';
import { CUSTOM_ELEMENTS_DEDUPE_SHIM } from './customElementsShim';
import { OPAQUE_ORIGIN_URL_GUARD } from './opaqueOriginGuard';
import { HISTORY_SECURITY_ERROR_GUARD } from './historyGuard';
import { SC_WORKER_CAP, SC_WORKER_WINDOW_MS, SC_WORKER_CAP_MARKER } from '../../lib/scDebug';

// #222 permanent safety net + probe. A multi-asset design-system bundle (Shiki /
// Monaco) spawns module Web Workers; under WebKit's about:srcdoc quirk that path
// could storm and peg the render process. This head-shim wraps `Worker` to (a)
// beacon every spawn to the parent (`sc:worker-spawn` / `sc:worker-blocked`) so
// one repro reveals a worker storm, and (b) hard-cap spawns per rolling window,
// returning an inert stub past the cap so the storm can never freeze the app.
// Installed in EVERY frame's <head> (inert for non-worker DSes). No backticks
// inside — this whole file's return is a template literal.
const WORKER_GUARD_SHIM = `<script>
(function(){
  try {
    var NativeWorker = window.Worker;
    if (!NativeWorker) return;
    var CAP = ${SC_WORKER_CAP}, WIN = ${SC_WORKER_WINDOW_MS}, times = [], blocked = false;
    function report(type, url){ try { window.parent.postMessage({ type: type, url: String(url) }, '*'); } catch (e) {} }
    function Guarded(url, options){
      var now = (window.performance && performance.now) ? performance.now() : 0;
      times = times.filter(function(t){ return now - t < WIN; });
      times.push(now);
      report('sc:worker-spawn', url);
      if (times.length > CAP) {
        if (!blocked) { blocked = true; try { console.error(${JSON.stringify(SC_WORKER_CAP_MARKER)}, { spawnsInWindow: times.length, url: String(url) }); } catch (e) {} }
        report('sc:worker-blocked', url);
        return { postMessage: function(){}, terminate: function(){}, addEventListener: function(){}, removeEventListener: function(){}, onmessage: null, onerror: null };
      }
      return new NativeWorker(url, options);
    }
    try { Guarded.prototype = NativeWorker.prototype; } catch (e) {}
    window.Worker = Guarded;
  } catch (e) {}
})();
</script>`;

// Inter and JetBrains Mono, served from this page's origin (public/fonts/).
// Absolute, because a srcdoc frame resolves URLs against `about:srcdoc` in
// WebKit (issue #221).
function fontLinks(): string {
    return `<link href="${window.location.origin}/fonts/fonts.css" rel="stylesheet">`;
}

// `height: 100%` (not min-height) on html+body+#frame-root so `h-full` /
// `min-h-full` inside the preview JSX resolve to the iframe's full height —
// percent heights need an explicit height ancestor, not min-height. When
// `scrollable` is on we only flip html/body to `overflow: auto`; child
// content that exceeds #frame-root's height still pushes body to scroll.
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
       dark" would let a dark-mode Mac resolve the iframe to dark, and Chrome
       then paints an OPAQUE dark canvas backdrop even though html/body are
       transparent — covering the artboard surface the parent paints behind the
       iframe (issue #35). Pinned "light" by default keeps the canvas transparent
       so the artboard (frameBackground || #fff) shows through; the in-app theme
       opts into dark below (for the canvas + native widgets) only when the
       designer explicitly switches to dark, regardless of the OS. */
    color-scheme: light;
    overflow: ${overflow};
}
:root[data-theme="dark"], :root[data-theme="dark"] body { color-scheme: dark; }
#frame-root {
    width: 100%;
    height: 100%;
}
/* Statecraft-owned selection chrome colour. A fixed, theme-independent
   contrast blue so the selection outline stays clearly visible on any
   design-system surface — light, dark, or DS-painted. Kept separate from
   DS accent tokens so it survives a DS redefining its own accent. */
:root { --sc-selection: #2f81f7; }
`.trim();
}

// The Tailwind Play CDN script (v3.4.17), served from this page's origin
// (public/vendor/). Absolute for the same WebKit reason as `fontLinks`.
function tailwindScriptUrl(): string {
    return `${window.location.origin}/vendor/tailwindcss-play-3.4.17.js`;
}

function escapeCDataClose(s: string): string {
    // Prevent a </script> or ]]> in user CSS from breaking out of the tag.
    return s.replace(/<\/(script|style)/gi, '<\\/$1');
}

function escapeHtmlAttr(s: string): string {
    return s.replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export interface BuildFrameSrcdocOptions {
    /**
     * When true, the iframe body allows vertical scrolling. Default false —
     * canvas state frames are sized exactly to their container, so any
     * overflow is intentional clipping. Play mode wants scrolling because
     * the iframe fills the viewport and JSX may exceed it.
     */
    scrollable?: boolean;
}

export function buildFrameSrcdoc(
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

    return `<!doctype html>
<html>
    <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        ${WORKER_GUARD_SHIM}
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
    </body>
</html>`;
}


// A URL is treated as a stylesheet link if it ends in `.css` or has a query
// typical of Google Fonts / Fontshare CSS endpoints. Anything else falls
// through to an `@font-face` rule using the declared family/weight/style.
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
    // Tailwind Play CDN reads `tailwind.config` off the global before its JIT
    // runs, so set the config inline *before* the script tag. Custom CSS goes
    // into a <style type="text/tailwindcss"> block which Tailwind processes
    // for @apply / @layer directives.
    const configScript = tw.config
        ? `<script>window.tailwind = window.tailwind || {}; window.tailwind.config = ${escapeCDataClose(JSON.stringify(tw.config))};</script>`
        : '';
    const cdn = `<script src="${tailwindScriptUrl()}"></script>`;
    const customCss = tw.customCss
        ? `<style type="text/tailwindcss">${escapeCDataClose(tw.customCss)}</style>`
        : '';
    return `${configScript}\n        ${cdn}\n        ${customCss}`;
}
