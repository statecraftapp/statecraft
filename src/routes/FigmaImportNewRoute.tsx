import { useEffect } from 'react';
import { useNavigate, useParams } from '@tanstack/react-router';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ImportFromFigmaForm } from '../components/figmaImport/ImportFromFigmaForm';
import { useFigmaAccess } from '../components/figmaImport/useFigmaAccess';
import { Page, Stack } from '../ui';

// Standalone kickoff page for an Import-from-Figma run. Mirrors
// JourneyImportNewRoute: the form navigates forward to `figma-import/$runId` on
// submit; Cancel returns to the Projects list.
export function FigmaImportNewRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/figma-import/new' });
  const wsId = workspaceId as Id<'workspaces'>;
  const navigate = useNavigate();

  // The route is reachable by URL even with the Home button hidden,
  // so bounce when this server has no Figma app rather than render a form whose
  // submit the server will refuse (backend/lib/figmaAccess.ts).
  const figmaAllowed = useFigmaAccess();
  useEffect(() => {
    if (figmaAllowed === false) {
      navigate({ to: '/w/$workspaceId', params: { workspaceId: wsId }, replace: true });
    }
  }, [figmaAllowed, navigate, wsId]);

  const breadcrumb = [
    { label: 'Projects', to: `/w/${workspaceId}` },
    { label: 'Import from Figma' },
  ];

  if (figmaAllowed !== true) return null;

  return (
    <AppShell chrome="detail" breadcrumb={breadcrumb}>
      <Stack scroll grow>
        <Page>
          <ImportFromFigmaForm
            workspaceId={wsId}
            onCancel={() => navigate({ to: '/w/$workspaceId', params: { workspaceId: wsId } })}
          />
        </Page>
      </Stack>
    </AppShell>
  );
}
