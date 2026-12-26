/**
 * Swallows `SecurityError` from `history.pushState` / `history.replaceState`
 * inside `about:srcdoc` state frames.
 *
 * Routers built on the History API (vue-router, React Router, etc.) often run
 * at module-load time and throw `SecurityError` because `about:srcdoc` cannot
 * be same-origin with any target URL. Statecraft navigates via transitions
 * rather than frame history, so swallowing `SecurityError` is safe; other
 * errors still throw. Injected in `<head>` before bundle import for both React
 * (`buildFrameSrcdoc`) and Vue (`buildVueFrameSrcdoc`).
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
