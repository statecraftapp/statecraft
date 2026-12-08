// Node-side inert shims for Next.js framework primitives, used by the
// headless render harness (`renderHarness.ts`).
//
// These mirror the browser canvas shims in `public/canvas-shims/next-*.js`
// (pinned for the canvas via `src/adapters/hostPeers.ts`). The Rust bundler
// externalizes `next/link` / `next/navigation` / `next/router`
// (`daemon/core/src/importer/bundler.rs` baseline externals), so a published
// DS bundle emits bare imports of them. On the canvas those resolve through
// the importmap to the static shims; the worker's render check has no
// importmap, so without these stubs `requireShim` would fall through to
// `cjsRequire('next/link')`, throw (the worker has no `next` installed), and
// taint EVERY component as `bundle_load_failed` from one shared cause —
// falsely failing every Next.js-based design system.
//
// Keep these behaviourally aligned with `public/canvas-shims/next-*.js`: the
// render check should reproduce what the canvas does, not diverge from it.
//
// Authored against the worker's own React instance (passed in) so element
// identity / context lookups match what `renderHarness` wraps each render in.

import type * as ReactNS from 'react';

type ReactModule = typeof ReactNS;

const INERT_QUERY = Object.freeze({});

function noop(): void {}

// --- next/link ------------------------------------------------------------
// Renders a plain <a>, stripping Next-specific props. Mirrors next-link.js.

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

function makeNextLink(React: ReactModule) {
  function Link(props: Record<string, unknown>) {
    const { href, as, children } = props as {
      href?: unknown;
      as?: string;
      children?: unknown;
    };
    const passthrough: Record<string, unknown> = {};
    for (const key of Object.keys(props)) {
      if (key === 'children') continue;
      if (NEXT_LINK_OWN_PROPS.has(key)) continue;
      passthrough[key] = props[key];
    }
    const stringHref =
      typeof href === 'string'
        ? href
        : (href && (href as { pathname?: string }).pathname) || '#';
    return React.createElement(
      'a',
      Object.assign({}, passthrough, { href: as || stringHref }),
      children as ReactNS.ReactNode,
    );
  }
  // CJS-shaped module: default + named, plus `__esModule` so the bundle's
  // interop helper picks `.default` correctly.
  return { __esModule: true, default: Link, Link };
}

// --- next/navigation (App Router) -----------------------------------------
// Inert hooks; route mutators are no-ops; redirect/notFound throw clearly.
// Mirrors next-navigation.js.

function makeNextNavigation() {
  const INERT_ROUTER = Object.freeze({
    push: () => Promise.resolve(true),
    replace: () => Promise.resolve(true),
    back: noop,
    forward: noop,
    refresh: noop,
    prefetch: () => Promise.resolve(),
  });
  const sandboxThrow = (label: string) => () => {
    throw new Error(
      `next/navigation.${label} was called inside a Statecraft preview. ` +
        'The preview is sandboxed and does not navigate.',
    );
  };
  return {
    __esModule: true,
    useRouter: () => INERT_ROUTER,
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => INERT_QUERY,
    useSelectedLayoutSegment: () => null,
    useSelectedLayoutSegments: () => [],
    useServerInsertedHTML: () => undefined,
    redirect: sandboxThrow('redirect'),
    permanentRedirect: sandboxThrow('permanentRedirect'),
    notFound: sandboxThrow('notFound'),
    RedirectType: Object.freeze({ push: 'push', replace: 'replace' }),
  };
}

// --- next/router (legacy Pages Router) ------------------------------------
// Different shape from App Router. Mirrors next-router.js.

function makeNextRouter(React: ReactModule) {
  const INERT_EVENTS = Object.freeze({ on: noop, off: noop, emit: noop });
  const INERT_ROUTER = Object.freeze({
    pathname: '/',
    route: '/',
    asPath: '/',
    basePath: '',
    query: INERT_QUERY,
    isReady: true,
    isFallback: false,
    isPreview: false,
    isLocaleDomain: false,
    locale: undefined,
    locales: undefined,
    defaultLocale: undefined,
    domainLocales: undefined,
    push: () => Promise.resolve(true),
    replace: () => Promise.resolve(true),
    back: noop,
    forward: noop,
    reload: noop,
    prefetch: () => Promise.resolve(),
    beforePopState: noop,
    events: INERT_EVENTS,
  });
  function withRouter(Component: ReactNS.ComponentType<Record<string, unknown>>) {
    return function WithRouterShim(props: Record<string, unknown>) {
      return React.createElement(
        Component,
        Object.assign({}, props, { router: INERT_ROUTER }),
      );
    };
  }
  return {
    __esModule: true,
    default: INERT_ROUTER,
    useRouter: () => INERT_ROUTER,
    withRouter,
  };
}

/**
 * Resolve a Next.js framework specifier to its inert worker shim, or
 * `undefined` if the specifier isn't one we shim. Mirrors the `next/*`
 * entries in `src/adapters/hostPeers.ts` (`buildImportmapEntries`).
 */
export function resolveNextShim(id: string, React: ReactModule): unknown {
  switch (id) {
    case 'next/link':
      return makeNextLink(React);
    case 'next/navigation':
      return makeNextNavigation();
    case 'next/router':
      return makeNextRouter(React);
    default:
      return undefined;
  }
}
