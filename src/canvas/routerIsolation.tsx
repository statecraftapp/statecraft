/**
 * Mounts inert routing providers (`MemoryRouter`, in-memory wouter `<Router>`)
 * so DS components calling router hooks render without navigating the host.
 *
 * Context sharing requires editor and DS bundle to resolve to the same module
 * instance via the page importmap (`/vendor/`), daemon
 * `REACT_IDENTITY_EXTERNALS`, and `vite.config.ts` `REACT_URL_MAP`.
 *
 * `@tanstack/react-router` is not wrapped here because the editor bundles its
 * own copy (DSes supply a provider via YAML `providers:` or a `frame`
 * component). Next.js (`next/link`, `next/navigation`, `next/router`) is
 * redirected to inert shims at `public/canvas-shims/next-*.js` via the importmap.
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
