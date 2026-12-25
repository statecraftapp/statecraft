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
  // Access gate: getMyRole returns null when the workspace is deleted or the
  // caller isn't a member. Short-circuit to a friendly page so the child
  // routes' membership-requiring queries never fire.
  const role = useQuery(api.workspaces.getMyRole, wsId ? { workspaceId: wsId } : 'skip');
  if (!wsId) return <Outlet />;
  if (role === undefined) {
    return <CanvasLoadingOverlay label="Loading workspace…" />;
  }
  if (role === null) return <NoWorkspaceAccess />;
  return <WorkspaceLayoutAuthed workspaceId={wsId} />;
}

function WorkspaceLayoutAuthed({ workspaceId }: { workspaceId: Id<'workspaces'> }) {
  // Resolve this workspace's custom design systems into the shared
  // DesignSystemContext. Mounted here (rather than in AppShell) so project
  // routes (which render <App /> directly without AppShell) still get
  // customs resolved on cold load. Runs only after the access gate passes,
  // so the query never fires for non-members.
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
  // Local mode has one user and nobody to invite, so the page has nothing to show.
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

// The YAML editor is a page of its own rather than a branch inside the list
// route. The breadcrumb then reads `Design systems / <name> / Edit YAML`, the
// browser Back button exits the editor, and the URL survives a reload or a
// paste.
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

// `?source` carries step one of the import flow. The source is chosen in the
// menu on the button that opens this page, so the form arrives knowing what it
// configures (see `components/git/ImportSourceMenu.tsx`).
//
// `validateSearch` is used rather than an untyped search bag. It guarantees the
// param survives a client-side navigate, and it resolves an unrecognised value
// (a hand-edited URL, a stale bookmark from before a source was renamed) to
// `undefined`, which the route renders as the picker rather than as a broken
// form.
//
// `?server` asks for the import that runs on the server, on a machine where the
// user's coding agent would otherwise handle a repository source.
const validateImportSearch = (
  search: Record<string, unknown>,
): { source?: ImportSource; server?: true } => ({
  source: isImportSource(search.source) ? search.source : undefined,
  server: search.server === true || search.server === 'true' ? true : undefined,
});

// First use. Full-screen and outside the app IA (no AppShell), so a user who
// has no design system yet is not handed the chrome of a product that cannot
// render anything for them. The step lives in the search params so the GitHub
// App install round-trip, which echoes `pathname + search` back through
// `/account/github-installed`, returns to the exact screen they left.
const startSearch = (
  search: Record<string, unknown>,
): {
  source?: ImportSource;
  view?: 'plain-html' | 'approval';
  run?: string;
} => ({
  source: isImportSource(search.source) ? search.source : undefined,
  view:
    search.view === 'plain-html' || search.view === 'approval' ? search.view : undefined,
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

// Component editing (issue #164) — the inline run's page.
const componentImportRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'component-import/$runId',
  component: ComponentImportRoute,
});

// The preview build's run page (issue #164). It gets one for the same reason
// every other agent run does: it uses model tokens, takes minutes, and can fail
// in ways only a transcript explains.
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

// The reusable team join link. Sits beside `inviteRoute` rather than under
// `workspaceRoute`, so it skips the `getMyRole` membership gate. The visitor
// is not a member yet.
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
