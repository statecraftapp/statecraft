/**
 * Let a design system resolve a relative URL inside a state frame.
 *
 * Every state frame is an `about:srcdoc` document, which has an **opaque
 * origin** — so `window.location.origin` is the *string* `"null"`, and the very
 * ordinary
 *
 * ```js
 * new URL(href, window.location.origin)
 * ```
 *
 * throws `TypeError: Invalid base URL`. Khan Academy's Wonder Blocks does
 * exactly this in `link-core.tsx` on every render, so the frame died on the
 * first `<Link>` — which is to say on essentially every screen (issue #299).
 *
 * This is the same class as `historyGuard`: a property of our render
 * environment rather than of any one library. A design system reading
 * `location.origin` to resolve a relative href is doing something that works in
 * every real browser context and fails only in ours.
 *
 * **The obvious fix is not available, and that was measured rather than
 * assumed.** Issue #299 proposed giving the frame a usable `location.origin`.
 * `Location`'s members are `[LegacyUnforgeable]` — own, non-configurable
 * properties — so in a real `about:srcdoc` frame both
 * `Object.defineProperty(window.location, 'origin', …)` and
 * `Object.defineProperty(window, 'location', …)` throw
 * `TypeError: Cannot redefine property`. `check-opaque-origin-guard.mjs` pins
 * that, so if a browser ever relaxes it we find out rather than carrying a
 * workaround forever.
 *
 * So the base is repaired at the point of use instead. `window.URL` is an
 * ordinary writable property, and a `URL` subclass keeps `instanceof URL`,
 * `URL.createObjectURL` and every other static intact.
 *
 * `document.baseURI` is the substitute because a srcdoc document inherits its
 * base URL from the parent, so inside a frame it is the editor's own absolute
 * URL. Verified in a real frame, not inferred.
 *
 * **Narrow on purpose.** Only a base that is unusable *because of this
 * environment* is replaced — the string `"null"` from `location.origin`, and
 * `"about:srcdoc"` from `location.href`. A base of `undefined` or `null` is
 * left alone, because `new URL('/a', null)` is a caller error everywhere and
 * silently making it work would hide a real bug. The test therefore reads the
 * value before converting it: `String(null)` is the string `"null"`, which is
 * the one value this guard exists to catch, so converting first makes a
 * caller's bug indistinguishable from ours. What this cannot repair is string
 * concatenation (`location.origin + '/api'` is `"null/api"` before any of our
 * code sees it); nothing can, given `origin` is unforgeable.
 *
 * The principled alternative is the same one `historyGuard` names: serve frames
 * from a real same-origin URL, which would retire both guards and the WebKit
 * module-base workarounds. That is a much larger change.
 *
 * Injected inside <head>, before the bundle is imported. Both the React
 * (`buildFrameSrcdoc`) and Vue (`buildVueFrameSrcdoc`) builders embed it
 * verbatim — it patches a browser global, so it is framework-agnostic.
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
