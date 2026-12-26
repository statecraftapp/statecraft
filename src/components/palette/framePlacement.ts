/**
 * Placement, centering and background-sampling primitives shared by every
 * preview surface that renders a design-system snippet into a fixed slot.
 *
 * Extracted verbatim from PaletteTilePreview.tsx so the live preview ghost and
 * the offscreen capture rig (paletteCaptureRig.tsx) share one implementation.
 * The two must agree: the rig's PNG is what the panel shows in place of the
 * live ghost, so any divergence in how #frame-root is measured or placed shows
 * up as a screenshot that doesn't match the component.
 */

// How an oversized component is fitted into the preview slot:
//   'clip'  — grid-center + clip overflow (the small palette tiles: a slice of
//             a big component reads fine at 256×96, and scaling to fit would
//             make it illegibly tiny).
//   'scale' — lay the component out at the slot width, then transform:scale it
//             down so its full height fits (the detail-page hero, where
//             clipping a tall form is the bug this addresses).
export type PreviewFit = 'clip' | 'scale';

// Relaxes base height pins before first paint; both fits position #frame-root
// out of flow via transform (see `placeFrameRoot`).
//
// Do not centre with `display:grid; place-items:center` on html/body: WebKit
// partially paints grid root layers and drops body's `width/height:100%`.
// Keep `height:auto` (not `max-content`): Safari measures `height:max-content`
// as 0 through `display:contents` wrappers (e.g. ThemeProvider), stalling the
// `!w || !h` guard below. `width:max-content` is unaffected and avoids wrapping.
const PALETTE_CENTER_STYLE_ID = 'sc-palette-center';
const PALETTE_FRAME_CSS =
    'html,body{height:100%!important;width:100%!important;margin:0!important;' +
    'display:block!important;overflow:hidden!important;}' +
    'body{position:relative!important;}' +
    '#frame-root{position:absolute!important;top:0!important;left:0!important;' +
    'height:auto!important;transform-origin:top left!important;}' +
    '#frame-root>*{width:auto!important;height:auto!important;}';
// Clip mode additionally caps the component at the slot width, so something wider
// than the tile re-flows into it (and is clipped vertically) instead of being
// sliced down the middle. Scale mode wants the natural width, since it shrinks
// to fit.
const PALETTE_CLIP_CSS =
    PALETTE_FRAME_CSS +
    '#frame-root{width:max-content!important;max-width:100%!important;}';
const PALETTE_SCALE_CSS =
    PALETTE_FRAME_CSS +
    '#frame-root{width:max-content!important;}';

export function injectPaletteCenterCss(doc: Document, fit: PreviewFit): void {
    try {
        const css = fit === 'scale' ? PALETTE_SCALE_CSS : PALETTE_CLIP_CSS;
        const existing = doc.getElementById(PALETTE_CENTER_STYLE_ID);
        if (existing) {
            if (existing.textContent !== css) existing.textContent = css;
            return;
        }
        const style = doc.createElement('style');
        style.id = PALETTE_CENTER_STYLE_ID;
        style.textContent = css;
        doc.head.appendChild(style);
    } catch {
        /* same-origin srcdoc */
    }
}

/**
 * One placement pass. Measures the component's natural size and places
 * #frame-root with a transform.
 *   scale — shrink it down so it always fits the slot (a tall form is scaled
 *           rather than clipped), and never push it off the top/left: it
 *           fits, so the offsets are clamped at 0.
 *   clip  — no scaling (k = 1); centre it and let anything oversized hang out
 *           of the slot on all four sides, which html/body's overflow:hidden
 *           then clips. Offsets go negative here, which is the centred clip.
 * #frame-root is sized to its content (width:max-content, height:auto), so
 * offsetWidth/Height give the component's natural size in both axes. They
 * ignore the transform, so re-reading after placing is stable and there is no
 * feedback loop.
 *
 * Returns the measured natural size; 0×0 means "not painted yet".
 */
export function placeFrameRoot(
    root: HTMLElement,
    slotW: number,
    slotH: number,
    fit: PreviewFit,
): { w: number; h: number } {
    const w = root.offsetWidth;
    const h = root.offsetHeight;
    if (!w || !h) return { w: 0, h: 0 };
    const k = fit === 'scale' ? Math.min(1, slotW / w, slotH / h) : 1;
    const rawX = (slotW - w * k) / 2;
    const rawY = (slotH - h * k) / 2;
    const tx = fit === 'scale' ? Math.max(0, rawX) : rawX;
    const ty = fit === 'scale' ? Math.max(0, rawY) : rawY;
    root.style.transformOrigin = 'top left';
    root.style.transform = `translate(${tx}px, ${ty}px) scale(${k})`;
    return { w, h };
}

/**
 * The design system's own frame background, read off the rendered iframe so a
 * preview matches a real state frame instead of a hard-coded white. Returns
 * null while the background is still transparent (not painted yet, or the DS
 * genuinely sets none).
 */
export function sampleFrameBackground(doc: Document, win: Window): string | null {
    const isOpaque = (c: string) =>
        !!c && c !== 'transparent' && !/rgba?\([^)]*,\s*0\s*\)$/.test(c);
    try {
        const bodyBg = win.getComputedStyle(doc.body).backgroundColor;
        const htmlBg = win.getComputedStyle(doc.documentElement).backgroundColor;
        if (isOpaque(bodyBg)) return bodyBg;
        if (isOpaque(htmlBg)) return htmlBg;
    } catch {
        /* same-origin srcdoc */
    }
    return null;
}

/**
 * Repeatedly places `#frame-root` until its non-zero size holds steady for
 * `settleFrames` consecutive ticks, bounded by `capFrames`. Waiting on steady
 * non-zero dimensions avoids parking late-painting design systems in the corner.
 */
export function awaitFrameSettled(args: {
    doc: Document;
    slotW: number;
    slotH: number;
    fit: PreviewFit;
    settleFrames?: number;
    capFrames?: number;
    cancelled?: () => boolean;
    /**
     * Frame scheduler. Defaults to `requestAnimationFrame` (for on-screen
     * frames). An off-screen cross-origin subframe (`canvas.html?surface=capture`)
     * has its `requestAnimationFrame` throttled to 0 fps in WebKit, so it
     * supplies a 16ms timer scheduler instead.
     */
    tick?: (cb: () => void) => void;
}): Promise<{ w: number; h: number; timedOut: boolean }> {
    const {
        doc,
        slotW,
        slotH,
        fit,
        settleFrames = 24,
        capFrames = 120,
        cancelled,
        tick: schedule = (cb: () => void) => { requestAnimationFrame(cb); },
    } = args;
    return new Promise((resolve) => {
        const root = doc.getElementById('frame-root');
        if (!root) {
            resolve({ w: 0, h: 0, timedOut: false });
            return;
        }
        // Consecutive frames the measurement has been unchanged for. Reset by
        // any new size (first paint, font settle, a snippet swap), so the tail
        // is counted from the last change rather than from the start.
        let steady = 0;
        let lastSize = '';
        let tries = 0;
        let last = { w: 0, h: 0 };
        const step = () => {
            if (cancelled?.()) {
                resolve({ ...last, timedOut: false });
                return;
            }
            last = placeFrameRoot(root, slotW, slotH, fit);
            const size = `${last.w}x${last.h}`;
            if (size === lastSize) steady++;
            else { lastSize = size; steady = 0; }
            // A zero measurement is never "settled" — it means not painted yet.
            const settled = last.w > 0 && last.h > 0 && steady >= settleFrames;
            if (settled) { resolve({ ...last, timedOut: false }); return; }
            if (++tries >= capFrames) { resolve({ ...last, timedOut: true }); return; }
            schedule(step);
        };
        schedule(step);
    });
}
