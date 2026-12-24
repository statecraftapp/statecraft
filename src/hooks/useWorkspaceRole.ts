import { useQuery } from '../../server/runtime/react';
import { api } from '../../backend/_generated/api';
import type { Id } from '../../backend/_generated/dataModel';

export type WorkspaceRole = 'owner' | 'editor' | 'viewer';

export function useWorkspaceRole(
  workspaceId: Id<'workspaces'> | null,
): WorkspaceRole | null | undefined {
  return useQuery(
    api.workspaces.getMyRole,
    workspaceId ? { workspaceId } : 'skip',
  ) as WorkspaceRole | null | undefined;
}

export function canEditRole(role: WorkspaceRole | null | undefined): boolean {
  return role === 'owner' || role === 'editor';
}
