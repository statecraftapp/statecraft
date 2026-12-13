/**
 * Routing-isolation wrapper for the canvas.
 *
 * Design-system components frequently call into a routing library at render
 * time (`react-router-dom`'s `<Link>`, `wouter`'s `<Link>`, …). Those
 * primitives call `useContext(NavigationContext)` and crash when no
 * provider is mounted above them. A DS component must never navigate the
 * host editor, but it does need to render, so the canvas mounts a no-op
 * provider per routing library: a `MemoryRouter` for react-router, an
 * in-memory `<Router>` for wouter, and so on.
 *
 * For a wrapper's provider context to reach the DS bundle's consumer
 * components, both sides must resolve the routing package to the same
 * module instance. We get that by:
 *   1. Pinning the package in the page's `<script type="importmap">`
 *      (`index.html` / `canvas.html`, from `pageImportmapEntries` in
 *      vite.vendor-modules.ts) so bare imports resolve to the pinned copy
 *      served under /vendor/.
 *   2. Adding the same specifier to the daemon's `REACT_IDENTITY_EXTERNALS`
 *      so live-built bundles emit a bare `import "<pkg>"` instead of inlining
 *      a private copy.
 *   3. Externalising it in `vite.config.ts`'s `REACT_URL_MAP` so the editor's
 *      own static imports land at the same /vendor/ URL, giving one browser
 *      module cache entry and one context instance.
 *
 * The `@tanstack/react-router` case is more delicate because the editor
 * chrome uses it locally (via Vite bundling). The importmap + daemon
 * baseline still help DS bundles externalise it cleanly, but we do not ship
 * a `<RouterProvider>` wrapper here, because a wrapper using the
 * editor-bundled tanstack would not share module identity with the DS
 * bundle's tanstack from /vendor/. Tanstack-using DSes either declare their
 * provider via the DS YAML `providers:` list or via a `frame` component on
 * the bundle.
 *
 * Next.js (`next/link`, `next/navigation`, `next/router`) is handled
 * differently. Next exposes no provider that a Storybook-style wrapper
 * could mount, so the canvas redirects the bare specifiers to inert shim
 * modules hosted at `public/canvas-shims/next-*.js`. The
 * importmap entries in `index.html` / `canvas.html` point at those
 * shims, so a DS bundle that imports `next/link` etc. lands in our
 * stand-in instead of crashing. No wrapper needed at this level.
 */
import * as React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { Router as WouterRouter } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

// One in-memory wouter location hook per page-load. `wouter`'s `Router`
// reads from the hook on every render; a stable hook avoids surprising
// re-renders when the DS calls into `useLocation()` and friends.
const wouterMemoryHook = memoryLocation({ path: '/' }).hook;

interface Props {
    children: React.ReactNode;
}

/**
 * Mounts inert providers for every routing library the canvas knows about.
 * Each provider only intercepts its own library's hooks, so wrapping order
 * does not matter and the nesting here is alphabetical for readability.
 */
export function CanvasRouterIsolation({ children }: Props): React.ReactElement {
    return (
        <MemoryRouter>
            <WouterRouter hook={wouterMemoryHook}>{children}</WouterRouter>
        </MemoryRouter>
    );
}
