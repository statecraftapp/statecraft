// Inert shim for Next.js's `next/link`.
//
// The Statecraft canvas redirects bare-specifier `import "next/link"` to
// this file via the importmap in `index.html` / `canvas.html`. Design-
// system components that import `<Link>` from Next then render through
// the shim instead of pulling in the real Next.js runtime (which only
// works inside a `next dev` / `next build` app and would not function
// in a sandboxed preview anyway).
//
// Behaviour: render a plain `<a>`. Strip Next-specific props (`replace`,
// `scroll`, `prefetch`, `locale`, `legacyBehavior`, `passHref`) before
// forwarding so React doesn't warn about unknown DOM attributes. The
// canvas wraps every preview in a click-trap layer, so the `<a>` won't
// navigate the host — clicks land on the editor's selection logic.
//
// The shim file lives in `public/canvas-shims/` so it ships to disk and
// is served as a static asset on both the editor and canvas origins; the importmap
// entries are path-absolute (`/canvas-shims/next-link.js`) so each page
// resolves to its own origin.
//
// Don't add TypeScript / JSX here — this file is shipped verbatim to the
// browser, no build step in between.

import * as React from 'react';

const NEXT_LINK_OWN_PROPS = new Set([
  'href',
  'as',
  'replace',
  'scroll',
  'prefetch',
  'locale',
  'legacyBehavior',
  'passHref',
  'shallow',
]);

function Link(props) {
  const { href, as, children } = props;
  const passthrough = {};
  for (const key of Object.keys(props)) {
    if (key === 'children') continue;
    if (NEXT_LINK_OWN_PROPS.has(key)) continue;
    passthrough[key] = props[key];
  }
  const stringHref =
    typeof href === 'string' ? href : (href && href.pathname) || '#';
  return React.createElement(
    'a',
    Object.assign({}, passthrough, { href: as || stringHref }),
    children,
  );
}

export default Link;
export { Link };
