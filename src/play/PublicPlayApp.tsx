import { BackendProvider } from '../../server/runtime/react';
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { backendClient } from '../lib/backend';
import { MissingBackendConfig } from '../components/MissingBackendConfig';
import { DesignSystemProvider } from '../store/DesignSystemContext';
import { PublicPlayRoute } from './PublicPlayRoute';
import { Stack, Text } from '../ui';

function PublicPlayHome() {
  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Text tone="secondary" align="center">
        This is the Statecraft preview host. Previews open via a link of the
        form <code>/p/&lt;shareSlug&gt;/s/&lt;stateId&gt;</code>.
      </Text>
    </Stack>
  );
}

const rootRoute = createRootRoute();

const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: PublicPlayHome,
});

// `$shareSlug` is a high-entropy opaque identifier minted at project
// creation; it is deliberately distinct from the Backend `projects._id` the
// editor URL exposes, so a screenshot of the editor URL bar cannot be
// repurposed into a play URL. See `backend/play.ts` for the resolution path.
const playRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/p/$shareSlug/s/$stateId',
  component: PublicPlayRoute,
});

// No `declare module`, because `src/router.tsx` already registers a router
// and the two routers cannot both claim the global `Register` slot. This
// route tree uses `strict: false` params so it needs no registration.
const router = createRouter({
  routeTree: rootRoute.addChildren([homeRoute, playRoute]),
});

export function PublicPlayApp() {
  if (!backendClient) return <MissingBackendConfig />;
  return (
    <BackendProvider client={backendClient}>
      <DesignSystemProvider>
        <RouterProvider router={router} />
      </DesignSystemProvider>
    </BackendProvider>
  );
}
