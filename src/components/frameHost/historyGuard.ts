/**
 * Let a design system's own router survive being loaded in a state frame.
 *
 * Every state frame is an `about:srcdoc` document, and `history.pushState` /
 * `history.replaceState` throw `SecurityError` there for ANY page — the
 * document's URL is `about:srcdoc`, which can never be same-origin with the
 * state object's URL. That is a property of our render environment, not of any
 * one library: `createWebHistory` / `createWebHashHistory` (vue-router),
 * `createBrowserHistory` / `createHashHistory` (React Router), and every
 * router built on the History API call one of the two while being constructed.
 *
 * Issue #257: a brownfield app routinely builds its router in a MODULE BODY
 * (`src/router/index.ts` doing `createRouter({ history: createWebHashHistory() })`),
 * and a bundle evaluates its whole module graph on import. So the throw lands
 * at bundle LOAD, before a single component renders, and takes the entire
 * design system down with it — reached transitively through a store barrel, so
 * excluding the components that look guilty does not clear it.
 * `youlaitech/vue3-element-admin` is the worked example.
 *
 * Swallowing is safe here because Statecraft navigates by its own transitions,
 * never by frame history: nothing in a frame reads back what a router wrote to
 * the URL. Only `SecurityError` is swallowed — anything else the browser
 * objects to is a real bug and still throws.
 *
 * The principled alternative is to stop serving frames from `about:srcdoc` and
 * give them a real same-origin URL, which would also retire the WebKit
 * module-base workarounds in `buildVueFrameSrcdoc` / `buildReactFrameSrcdoc`.
 * That is a much larger change across every frame host, Play and previews.
 *
 * Injected inside <head>, before the bundle is imported. Both the React
 * (`buildFrameSrcdoc`) and Vue (`buildVueFrameSrcdoc`) builders embed it
 * verbatim — it patches a browser global, so it is framework-agnostic.
 */
export const HISTORY_SECURITY_ERROR_GUARD = `<script>(() => {
    const h = window.history;
    if (!h) return;
    const guard = (name) => {
        const orig = h[name];
        if (typeof orig !== 'function') return;
        const bound = orig.bind(h);
        // An own property on the instance shadows History.prototype, so the
        // prototype itself is left alone. Rest args, not a fixed (state,
        // title, url) signature: naming three parameters means a call with
        // fewer always forwards undefined for the rest, so a bare
        // history.replaceState() — a TypeError in every browser — became a
        // valid no-op URL change instead. Caught by check-history-guard.
        h[name] = function (...args) {
            try {
                return bound(...args);
            } catch (err) {
                if (err && err.name === 'SecurityError') return;
                throw err;
            }
        };
    };
    guard('pushState');
    guard('replaceState');
})();</script>`;
