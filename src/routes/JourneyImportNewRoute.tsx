import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ImportFromRepoForm } from '../components/journeyImport/ImportFromRepoForm';
import { LocalAgentJourneyImportForm } from '../components/journeyImport/LocalAgentJourneyImportForm';
import { ImportSourceLanding } from '../components/git/ImportSourceLanding';
import type { ImportSource } from '../components/git/importSources';
import { TeamServerImportStart } from '../components/imports/TeamServerImportStart';
import { canManageLocalMachine } from '../lib/localMachine';
import { Page, Stack } from '../ui';

// Journey-import kickoff route. `?source` selects the import source (validated in
// router.tsx); when omitted, renders the source picker.
export function JourneyImportNewRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/journey-import/new' });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();
  const { source } = useSearch({ from: '/w/$workspaceId/journey-import/new' });

  const setSource = (next: ImportSource) =>
    navigate({
      to: '/w/$workspaceId/journey-import/new',
      params: { workspaceId: wsId },
      search: { source: next },
      // Replace history so switching sources doesn't stack back-button entries.
      replace: true,
    });

  const breadcrumb = [
    { label: 'Projects', to: `/w/${workspaceId}` },
    { label: 'Import journey' },
  ];

  const localMachine = canManageLocalMachine();
  const useLocalAgentFlow = localMachine && (!source || source === 'folder');

  const handleCancel = () =>
    navigate({ to: '/w/$workspaceId', params: { workspaceId: wsId } });

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {useLocalAgentFlow ? (
            <LocalAgentJourneyImportForm
              workspaceId={wsId}
              source={source}
              onSourceChange={setSource}
              onCancel={handleCancel}
            />
          ) : source && source !== 'folder' ? (
            <ImportFromRepoForm
              workspaceId={wsId}
              source={source}
              onSourceChange={setSource}
              onCancel={handleCancel}
            />
          ) : localMachine ? (
            <ImportSourceLanding
              title="Import a journey"
              blurb="Point the agent at your code and it rebuilds a real user journey as an editable Statecraft project."
              onPick={setSource}
            />
          ) : (
            // On a team server, show local coding agent instructions before server-side imports.
            <TeamServerImportStart
              workspaceId={wsId}
              kind="journey"
              onPickSource={setSource}
              onCancel={handleCancel}
            />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}
