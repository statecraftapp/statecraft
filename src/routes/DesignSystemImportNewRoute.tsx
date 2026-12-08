import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import type { Id } from '../../convex/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ImportFromRepoForm } from '../components/dsImport/ImportFromRepoForm';
import { LocalAgentDsImportForm } from '../components/dsImport/LocalAgentDsImportForm';
import { ImportSourceLanding } from '../components/git/ImportSourceLanding';
import type { ImportSource } from '../components/git/importSources';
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
  const { source } = useSearch({ from: '/w/$workspaceId/design-system-import/new' });

  const setSource = (next: ImportSource) =>
    navigate({
      to: '/w/$workspaceId/design-system-import/new',
      params: { workspaceId: wsId },
      search: { source: next },
      replace: true,
    });

  const breadcrumb = [
    { label: 'Design systems', to: `/w/${workspaceId}/design-systems` },
    { label: 'Import design system' },
  ];

  const localMachine = canManageLocalMachine();
  const useLocalAgentFlow = localMachine && (!source || source === 'folder');

  const handleCancel = () =>
    navigate({
      to: '/w/$workspaceId/design-systems',
      params: { workspaceId: wsId },
    });

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          {useLocalAgentFlow ? (
            <LocalAgentDsImportForm
              workspaceId={wsId}
              source={source}
              onSourceChange={setSource}
              onCancel={handleCancel}
            />
          ) : source ? (
            <ImportFromRepoForm
              workspaceId={wsId}
              source={source}
              onSourceChange={setSource}
              onCancel={handleCancel}
            />
          ) : (
            <ImportSourceLanding
              title="Import a design system"
              blurb="An agent reads your code, works out the bundle entry, install and styling, and lists your components. You review the result and publish."
              onPick={setSource}
            />
          )}
        </Page>
      </Stack>
    </AppShell>
  );
}
