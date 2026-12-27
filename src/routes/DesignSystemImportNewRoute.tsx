import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ImportFromRepoForm } from '../components/dsImport/ImportFromRepoForm';
import { LocalAgentDsImportForm } from '../components/dsImport/LocalAgentDsImportForm';
import type { ImportSource } from '../components/git/importSources';
import { TeamServerImportStart } from '../components/imports/TeamServerImportStart';
import { canImportFolder } from '../lib/folderImport';
import { canManageLocalMachine } from '../lib/localMachine';
import { Page, Stack } from '../ui';

// Standalone page for the design-system-import kickoff form, parallel to
// `JourneyImportNewRoute`. See that file for why the source rides in `?source`
// and what an absent one means.
export function DesignSystemImportNewRoute() {
  const { workspaceId } = useParams({
    from: '/w/$workspaceId/design-system-import/new',
  });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();
  // Validated in the route definition, so this is already `ImportSource |
  // undefined`; an unrecognised value has been dropped rather than passed on.
  const { source, server } = useSearch({ from: '/w/$workspaceId/design-system-import/new' });

  const setSource = (next: ImportSource, onServer = false) =>
    navigate({
      to: '/w/$workspaceId/design-system-import/new',
      params: { workspaceId: wsId },
      search: { source: next, server: onServer || undefined },
      replace: true,
    });

  const breadcrumb = [
    { label: 'Design systems', to: `/w/${workspaceId}/design-systems` },
    { label: 'Import design system' },
  ];

  // Which form. A repository source on this machine goes to the user's own
  // coding agent too, unless `?server` asks for the import that runs with an
  // LLM API key / Ollama. A browser on a team server cannot run the agent
  // itself, so it gets the steps to start one; picking a repository there runs
  // on the server.
  const localMachine = canManageLocalMachine();
  const remoteSource = source && source !== 'folder' ? source : undefined;
  const serverSource: ImportSource | undefined =
    source === 'folder' ? (canImportFolder() ? 'folder' : undefined) : remoteSource;
  const view: 'localAgent' | 'server' | 'teamServer' = localMachine
    ? server && serverSource
      ? 'server'
      : 'localAgent'
    : remoteSource
      ? 'server'
      : 'teamServer';

  const handleCancel = () =>
    navigate({
      to: '/w/$workspaceId/design-systems',
      params: { workspaceId: wsId },
    });

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {view === 'localAgent' ? (
            <LocalAgentDsImportForm
              workspaceId={wsId}
              source={source}
              onSourceChange={setSource}
              onPickServerSource={(next) => setSource(next, true)}
              onCancel={handleCancel}
            />
          ) : view === 'server' && serverSource ? (
            <ImportFromRepoForm
              workspaceId={wsId}
              source={serverSource}
              onSourceChange={(next) => setSource(next, localMachine)}
              onCancel={handleCancel}
            />
          ) : (
            <TeamServerImportStart
              workspaceId={wsId}
              kind="designSystem"
              onPickSource={(next) => setSource(next)}
              onCancel={handleCancel}
            />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}
