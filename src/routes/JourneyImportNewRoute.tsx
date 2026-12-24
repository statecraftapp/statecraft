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

// Standalone page for the journey-import kickoff form. The form used to render
// inline on the Projects list behind a `useState` toggle; it now has its own
// route (`journey-import/new`) so importing is a deliberate, linkable step.
// The form already navigates forward to `journey-import/$runId` on submit;
// Cancel returns to the Projects list.
//
// **`?source` carries step one.** The source is chosen in the menu on the button
// that opens this page (`git/ImportSourceMenu.tsx`), so the form arrives already
// knowing what it's configuring and never reflows under the cursor. Putting it
// in the URL rather than in router state keeps the "deliberate, linkable step"
// property this route was created for: the back button returns to the choice,
// and the link still means something when pasted.
//
// Arriving WITHOUT it is a real case — a bookmark, a pasted link, an entry point
// that hasn't been given a menu — so the page renders the picker itself rather
// than defaulting to GitHub and silently deciding for the user.
export function JourneyImportNewRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/journey-import/new' });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();
  // Validated in the route definition, so this is already `ImportSource |
  // undefined` — an unrecognised value has been dropped rather than passed on.
  const { source } = useSearch({ from: '/w/$workspaceId/journey-import/new' });

  const setSource = (next: ImportSource) =>
    navigate({
      to: '/w/$workspaceId/journey-import/new',
      params: { workspaceId: wsId },
      search: { source: next },
      // Changing your mind isn't a new place — it replaces the choice rather
      // than stacking a back-button step per source you looked at.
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
            // A browser on a team server: the user's own coding agent first,
            // then the imports that run on the server.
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
