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
import { api } from '../convex/_generated/api';
import type { Id } from '../convex/_generated/dataModel';
import { ProjectProvider } from './store/ProjectContext';
import { EditorChatRunProvider } from './store/EditorChatRunContext';
import { PresenceProvider } from './collab/PresenceContext';
import { useSyncWorkspaceDesignSystems } from './store/DesignSystemContext';
import { IndexRedirect } from './routes/IndexRedirect';
import { HomeRoute } from './routes/HomeRoute';
import { StartRoute } from './routes/StartRoute';
import { MembersRoute } from './routes/MembersRoute';
import { SettingsRoute } from './routes/SettingsRoute';
import { AccountProfileRoute } from './routes/AccountProfileRoute';
import { AccountIntegrationsRoute } from './routes/AccountIntegrationsRoute';
import { AccountDesktopRoute } from './routes/AccountDesktopRoute';
import { ServerSetupRoute } from './routes/ServerSetupRoute';
import { GithubInstalledRoute } from './routes/GithubInstalledRoute';
import { DesignSystemsRoute } from './routes/DesignSystemsRoute';
import { DesignSystemGalleryRoute } from './routes/DesignSystemGalleryRoute';
import { DesignSystemGalleryDetailRoute } from './routes/DesignSystemGalleryDetailRoute';
import { DesignSystemDetailRoute } from './routes/DesignSystemDetailRoute';
import { DesignSystemYamlRoute } from './routes/DesignSystemYamlRoute';
import { ActivityRoute } from './routes/ActivityRoute';
import { ProjectGate, ProjectRoute } from './routes/ProjectRoute';
import { TrashRoute } from './routes/TrashRoute';
import { PlayRoute } from './routes/PlayRoute';
import { JourneyImportRoute } from './routes/JourneyImportRoute';
import { JourneyImportNewRoute } from './routes/JourneyImportNewRoute';
import { FigmaImportRoute } from './routes/FigmaImportRoute';
import { FigmaImportNewRoute } from './routes/FigmaImportNewRoute';
import { FolderImportRoute } from './routes/FolderImportRoute';
import { DesignSystemImportRoute } from './routes/DesignSystemImportRoute';
import { DesignSystemImportNewRoute } from './routes/DesignSystemImportNewRoute';
import { ProposalRunRoute } from './routes/ProposalRunRoute';
import { TraceRunRoute } from './routes/TraceRunRoute';
import { ComponentImportRoute } from './routes/ComponentImportRoute';
import { PreviewRunRoute } from './routes/PreviewRunRoute';
import { ExportRunRoute } from './routes/ExportRunRoute';
import { InviteRoute } from './routes/InviteRoute';
import { JoinRoute } from './routes/JoinRoute';
import { NotFoundRoute } from './routes/NotFoundRoute';
import { NoWorkspaceAccess } from './components/NoWorkspaceAccess';
import { CanvasLoadingOverlay } from './components/CanvasLoadingOverlay';
import { isImportSource, type ImportSource } from './components/git/importSources';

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

// Static segment: matches before the sibling dynamic `design-systems/$dsId`.
const workspaceDesignSystemGalleryRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-systems/gallery',
  component: DesignSystemGalleryRoute,
});

const workspaceDesignSystemGalleryDetailRoute = createRoute({
  getParentRoute: () => workspaceRoute,
  path: 'design-systems/gallery/$key',
  component: DesignSystemGalleryDetailRoute,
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
  view?: 'library' | 'approval';
  preview?: string;
  run?: string;
} => ({
  source: isImportSource(search.source) ? search.source : undefined,
  view:
    search.view === 'library' || search.view === 'approval' ? search.view : undefined,
  // A gallery template key, previewed inside the flow rather than by leaving it
  // for `/design-systems/gallery/$key`.
  preview:
    typeof search.preview === 'string' && search.preview ? search.preview : undefined,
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
    workspaceDesignSystemGalleryRoute,
    workspaceDesignSystemGalleryDetailRoute,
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
