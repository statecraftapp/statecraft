/**
 * Rasterizes a booted preview iframe into a PNG using `html-to-image`.
 * Because `html-to-image` renders a cloned DOM inside an isolated SVG
 * `<foreignObject>`, all required fonts and styles must be inlined into the clone.
 */

import { toCanvas, getFontEmbedCSS } from 'html-to-image';

/** 1x1 transparent PNG fallback so a failed cross-origin image doesn't abort capture. */
const TRANSPARENT_1PX =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

/* ------------------------------------------------------------------ fonts */

/**
 * Drops `@font-face` blocks whose `unicode-range` excludes U+0041 (Latin "A").
 * Google Fonts splits each weight into multiple unicode-range subsets; omitting
 * non-Latin subsets avoids embedding hundreds of KB per component SVG.
 * Faces without `unicode-range` are always kept.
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
    if (!m) return true;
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
 * Builds inlined `@font-face` CSS once per capture session for `fontEmbedCSS`.
 *
 * 1. Call `getFontEmbedCSS(root)` (discarded) so `html-to-image` fetches
 *    cross-origin `<link>` stylesheets and inserts inlined rules into the frame.
 * 2. Collect declared font families from `doc.fonts` and `doc.styleSheets`.
 * 3. Run `getFontEmbedCSS` on a single probe node listing all families in its
 *    inline `font-family` (not child nodes, since `getUsedFonts()` checks
 *    `child instanceof HTMLElement`, which is false across iframe realms).
 *
 * Returns `''` when no webfonts exist so `html-to-image` skips per-capture discovery.
 */
export async function primeFontEmbedCss(doc: Document, root: HTMLElement): Promise<string> {
    const opts = { preferredFontFormat: 'woff2' as const, cacheBust: false };
    try {
        // Pass 1: trigger stylesheet inlining side effect.
        await getFontEmbedCSS(root, opts);
    } catch {
        /* ignore frames with no readable stylesheets */
    }

    const families = collectDeclaredFamilies(doc);
    if (families.length === 0) return '';

    // Pass 3: single probe node naming every declared family.
    const probe = doc.createElement('div');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;left:-99999px;top:0;width:0;height:0;overflow:hidden;';
    // Quote family names so multi-word names like "JetBrains Mono" match.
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
        if (set) for (const f of Array.from(set)) add(f.family);
    } catch { /* fall through to stylesheet walk */ }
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
    /** True when the image is a single flat color (nothing rendered). */
    blank: boolean;
    /** Fraction of sampled pixels differing from the modal corner color. */
    diffRatio: number;
}

/**
 * Fraction of sampled pixels below which an image is considered blank.
 * A 1px bordered Card on a matching background at 256x96 (step 4) has
 * ~2.8% non-modal pixels, well above this threshold.
 */
const BLANK_DIFF_RATIO = 0.002;

/**
 * Samples the canvas at full resolution to detect blank captures (downscaling
 * averages away faint 1px borders). Throws `SecurityError` if tainted; callers
 * handle that as a capture failure.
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
    // Modal background color from the four corners.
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
    // Step 4 in both axes: ~6100 samples at 256x96 @2x, fine enough for 1px borders.
    let diff = 0;
    let total = 0;
    for (let y = 0; y < H; y += 4) {
        for (let x = 0; x < W; x += 4) {
            const p = px(x, y);
            total++;
            const d =
                Math.abs(p[0] - modal[0]) + Math.abs(p[1] - modal[1]) +
                Math.abs(p[2] - modal[2]) + Math.abs(p[3] - modal[3]);
            // Threshold 12 across RGBA tolerates antialiasing/rounding while catching faint borders.
            if (d > 12) diff++;
        }
    }
    const diffRatio = total ? diff / total : 0;
    return { blank: diffRatio < BLANK_DIFF_RATIO, diffRatio };
}

/**
 * Rasterizes the preview frame's `body` into a PNG blob at the tile's slot size.
 * Captures `body` (not `#frame-root`) to preserve the slot's overflow clip and
 * centering transform.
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
        // Empty string short-circuits html-to-image's per-capture font discovery.
        fontEmbedCSS,
        // Keep html-to-image's module-level data-URL cache hot across captures.
        cacheBust: false,
        // 512x192 at 2x is well below the 16k canvas cap.
        skipAutoScale: true,
        // Fallback for failed cross-origin images.
        imagePlaceholder: TRANSPARENT_1PX,
        // Left unset:
        // - `backgroundColor`: keep PNG transparent so the tile chrome paints the DS background.
        // - `skipFonts`: cloned SVG <img> has no access to parent fonts; skipping breaks webfonts.
        // - `includeStyleProperties`: cached at module scope by html-to-image once passed.
    });

    const analysis = analyzeCanvas(canvas);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('canvas.toBlob returned null');
    return { blob, width: canvas.width, height: canvas.height, ...analysis };
}
