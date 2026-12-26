/**
 * Placement, centering, and background-sampling helpers shared by the live
 * preview (`PaletteTilePreview.tsx`) and the offscreen capture rig
 * (`paletteCaptureRig.tsx`) so captured PNGs match the live preview.
 */

// How an oversized component fits into the preview slot:
// - 'clip': center and clip overflow (used by small palette tiles).
// - 'scale': lay out at natural size and transform-scale down to fit (used by detail hero).
export type PreviewFit = 'clip' | 'scale';

// Position #frame-root out of flow via transform (see `placeFrameRoot`).
// Avoid `display:grid; place-items:center` on html/body (WebKit partially paints
// grid root layers and drops body's 100% sizing). Keep `height:auto` instead of
// `max-content` (Safari measures `height:max-content` as 0 through
// `display:contents` wrappers like ThemeProvider, stalling the `!w || !h` guard).
const PALETTE_CENTER_STYLE_ID = 'sc-palette-center';
const PALETTE_FRAME_CSS =
    'html,body{height:100%!important;width:100%!important;margin:0!important;' +
    'display:block!important;overflow:hidden!important;}' +
    'body{position:relative!important;}' +
    '#frame-root{position:absolute!important;top:0!important;left:0!important;' +
    'height:auto!important;transform-origin:top left!important;}' +
    '#frame-root>*{width:auto!important;height:auto!important;}';
// Clip mode caps width to the slot so wide components reflow instead of slicing
// horizontally. Scale mode keeps natural width and shrinks via transform.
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
 * Measures `#frame-root` natural size and positions it with a transform.
 * - `scale`: shrinks to fit the slot and clamps offsets at 0.
 * - `clip`: centers at scale 1, allowing negative offsets so overflow clips evenly.
 *
 * `offsetWidth`/`offsetHeight` ignore transforms, so repeated calls are stable.
 * Returns `{ w: 0, h: 0 }` when not painted yet.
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
 * Reads the rendered iframe's opaque background color, or null if transparent.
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
 * Places `#frame-root` repeatedly until its non-zero size holds steady for
 * `settleFrames` ticks (up to `capFrames`), avoiding premature placement of
 * late-painting design systems.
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
     * Frame scheduler. Defaults to `requestAnimationFrame`. Off-screen
     * cross-origin subframes (`canvas.html?surface=capture`) have rAF throttled
     * to 0 fps in WebKit, so they pass a 16ms timer instead.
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
        // Consecutive ticks with an unchanged size; resets on any resize.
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
            // 0x0 means not painted yet.
            const settled = last.w > 0 && last.h > 0 && steady >= settleFrames;
            if (settled) { resolve({ ...last, timedOut: false }); return; }
            if (++tries >= capFrames) { resolve({ ...last, timedOut: true }); return; }
            schedule(step);
        };
        schedule(step);
    });
}
