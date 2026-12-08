// Inert shim for Next.js's `next/navigation` (App Router).
//
// The Statecraft canvas redirects bare-specifier `import "next/navigation"`
// to this file via the importmap in `index.html` / `canvas.html`. Hooks
// return the minimum-viable "no current route" values; route mutators
// resolve to no-ops; `redirect` / `notFound` / `permanentRedirect` throw
// a clear error rather than the magic sentinel the real Next.js
// implementation uses (which only works inside Next's render loop).
//
// Don't add TypeScript / JSX here — this file is shipped verbatim to the
// browser, no build step in between. Companion files:
//
//   `./next-link.js`   — App-Router `<Link>` shim
//   `./next-router.js` — Pages-Router `useRouter` shim (different shape)

const INERT_QUERY = Object.freeze({});

const INERT_ROUTER = Object.freeze({
  push: () => Promise.resolve(true),
  replace: () => Promise.resolve(true),
  back: () => {},
  forward: () => {},
  refresh: () => {},
  prefetch: () => Promise.resolve(),
});

export function useRouter() {
  return INERT_ROUTER;
}

export function usePathname() {
  return '/';
}

export function useSearchParams() {
  return new URLSearchParams();
}

export function useParams() {
  return INERT_QUERY;
}

export function useSelectedLayoutSegment() {
  return null;
}

export function useSelectedLayoutSegments() {
  return [];
}

export function useServerInsertedHTML() {
  // Used by Next App Router for inserting `<style>` etc. into the SSR
  // stream. In the canvas there's no stream — silently drop the callback.
  return undefined;
}

export function redirect(url) {
  throw new Error(
    'next/navigation.redirect("' +
      String(url) +
      '") was called inside a Statecraft preview. The preview is sandboxed and does not navigate.',
  );
}

export function permanentRedirect(url) {
  throw new Error(
    'next/navigation.permanentRedirect("' +
      String(url) +
      '") was called inside a Statecraft preview. The preview is sandboxed and does not navigate.',
  );
}

export function notFound() {
  throw new Error(
    'next/navigation.notFound() was called inside a Statecraft preview. The preview is sandboxed and cannot render the not-found UI.',
  );
}

// Next 14+ exports a `RedirectType` enum some libraries reference. Inert
// constant copy matches the real shape closely enough for type-checking
// consumers; the values are never compared at runtime by the canvas.
export const RedirectType = Object.freeze({
  push: 'push',
  replace: 'replace',
});
