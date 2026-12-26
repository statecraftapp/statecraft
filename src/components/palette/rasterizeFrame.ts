/**
 * Turns a booted preview iframe's current render into a PNG.
 *
 * The only module in the app that imports `html-to-image`. It works by cloning
 * the DOM with every computed style inlined, wrapping the clone in an SVG
 * <foreignObject>, and painting that through an <img> onto a canvas — so the
 * clone is rendered by an isolated document with no access to the original
 * page's stylesheets or fonts. Everything the component needs has to travel
 * inside the clone. That is what most of this file is about.
 */

import { toCanvas, getFontEmbedCSS } from 'html-to-image';

/** 1×1 transparent PNG. Stands in for an image whose fetch failed, so one
 *  cross-origin avatar can't abort a whole capture. */
const TRANSPARENT_1PX =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/* ------------------------------------------------------------------ fonts */

/**
 * Drops @font-face blocks whose `unicode-range` excludes U+0041 (Latin "A").
 *
 * Every preview frame loads Inter (latin and latin-ext subsets) and JetBrains
 * Mono, and design-system fonts from Google Fonts split each weight into ~5
 * unicode-range subsets (latin, latin-ext, cyrillic, greek, vietnamese). All of them get base64'd
 * into the CSS, and that CSS is prepended to *every* capture's SVG. Untrimmed
 * that is several hundred KB per component, encodeURIComponent'd, N times.
 *
 * A face with no `unicode-range` covers everything and is always kept.
 */
export function trimToLatinFaces(css: string): string {
    if (!css) return css;
    const out: string[] = [];
    let i = 0;
    while (i < css.length) {
        const at = css.indexOf('@font-face', i);
        if (at === -1) { out.push(css.slice(i)); break; }
        out.push(css.slice(i, at));
        const open = css.indexOf('{', at);
        if (open === -1) { out.push(css.slice(at)); break; }
        // Base64 data URLs use only [A-Za-z0-9+/=], so no brace ever appears
        // inside a src:url(...). A flat scan to the next '}' is safe here.
        const close = css.indexOf('}', open);
        if (close === -1) { out.push(css.slice(at)); break; }
        const block = css.slice(at, close + 1);
        if (faceCoversLatin(block)) out.push(block);
        i = close + 1;
    }
    return out.join('');
}

function faceCoversLatin(block: string): boolean {
    const m = /unicode-range\s*:\s*([^;}]+)/i.exec(block);
    if (!m) return true; // no restriction declared -> covers everything
    const A = 0x41;
    for (const raw of m[1].split(',')) {
        const spec = raw.trim();
        if (!/^u\+/i.test(spec)) continue;
        const body = spec.slice(2);
        if (body.includes('?')) {
            // Wildcard form, e.g. U+4?? -> 0x400-0x4FF.
            const lo = parseInt(body.replace(/\?/g, '0'), 16);
            const hi = parseInt(body.replace(/\?/g, 'F'), 16);
            if (A >= lo && A <= hi) return true;
        } else if (body.includes('-')) {
            const [a, b] = body.split('-');
            if (A >= parseInt(a, 16) && A <= parseInt(b, 16)) return true;
        } else if (parseInt(body, 16) === A) {
            return true;
        }
    }
    return false;
}

/**
 * Build inlined `@font-face` CSS once per capture session for `fontEmbedCSS`.
 *
 * Three passes:
 * 1. `getFontEmbedCSS(root)` (discarded) triggers html-to-image to fetch
 *    cross-origin `<link>` sheets and `insertRule()` inlined data: URIs into
 *    the frame's first inline stylesheet so they become readable.
 * 2. Enumerate all declared font families via `doc.fonts` (fallback: styleSheets).
 * 3. Re-run against a single probe node carrying ALL families on its own inline
 *    `font-family` — NOT one child per family, because `getUsedFonts()` descends
 *    via `child instanceof HTMLElement`, which is false across iframe realms.
 *
 * Returns `''` (never `undefined`) when no webfonts exist so html-to-image's
 * `if (cssText)` guard skips per-capture font discovery.
 */
export async function primeFontEmbedCss(doc: Document, root: HTMLElement): Promise<string> {
    const opts = { preferredFontFormat: 'woff2' as const, cacheBust: false };
    try {
        // Pass 1 — for the side effect only.
        await getFontEmbedCSS(root, opts);
    } catch {
        /* A frame with no readable sheets is fine; pass 3 just finds nothing. */
    }

    const families = collectDeclaredFamilies(doc);
    if (families.length === 0) return '';

    // Pass 3 — one probe node whose own font-family names every declared family.
    const probe = doc.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;width:0;height:0;overflow:hidden;';
    // Quote each family: a name with spaces ("JetBrains Mono") is otherwise
    // read as two families and matches neither.
    probe.style.fontFamily = families.map(f => `"${f.replace(/"/g, '')}"`).join(',');
    probe.textContent = 'A';
    root.appendChild(probe);
    try {
        const css = await getFontEmbedCSS(probe, opts);
        return trimToLatinFaces(css);
    } catch {
        return '';
    } finally {
        probe.remove();
    }
}

function collectDeclaredFamilies(doc: Document): string[] {
    const families = new Set<string>();
    const add = (raw: string | undefined) => {
        if (!raw) return;
        const name = raw.trim().replace(/^["']|["']$/g, '');
        if (name) families.add(name);
    };
    try {
        const set = (doc as Document & { fonts?: Iterable<FontFace> }).fonts;
        // FontFaceSet is iterable and includes CSS-connected faces.
        if (set) for (const f of Array.from(set)) add(f.family);
    } catch { /* not iterable in this engine; fall through to the sheet walk */ }
    try {
        for (const sheet of Array.from(doc.styleSheets)) {
            let rules: CSSRuleList;
            try { rules = (sheet as CSSStyleSheet).cssRules; } catch { continue; }
            for (const rule of Array.from(rules)) {
                if (rule.type === CSSRule.FONT_FACE_RULE) {
                    add((rule as CSSFontFaceRule).style.getPropertyValue('font-family'));
                }
            }
        }
    } catch { /* best effort */ }
    return Array.from(families);
}

/* -------------------------------------------------------------- rasterize */

export interface RasterResult {
    blob: Blob;
    width: number;
    height: number;
    /** True when the image is a flat field of one colour — nothing rendered. */
    blank: boolean;
    /** Fraction of sampled pixels differing from the modal colour. Logged, and
     *  the number to look at when calibrating the blank threshold. */
    diffRatio: number;
}

/**
 * Fraction of sampled pixels below which an image counts as blank.
 *
 * Calibrate against real captures, never by reasoning: the shape that decides
 * this is a bordered Card on a matching background, where the only non-modal
 * pixels are a 1px hairline around the perimeter. At 256x96 sampled every 4th
 * pixel that is roughly (2*64 + 2*24)/6144 ~ 2.8% — an order of magnitude above
 * this, which is the margin we want.
 */
const BLANK_DIFF_RATIO = 0.002;

/**
 * Reads the canvas back and decides whether anything actually rendered.
 *
 * Sampled at full resolution rather than by downscaling first. A 1px
 * `#e5e7eb`-on-white border survives at full res but averages away under a 10x
 * downscale, and a bordered Card on a white background is by far the most
 * likely false blank in a component palette.
 *
 * Throws are the caller's problem to classify: a SecurityError here means a
 * tainted canvas, which is a capture failure, not a blank image.
 */
export function analyzeCanvas(c: HTMLCanvasElement): { blank: boolean; diffRatio: number } {
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { blank: true, diffRatio: 0 };
    const W = c.width;
    const H = c.height;
    if (!W || !H) return { blank: true, diffRatio: 0 };
    const data = ctx.getImageData(0, 0, W, H).data;
    const px = (x: number, y: number) => {
        const i = (y * W + x) * 4;
        return [data[i], data[i + 1], data[i + 2], data[i + 3]] as const;
    };
    // Modal colour from the four corners: whatever at least two of them agree
    // on is the background. A component that fills its slot edge to edge has no
    // background to find, but it also has plenty of variation, so it is never
    // at risk of reading blank.
    const corners = [px(0, 0), px(W - 1, 0), px(0, H - 1), px(W - 1, H - 1)];
    const keyOf = (p: readonly number[]) => p.join(',');
    const tally = new Map<string, number>();
    for (const c0 of corners) tally.set(keyOf(c0), (tally.get(keyOf(c0)) ?? 0) + 1);
    let modal = corners[0];
    let best = 0;
    for (const c0 of corners) {
        const n = tally.get(keyOf(c0)) ?? 0;
        if (n > best) { best = n; modal = c0; }
    }
    // Step 4 in both axes: ~6100 samples at 256x96 @2x, ~1ms, and fine enough
    // to catch a hairline.
    let diff = 0;
    let total = 0;
    for (let y = 0; y < H; y += 4) {
        for (let x = 0; x < W; x += 4) {
            const p = px(x, y);
            total++;
            const d =
                Math.abs(p[0] - modal[0]) + Math.abs(p[1] - modal[1]) +
                Math.abs(p[2] - modal[2]) + Math.abs(p[3] - modal[3]);
            // 12 across four channels tolerates subpixel AA and PNG rounding
            // without tolerating a real (if faint) border.
            if (d > 12) diff++;
        }
    }
    const diffRatio = total ? diff / total : 0;
    return { blank: diffRatio < BLANK_DIFF_RATIO, diffRatio };
}

/**
 * Rasterizes the preview frame's body into a PNG blob at the tile's slot size.
 *
 * `body` rather than `#frame-root`: the component is placed by a transform on
 * #frame-root inside a slot-sized, overflow-hidden body, so body is what
 * carries the framing. Capturing #frame-root would capture the component's
 * natural bounds and lose the centering and the clip.
 */
export async function rasterizeFrame(args: {
    body: HTMLElement;
    width: number;
    height: number;
    pixelRatio: number;
    fontEmbedCSS: string;
}): Promise<RasterResult> {
    const { body, width, height, pixelRatio, fontEmbedCSS } = args;
    const canvas = await toCanvas(body, {
        width,
        height,
        canvasWidth: width,
        canvasHeight: height,
        pixelRatio,
        // Primed once per rig. An empty string is the honest "no webfonts" value
        // and short-circuits the library's font path — see primeFontEmbedCss.
        fontEmbedCSS,
        // Keeps the module-level data-URL cache hot across all N captures, which
        // is most of why the second component is faster than the first.
        cacheBust: false,
        // 512x192 at 2x can never approach the 16k canvas cap; skip the check.
        skipAutoScale: true,
        // A failed cross-origin image leaves a hole rather than aborting.
        imagePlaceholder: TRANSPARENT_1PX,
        // Deliberately unset:
        // - `backgroundColor`: keep PNG transparent so the tile chrome paints the DS background.
        // - `skipFonts`: cloned SVG <img> has no access to parent fonts; skipping breaks webfonts.
        // - `includeStyleProperties`: cached at module scope by html-to-image once passed.
    });

    const analysis = analyzeCanvas(canvas);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('canvas.toBlob returned null');
    return { blob, width: canvas.width, height: canvas.height, ...analysis };
}
