import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { GithubRepoField } from '../github/GithubRepoField';
import { RepoCombobox } from '../github/RepoCombobox';
import { canListProjects, useGitlabProjects } from '../git/useGitlabProjects';
import { Field, Input, Select, Stack } from '../../ui';

// Repo picker for the Handoff modal across GitHub, GitLab, and generic git hosts.
// Wraps `GithubRepoField` because GitHub uses an App installation gate and
// install-scoped repo list rather than stored git credentials.
//
// Allowed hosts are determined by destination:
//   pull-request  -> GitHub only
//   merge-request -> GitLab only
//   github-issue  -> GitHub or GitLab
//   plan destinations (Markdown/Linear/Notion) -> any readable host (including clone-only generic hosts)

export type RepoFieldProvider = 'github' | 'gitlab' | 'generic';

export interface GitSourceValue {
  connectionId: Id<'gitConnections'>;
  host: string;
  repoPath: string;
}

export function RepoField({
  allowed,
  value,
  onChange,
  gitSource,
  onGitSourceChange,
  onReadyChange,
}: {
  allowed: RepoFieldProvider[];
  /** GitHub `owner/name`. Unused when the active provider is gitlab. */
  value: string;
  onChange: (v: string) => void;
  gitSource: GitSourceValue | null;
  onGitSourceChange: (v: GitSourceValue | null) => void;
  onReadyChange?: (ready: boolean) => void;
}) {
  const gitConnections = useQuery(api.gitConnections.listConnections, {});
  const gitlabConnections = useMemo(
    () => (gitConnections ?? []).filter((c) => c.provider === 'gitlab' && !c.requiresReconnect),
    [gitConnections],
  );
  // Stored credentials for other HTTPS git hosts (Bitbucket, Gitea, self-hosted); clone-only.
  const genericConnections = useMemo(
    () => (gitConnections ?? []).filter((c) => c.provider === 'generic' && !c.requiresReconnect),
    [gitConnections],
  );

  const canGithub = allowed.includes('github');
  const canGitlab = allowed.includes('gitlab') && gitlabConnections.length > 0;
  const canGeneric = allowed.includes('generic') && genericConnections.length > 0;

  // Prefer GitHub, then GitLab, then generic.
  const availableProviders = useMemo<RepoFieldProvider[]>(() => {
    const list: RepoFieldProvider[] = [];
    if (canGithub) list.push('github');
    if (canGitlab) list.push('gitlab');
    if (canGeneric) list.push('generic');
    return list;
  }, [canGithub, canGitlab, canGeneric]);

  const [provider, setProvider] = useState<RepoFieldProvider>(availableProviders[0] ?? 'github');

  // Clamp active provider when switching destinations.
  useEffect(() => {
    if (availableProviders.length > 0 && !availableProviders.includes(provider)) {
      setProvider(availableProviders[0]);
    }
  }, [provider, availableProviders]);

  // Clear gitSource when switching to GitHub so stale values aren't submitted.
  useEffect(() => {
    if (provider === 'github') onGitSourceChange(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  const showPicker = availableProviders.length > 1;

  return (
    <Stack gap={3}>
      {showPicker ? (
        <Field label="Host">
          <Select value={provider} onChange={(e) => setProvider(e.target.value as RepoFieldProvider)}>
            {canGithub ? <option value="github">GitHub</option> : null}
            {canGitlab ? <option value="gitlab">GitLab</option> : null}
            {canGeneric ? <option value="generic">Other git host</option> : null}
          </Select>
        </Field>
      ) : null}

      {provider === 'github' ? (
        <GithubRepoField value={value} onChange={onChange} onReadyChange={onReadyChange} />
      ) : (
        <GitSourceField
          connections={provider === 'gitlab' ? gitlabConnections : genericConnections}
          value={gitSource}
          onChange={onGitSourceChange}
          onReadyChange={onReadyChange}
        />
      )}
    </Stack>
  );
}

// Shared field for GitLab and generic git hosts. Only gitlab.com supports
// project autocomplete; other hosts use a plain path input.
function GitSourceField({
  connections,
  value,
  onChange,
  onReadyChange,
}: {
  connections: Array<{
    id: Id<'gitConnections'>;
    provider: 'gitlab' | 'generic';
    host: string;
    label: string;
    scopeKind: 'host' | 'repo';
    repoPath?: string;
  }>;
  value: GitSourceValue | null;
  onChange: (v: GitSourceValue | null) => void;
  onReadyChange?: (ready: boolean) => void;
}) {
  const [connectionId, setConnectionId] = useState<Id<'gitConnections'> | ''>(
    value?.connectionId ?? connections[0]?.id ?? '',
  );
  const [repoPath, setRepoPath] = useState(value?.repoPath ?? '');

  const connection = connections.find((c) => c.id === connectionId) ?? connections[0] ?? null;
  // `listGitlabProjects` only supports gitlab.com; self-hosted GitLab and
  // generic hosts fall back to the plain path input.
  const listable = !!connection && canListProjects(connection);
  const projects = useGitlabProjects(listable ? connection.id : null, repoPath);

  const isGitlab = connection?.provider === 'gitlab';
  const pathLabel = isGitlab ? 'Project' : 'Repository';
  const pathPlaceholder = isGitlab ? 'group/project (nested groups are fine)' : 'owner/repo';

  // Ready as soon as a connection exists and a path is entered (no install gate).
  useEffect(() => {
    onReadyChange?.(!!connection && repoPath.trim().length > 0);
  }, [connection, repoPath, onReadyChange]);

  useEffect(() => {
    if (!connection || !repoPath.trim()) {
      onChange(null);
      return;
    }
    onChange({ connectionId: connection.id, host: connection.host, repoPath: repoPath.trim() });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection?.id, repoPath]);

  return (
    <>
      {connections.length > 1 ? (
        <Field label="Account">
          <Select
            value={connection?.id ?? ''}
            onChange={(e) => setConnectionId(e.target.value as Id<'gitConnections'>)}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} ({c.host})
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
      <Field label={pathLabel}>
        {listable ? (
          <RepoCombobox
            value={repoPath}
            onChange={setRepoPath}
            ghReady={!!connection}
            repos={projects.filtered}
            totalCount={projects.totalCount}
            loading={projects.loading}
            error={projects.error}
            placeholder="group/project (nested groups are fine)"
            manageRepoAccessUrl={null}
            noun={{ singular: 'project', plural: 'projects' }}
            emptyLabel="No projects to list — type the path instead"
          />
        ) : (
          <Input
            type="text"
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            placeholder={pathPlaceholder}
            autoComplete="off"
            spellCheck={false}
          />
        )}
      </Field>
    </>
  );
}
