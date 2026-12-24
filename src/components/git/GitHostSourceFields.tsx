import { useEffect } from 'react';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { RepoCombobox } from '../github/RepoCombobox';
import { canListProjects, useGitlabProjects } from './useGitlabProjects';
import { Field, Input, Select } from '../../ui';

// The "connected git host" source fields (issue #207), shared by the journey-
// import and DS-import forms — which are near-verbatim forks of each other, so a
// second copy of this would have drifted within a release.
//
// The repository field is a picker where the host can answer "what projects do I
// have?" and a plain text input where it can't. That split is the honest one:
// gitlab.com has an endpoint for it, a Gitea or Bitbucket or self-hosted GitLab
// connection does not (see `canListProjects`), and inventing a list for hosts we
// can't index would mean an empty dropdown that reads as "you have no projects".

export interface GitHostSelection {
  connectionId: Id<'gitConnections'>;
  host: string;
  repoPath: string;
}

/** The label look, in `Field`'s vocabulary. Sentence case unless a caller asks for caps. */
export type FieldLabelLook = 'caps' | 'sentence';

export interface GitConnectionSummary {
  id: Id<'gitConnections'>;
  provider: 'gitlab' | 'generic';
  host: string;
  label: string;
  scopeKind: 'host' | 'repo';
  repoPath?: string;
  requiresReconnect: boolean;
}

/** Shared by the forms to decide whether to offer the source at all. */
export function useGitConnections(): GitConnectionSummary[] | undefined {
  return useQuery(api.gitConnections.listConnections, {});
}

export function GitHostSourceFields({
  connections,
  connectionId,
  onConnectionIdChange,
  repoPath,
  onRepoPathChange,
  labelStyle,
  size,
}: {
  connections: GitConnectionSummary[];
  connectionId: string;
  onConnectionIdChange: (id: string) => void;
  repoPath: string;
  onRepoPathChange: (path: string) => void;
  labelStyle?: FieldLabelLook;
  /** The controls' size. `lg` on the import forms' raised card. */
  size?: 'regular' | 'lg';
}) {
  const selected = connections.find((c) => c.id === connectionId) ?? connections[0] ?? null;

  // Default to the first connection, and — for a repo-scoped credential — to the
  // one repository it covers. Typing a different path there could only ever
  // fail, so prefilling it is the honest default rather than a convenience.
  useEffect(() => {
    if (!selected) return;
    if (connectionId !== selected.id) onConnectionIdChange(selected.id);
    if (selected.scopeKind === 'repo' && selected.repoPath && repoPath !== selected.repoPath) {
      onRepoPathChange(selected.repoPath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id]);

  const repoLocked = selected?.scopeKind === 'repo' && !!selected.repoPath;
  const listable = !!selected && canListProjects(selected);
  const projects = useGitlabProjects(listable ? selected.id : null, repoPath);

  const look = labelStyle ?? 'sentence';

  return (
    <>
      {/* One connection needs no dropdown — a select with a single option is a
          control that can't do anything. */}
      {connections.length > 1 ? (
        <Field label="Account" labelStyle={look}>
          <Select
            size={size}
            value={selected?.id ?? ''}
            onChange={(e) => onConnectionIdChange(e.target.value)}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.host}
                {c.label && c.label !== c.host ? ` · ${c.label}` : ''}
                {c.scopeKind === 'repo' && c.repoPath ? ` · ${c.repoPath}` : ''}
                {c.requiresReconnect ? ' (needs reconnecting)' : ''}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}

      <Field
        label="Repository"
        labelStyle={look}
        hint={
          repoLocked
            ? 'This credential covers exactly one repository.'
            : 'The path on that host. Nested groups are fine — group/subgroup/project.'
        }
      >
        {listable && !repoLocked ? (
          <RepoCombobox
            value={repoPath}
            onChange={onRepoPathChange}
            ghReady
            size={size}
            repos={projects.filtered}
            totalCount={projects.totalCount}
            loading={projects.loading}
            error={projects.error}
            placeholder="group/subgroup/project"
            manageRepoAccessUrl={null}
            noun={{ singular: 'project', plural: 'projects' }}
            // A narrow token — a fine-grained PAT with only `Code: Download` —
            // can clone perfectly and still not read `/api/v4/projects`. Empty
            // here usually means that, not an empty account.
            emptyLabel="No projects to list — type the path instead"
          />
        ) : (
          <Input
            size={size}
            type="text"
            value={repoPath}
            onChange={(e) => onRepoPathChange(e.target.value)}
            placeholder="group/subgroup/project"
            disabled={repoLocked}
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
    </>
  );
}

/** Narrow the form's state into the `repoSource` the create mutations take. */
export function toGitRepoSource(
  connections: GitConnectionSummary[],
  connectionId: string,
  repoPath: string,
): GitHostSelection | null {
  const connection = connections.find((c) => c.id === connectionId);
  const path = repoPath.trim();
  if (!connection || !path) return null;
  return { connectionId: connection.id, host: connection.host, repoPath: path };
}
