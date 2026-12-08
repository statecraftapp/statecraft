/**
 * Make `customElements.define` idempotent for the iframe's lifetime.
 *
 * Web-Components-using DSes (Affine's `lit-react-portal`, any Lit-based
 * library) call `customElements.define('foo', ...)` at module top level.
 * When the resolver re-imports the same bundle bytes via a fresh blob
 * URL — which happens on state JSX edits, scope changes, or any path
 * that regenerates the canvas ESM module — the second eval re-runs the
 * top-level statements, including `define`, which throws because the
 * name's already registered. The error surfaces as
 * "CustomElementRegistry has already been defined" and blocks the
 * bundle from loading at all (resolver short-circuits, the state
 * frame goes blank).
 *
 * Each iframe loads exactly one DS bundle, so silently skipping a
 * duplicate define is correct: the prior registration is the same
 * constructor, the runtime stays consistent. The "different
 * constructor for the same name" footgun this masks is theoretical
 * here because Statecraft's iframes are single-DS.
 *
 * Injected inside <head> before any user content. Module imports run
 * after the head is parsed, so the shim is in place before any
 * `define` call fires.
 *
 * Both React (`buildFrameSrcdoc`) and Vue (`buildVueFrameSrcdoc`)
 * iframe builders embed this verbatim — the shim is framework-agnostic
 * since it patches a browser global.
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
