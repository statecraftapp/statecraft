import { useState } from 'react';
import { Link, Outlet, useParams } from '@tanstack/react-router';
import { useMutation, useQuery } from '../../server/runtime/react';
import App from '../App';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { deletedText, restoreText, type TrashedProject } from '../components/trash/trashText';
import { canEditRole, useWorkspaceRole } from '../hooks/useWorkspaceRole';
import { runtimeConfig } from '../lib/runtimeConfig';
import { Button, Callout, Page, PageHeader, Row, Stack, Text } from '../ui';

export function ProjectRoute() {
  return <App />;
}

/** Every page of a project. A project in Trash has only this one. */
export function ProjectGate() {
  const { workspaceId, projectId } = useParams({ from: '/w/$workspaceId/p/$projectId' });
  const trashed = useQuery(api.trash.forProject, { projectId });
  return trashed ? (
    <ProjectInTrash workspaceId={workspaceId as Id<'workspaces'>} project={trashed} />
  ) : (
    <Outlet />
  );
}

function ProjectInTrash({
  workspaceId,
  project,
}: {
  workspaceId: Id<'workspaces'>;
  project: TrashedProject & { _id: Id<'projects'> };
}) {
  const { localMode } = runtimeConfig();
  const role = useWorkspaceRole(workspaceId);
  const restore = useMutation(api.trash.restore);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // After a restore, `trash.forProject` is null and the editor takes over.
  const onRestore = async () => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      const { text, ok } = restoreText(await restore({ projectIds: [project._id] }));
      if (!ok) setProblem(text);
    } catch (err) {
      console.error(err);
      setProblem('The project was not restored. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[{ label: 'Projects', to: `/w/${workspaceId}` }, { label: project.name }]}
    >
      <Stack scroll grow>
        <Page>
          <PageHeader
            title="This project is in Trash"
            description={
              deletedText(project, localMode) +
              (localMode ? '' : ' The change applies to everyone in this workspace.')
            }
          />
          <Stack gap={6}>
            {problem && <Callout tone="error" size="sm" title={problem} />}
            {role === 'viewer' && <Text as="p">Ask an editor to restore it.</Text>}
            <Row gap={3}>
              {canEditRole(role) && (
                <Button variant="primary" onClick={() => void onRestore()}>
                  {busy ? 'Restoring…' : 'Restore'}
                </Button>
              )}
              <Button asChild>
                <Link to="/w/$workspaceId" params={{ workspaceId }}>
                  Back to projects
                </Link>
              </Button>
            </Row>
          </Stack>
        </Page>
      </Stack>
    </AppShell>
  );
}
