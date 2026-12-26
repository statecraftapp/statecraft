import { useParams } from '@tanstack/react-router'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import { AppShell } from '../components/AppShell'
import { TrashList } from '../components/trash/TrashList'
import { canEditRole, useWorkspaceRole } from '../hooks/useWorkspaceRole'
import { Page, PageHeader, Stack } from '../ui'

/** Projects that were deleted and can still be restored. */
export function TrashRoute() {
  const { workspaceId } = useParams({ from: '/w/$workspaceId/trash' })
  const wsId = workspaceId as Id<'workspaces'>
  const projects = useQuery(api.trash.list, { workspaceId: wsId })
  const canEdit = canEditRole(useWorkspaceRole(wsId))

  return (
    <AppShell
      chrome="detail"
      breadcrumb={[{ label: 'Projects', to: `/w/${workspaceId}` }, { label: 'Trash' }]}
    >
      <Stack scroll grow>
        <Page>
          <PageHeader
            title="Trash"
            description="Projects stay here until you delete them for good."
          />
          {projects && <TrashList projects={projects} canEdit={canEdit} />}
        </Page>
      </Stack>
    </AppShell>
  )
}
