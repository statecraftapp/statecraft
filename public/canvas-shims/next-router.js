// Inert shim for Next.js's `next/router` (legacy Pages Router).
//
// The Statecraft canvas redirects bare-specifier `import "next/router"`
// to this file via the importmap in `index.html` / `canvas.html`. The
// Pages-Router `useRouter()` returns a different shape than the App-
// Router one in `./next-navigation.js` — older codebases still consume
// `router.pathname` / `router.query` / `router.events`, so we provide
// both. Don't add TypeScript / JSX here.
//
// Some libraries do `import Router from 'next/router'` and call
// `Router.events.on('routeChangeStart', cb)`. The default export below
// matches that singleton-with-events shape.

import * as React from 'react';

const INERT_QUERY = Object.freeze({});

function noop() {}

const INERT_EVENTS = Object.freeze({
  on: noop,
  off: noop,
  emit: noop,
});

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

export function useRouter() {
  return INERT_ROUTER;
}

export function withRouter(Component) {
  // `withRouter` is a HOC that injects the router as a prop. Wrap and
  // forward props with `router` set to the inert singleton.
  return function WithRouterShim(props) {
    return React.createElement(
      Component,
      Object.assign({}, props, { router: INERT_ROUTER }),
    );
  };
}

export default INERT_ROUTER;
