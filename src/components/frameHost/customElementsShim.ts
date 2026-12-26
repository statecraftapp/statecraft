/**
 * Makes `customElements.define` idempotent for the iframe's lifetime.
 * Web-Components libraries (e.g. Lit) call `define()` at module top level; re-importing
 * a bundle via a fresh blob URL re-runs top-level code and throws, blanking the frame.
 * Skipping duplicates is safe because each iframe loads a single DS bundle.
 * Injected in `<head>` before module scripts by both React and Vue frame builders.
 */
export const CUSTOM_ELEMENTS_DEDUPE_SHIM = `<script>(() => {
    const ce = window.customElements;
    if (!ce) return;
    const orig = ce.define.bind(ce);
    ce.define = function (name, ctor, opts) {
        if (ce.get(name)) return;
        return orig(name, ctor, opts);
    };
})();</script>`;
