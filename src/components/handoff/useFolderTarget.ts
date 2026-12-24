import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';

/**
 * Is this handoff's design system served from a local folder (#244), and what is
 * it called?
 *
 * A folder-served design system has no repo, so a code handoff writes into the
 * user's working tree instead of opening a pull request. Three surfaces need to
 * say so — the destination popover's row copy, the modal's fields, and the
 * modal's title/CTA — and if they disagree the user is told two different things
 * about the same run one click apart. Hence one lookup.
 *
 * Returns `null` while the query is in flight as well as when the design system
 * is repo-backed; callers treat both as "assume a repo", which is the safe
 * default (the fields it gates are additive, not destructive).
 */
export function useFolderTarget(
  workspaceId: Id<'workspaces'>,
  designSystemId: string | undefined,
): { id: string; label: string } | null {
  const designSystems = useQuery(api.designSystems.listSlimForWorkspace, { workspaceId });
  if (!designSystemId || designSystems === undefined) return null;
  const ds = designSystems.find((d) => d._id === designSystemId && d.repoSource?.kind === 'folder');
  if (!ds) return null;
  return { id: ds._id, label: ds.repoSource?.label ?? 'your local folder' };
}
