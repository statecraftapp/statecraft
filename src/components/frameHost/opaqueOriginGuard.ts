/**
 * Allows relative URL resolution inside `about:srcdoc` state frames.
 *
 * `about:srcdoc` documents have an opaque origin (`window.location.origin === "null"`),
 * so `new URL(href, window.location.origin)` throws `TypeError: Invalid base URL`.
 * Because `Location` properties are `[LegacyUnforgeable]` (pinned by
 * `scripts/check-opaque-origin-guard.mjs`), we subclass `window.URL` instead and
 * substitute `document.baseURI` (inherited from the isolated `canvas.` parent)
 * only when the base is `"null"` or `"about:srcdoc"`. Actual `null`/`undefined`
 * bases are left untouched so genuine caller bugs still throw.
 *
 * Injected into `<head>` before the design-system bundle loads by both
 * `buildFrameSrcdoc` and `buildVueFrameSrcdoc`.
 */
export const OPAQUE_ORIGIN_URL_GUARD = `<script>(() => {
    const Native = window.URL;
    if (typeof Native !== 'function') return;
    // A srcdoc document's base URL is the parent's, so this is a real absolute
    // URL. Read lazily: <base> could in principle be set after this runs.
    const usableBase = () => {
        const b = document.baseURI;
        return b && b !== 'about:srcdoc' && b !== 'null' ? b : undefined;
    };
    // Take the value, not its string form: String(null) is 'null', which would
    // make a caller's null base look like an opaque origin.
    const isOpaque = (b) => {
        if (b === null || b === undefined) return false;
        const s = String(b);
        return s === 'null' || s === 'about:srcdoc';
    };
    class PatchedURL extends Native {
        constructor(url, base) {
            // Two arities, not one with a default: passing an explicit
            // undefined is the same as omitting it for URL, but keeping them
            // apart means a future base-less form cannot be broken by this.
            if (arguments.length < 2) {
                super(url);
                return;
            }
            super(url, isOpaque(base) ? (usableBase() || base) : base);
        }
    }
    // Statics (createObjectURL, revokeObjectURL, canParse, parse) come through
    // the class's prototype chain; this keeps direct property reads working on
    // engines that expose them as own properties.
    Object.setPrototypeOf(PatchedURL, Native);
    window.URL = PatchedURL;
})();</script>`;
