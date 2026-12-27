import { lazy, Suspense, type ComponentType } from 'react';
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  redirect,
  useParams,
} from '@tanstack/react-router';
import { runtimeConfig } from './lib/runtimeConfig';
import { useQuery } from '../server/runtime/react';
import { api } from '../backend/_generated/api';
import type { Id } from '../backend/_generated/dataModel';
import { ProjectProvider } from './store/ProjectContext';
import { EditorChatRunProvider } from './store/EditorChatRunContext';
import { PresenceProvider } from './collab/PresenceContext';
import { useSyncWorkspaceDesignSystems } from './store/DesignSystemContext';
import { IndexRedirect } from './routes/IndexRedirect';
import { HomeRoute } from './routes/HomeRoute';
import { StartRoute } from './routes/StartRoute';
import { ProjectGate, ProjectRoute } from './routes/ProjectRoute';
import { TrashRoute } from './routes/TrashRoute';
import { PlayRoute } from './routes/PlayRoute';
import { NotFoundRoute } from './routes/NotFoundRoute';
import { NoWorkspaceAccess } from './components/NoWorkspaceAccess';
import { CanvasLoadingOverlay } from './components/CanvasLoadingOverlay';
import { isImportSource, type ImportSource } from './components/git/importSources';

function lazyRoute<K extends string>(
  loader: () => Promise<Record<K, ComponentType>>,
  exportName: K,
) {
  const LazyComp = lazy<ComponentType>(() =>
    loader().then((mod) => ({ default: mod[exportName] })),
  );
  return function LazyRouteWrapper() {
    return (
      <Suspense fallback={<CanvasLoadingOverlay label="Loading…" />}>
        <LazyComp />
      </Suspense>
    );
  };
}

const MembersRoute = lazyRoute(() => import('./routes/MembersRoute'), 'MembersRoute');
const SettingsRoute = lazyRoute(() => import('./routes/SettingsRoute'), 'SettingsRoute');
const AccountProfileRoute = lazyRoute(() => import('./routes/AccountProfileRoute'), 'AccountProfileRoute');
const AccountIntegrationsRoute = lazyRoute(() => import('./routes/AccountIntegrationsRoute'), 'AccountIntegrationsRoute');
const AccountDesktopRoute = lazyRoute(() => import('./routes/AccountDesktopRoute'), 'AccountDesktopRoute');
const ServerSetupRoute = lazyRoute(() => import('./routes/ServerSetupRoute'), 'ServerSetupRoute');
const GithubInstalledRoute = lazyRoute(() => import('./routes/GithubInstalledRoute'), 'GithubInstalledRoute');
const DesignSystemsRoute = lazyRoute(() => import('./routes/DesignSystemsRoute'), 'DesignSystemsRoute');
const DesignSystemDetailRoute = lazyRoute(() => import('./routes/DesignSystemDetailRoute'), 'DesignSystemDetailRoute');
const DesignSystemYamlRoute = lazyRoute(() => import('./routes/DesignSystemYamlRoute'), 'DesignSystemYamlRoute');
const ActivityRoute = lazyRoute(() => import('./routes/ActivityRoute'), 'ActivityRoute');
const JourneyImportRoute = lazyRoute(() => import('./routes/JourneyImportRoute'), 'JourneyImportRoute');
const JourneyImportNewRoute = lazyRoute(() => import('./routes/JourneyImportNewRoute'), 'JourneyImportNewRoute');
const FigmaImportRoute = lazyRoute(() => import('./routes/FigmaImportRoute'), 'FigmaImportRoute');
const FigmaImportNewRoute = lazyRoute(() => import('./routes/FigmaImportNewRoute'), 'FigmaImportNewRoute');
const FolderImportRoute = lazyRoute(() => import('./routes/FolderImportRoute'), 'FolderImportRoute');
const DesignSystemImportRoute = lazyRoute(() => import('./routes/DesignSystemImportRoute'), 'DesignSystemImportRoute');
const DesignSystemImportNewRoute = lazyRoute(() => import('./routes/DesignSystemImportNewRoute'), 'DesignSystemImportNewRoute');
const ProposalRunRoute = lazyRoute(() => import('./routes/ProposalRunRoute'), 'ProposalRunRoute');
const TraceRunRoute = lazyRoute(() => import('./routes/TraceRunRoute'), 'TraceRunRoute');
const ComponentImportRoute = lazyRoute(() => import('./routes/ComponentImportRoute'), 'ComponentImportRoute');
const PreviewRunRoute = lazyRoute(() => import('./routes/PreviewRunRoute'), 'PreviewRunRoute');
const ExportRunRoute = lazyRoute(() => import('./routes/ExportRunRoute'), 'ExportRunRoute');
const InviteRoute = lazyRoute(() => import('./routes/InviteRoute'), 'InviteRoute');
const JoinRoute = lazyRoute(() => import('./routes/JoinRoute'), 'JoinRoute');

function RootComponent() {
  return (
    <ProjectProvider>
      <PresenceProvider>
        <EditorChatRunProvider>
          <Outlet />
        </EditorChatRunProvider>
      </PresenceProvider>
    </ProjectProvider>
  );
}

const rootRoute = createRootRoute({
  component: RootComponent,
  notFoundComponent: NotFoundRoute,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: IndexRedirect,
});

function WorkspaceLayout() {
  const { workspaceId } = useParams({ strict: false }) as { workspaceId?: string };
  const wsId = (workspaceId as Id<'workspaces'> | undefined) ?? null;
  // getMyRole returns null for deleted workspaces or non-members; short-circuit before child queries run.
  const role = useQuery(api.workspaces.getMyRole, wsId ? { workspaceId: wsId } : 'skip');
  if (!wsId) return <Outlet />;
  if (role === undefined) {
    return <CanvasLoadingOverlay label="Loading workspace…" />;
  }
  if (role === null) return <NoWorkspaceAccess />;
  return <WorkspaceLayoutAuthed workspaceId={wsId} />;
}

function WorkspaceLayoutAuthed({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  // Sync custom design systems here (rather than AppShell) so project routes without AppShell
  // still load them on cold start. Runs after the workspace access gate passes.
  useSyncWorkspaceDesignSystems(workspaceId);
  return <Outlet />;
}

const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'w/$workspaceId',
  component: WorkspaceLayout,
});

const workspaceIndexRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: '/',
  component: HomeRoute,
});

const workspaceMembersRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'members',
  // Local mode has a single user, so there is no members page.
  beforeLoad: ({ params }) => {
    if (runtimeConfig().localMode) {
      throw redirect({ to: '/w/$workspaceId', params: { workspaceId: params.workspaceId } });
    }
  },
  component: MembersRoute,
});

const workspaceSettingsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'settings',
  component: SettingsRoute,
});

const workspaceDesignSystemsRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-systems',
  component: DesignSystemsRoute,
});

const workspaceDesignSystemDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-systems/$dsId',
  component: DesignSystemDetailRoute,
});

const workspaceDesignSystemYamlRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-systems/$dsId/yaml',
  component: DesignSystemYamlRoute,
});

const workspaceActivityRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'activity',
  component: ActivityRoute,
});

const projectRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'p/$projectId',
  component: ProjectGate,
});

// `?source` selects the import source (dropped to undefined if unrecognized so the route shows the picker).
// `?server` forces a server-side import on machines that would otherwise use a local coding agent.
const validateImportSearch = (
  search: Record<string, unknown>,
): { source?: ImportSource; server?: true } => ({
  source: isImportSource(search.source) ? search.source : undefined,
  server: search.server === true || search.server === 'true' ? true : undefined,
});

// Onboarding route rendered outside AppShell. Search params preserve the current step
// across the GitHub App install redirect (/account/github-installed).
const startSearch = (
  search: Record<string, unknown>,
): {
  source?: ImportSource;
  view?: 'plain-html' | 'approval' | 'folder-key' | 'manifest';
  run?: string;
} => ({
  source: isImportSource(search.source) ? search.source : undefined,
  view:
    search.view === 'plain-html' ||
    search.view === 'approval' ||
    search.view === 'folder-key' ||
    search.view === 'manifest'
      ? search.view
      : undefined,
  run: typeof search.run === 'string' && search.run ? search.run : undefined,
});

const startRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'start',
  validateSearch: startSearch,
  component: StartRoute,
});

const journeyImportNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'journey-import/new',
  validateSearch: validateImportSearch,
  component: JourneyImportNewRoute,
});

const journeyImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'journey-import/$runId',
  component: JourneyImportRoute,
});

const folderImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'folder-import',
  component: FolderImportRoute,
});

const trashRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'trash',
  component: TrashRoute,
});

const figmaImportNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'figma-import/new',
  component: FigmaImportNewRoute,
});

const figmaImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'figma-import/$runId',
  component: FigmaImportRoute,
});

const designSystemImportNewRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-system-import/new',
  validateSearch: validateImportSearch,
  component: DesignSystemImportNewRoute,
});

const designSystemImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-system-import/$runId',
  component: DesignSystemImportRoute,
});

const proposalRunRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'proposal/$runId',
  component: ProposalRunRoute,
});

const exportRunRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'export/$runId',
  component: ExportRunRoute,
});

const traceRunRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'trace/$runId',
  component: TraceRunRoute,
});

const componentImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'component-import/$runId',
  component: ComponentImportRoute,
});

const previewBuildRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'preview-build/$runId',
  component: PreviewRunRoute,
});

const projectIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: '/',
  component: ProjectRoute,
});

const projectSnapshotRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 's/$snapshotId',
  component: ProjectRoute,
});

const projectPlayRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: 'play/$stateId',
  component: PlayRoute,
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'invite/$token',
  // Local mode has one user, so there are no invites to accept.
  beforeLoad: () => {
    if (runtimeConfig().localMode) throw redirect({ to: '/' });
  },
  component: InviteRoute,
});

// Reusable team join link; sits outside workspaceRoute so non-members bypass the getMyRole gate.
const joinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'join/$token',
  beforeLoad: () => {
    if (runtimeConfig().localMode) throw redirect({ to: '/' });
  },
  component: JoinRoute,
});

const accountProfileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'account/profile',
  component: AccountProfileRoute,
});

const accountIntegrationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'account/integrations',
  component: AccountIntegrationsRoute,
});

const githubInstalledRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'account/github-installed',
  component: GithubInstalledRoute,
});

const accountDesktopRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'account/desktop',
  component: AccountDesktopRoute,
});

const serverSetupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: 'server',
  // Local mode has no server to run.
  beforeLoad: () => {
    if (runtimeConfig().localMode) throw redirect({ to: '/account/profile' });
  },
  component: ServerSetupRoute,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  workspaceRoute.addChildren([
    workspaceIndexRoute,
    workspaceMembersRoute,
    workspaceSettingsRoute,
    workspaceDesignSystemsRoute,
    workspaceDesignSystemDetailRoute,
    workspaceDesignSystemYamlRoute,
    workspaceActivityRoute,
    startRoute,
    projectRoute.addChildren([projectIndexRoute, projectSnapshotRoute, projectPlayRoute]),
    journeyImportNewRoute,
    journeyImportRoute,
    folderImportRoute,
    trashRoute,
    figmaImportNewRoute,
    figmaImportRoute,
    designSystemImportNewRoute,
    designSystemImportRoute,
    proposalRunRoute,
    exportRunRoute,
    traceRunRoute,
    componentImportRoute,
    previewBuildRoute,
  ]),
  inviteRoute,
  joinRoute,
  accountProfileRoute,
  accountIntegrationsRoute,
  accountDesktopRoute,
  serverSetupRoute,
  githubInstalledRoute,
]);

export const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
