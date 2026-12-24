import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { GithubRepoField } from '../github/GithubRepoField';
import { RepoCombobox } from '../github/RepoCombobox';
import { canListProjects, useGitlabProjects } from '../git/useGitlabProjects';
import { Field, Input, Select, Stack } from '../../ui';

// The Handoff modal's repo picker, across hosts (issue #207 Phase 2).
//
// Wraps `GithubRepoField` rather than absorbing it: the GitHub half is a
// genuinely different thing — an App install gate, an install-scoped repo list,
// and a "install the App on that account" CTA that has no analogue elsewhere.
// Folding the two into one component would mean a soup of conditionals over two
// unrelated auth models.
//
// Which hosts are offered is decided by the DESTINATION, not by what the user
// happens to have connected:
//   pull-request  → GitHub only. A GitLab project cannot receive a pull
//                   request, so offering it would be a choice you can make and
//                   then can't submit.
//   merge-request → GitLab only, for the mirror-image reason.
//   github-issue  → GitHub or GitLab: it writes to the repo's own tracker, and
//                   only those two have a REST API we can post to.
//   plan destinations (Markdown/Linear/Notion) → any readable host, generic
//                   'Other git host' connections (Bitbucket, Gitea, self-hosted)
//                   included. The repo is only ever cloned to ground the plan —
//                   nothing is written to it — so a clone-only credential is
//                   enough. This is what closes the issue #207 read gap.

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
  /** The GitHub `owner/name`. Unused when the active provider is gitlab. */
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
  // 'generic' = a stored credential for any other HTTPS git host — Bitbucket,
  // Gitea, self-hosted. Clone-only, which is exactly why it's offered only for
  // the plan destinations (see the destination table above / `allowedHosts`).
  const genericConnections = useMemo(
    () => (gitConnections ?? []).filter((c) => c.provider === 'generic' && !c.requiresReconnect),
    [gitConnections],
  );

  const canGithub = allowed.includes('github');
  const canGitlab = allowed.includes('gitlab') && gitlabConnections.length > 0;
  const canGeneric = allowed.includes('generic') && genericConnections.length > 0;

  // Ordered so the default and the clamp both prefer GitHub, then GitLab, then a
  // generic host — the same preference the old two-branch clamp encoded.
  const availableProviders = useMemo<RepoFieldProvider[]>(() => {
    const list: RepoFieldProvider[] = [];
    if (canGithub) list.push('github');
    if (canGitlab) list.push('gitlab');
    if (canGeneric) list.push('generic');
    return list;
  }, [canGithub, canGitlab, canGeneric]);

  const [provider, setProvider] = useState<RepoFieldProvider>(availableProviders[0] ?? 'github');

  // Keep the active provider inside what this destination allows. Without this,
  // switching destination while the modal is open could leave a GitLab project
  // selected for a pull request.
  useEffect(() => {
    if (availableProviders.length > 0 && !availableProviders.includes(provider)) {
      setProvider(availableProviders[0]);
    }
  }, [provider, availableProviders]);

  // Exactly one shape is live at a time — a GitHub `owner/name` string or a
  // `gitSource`. Clearing the git one when GitHub is active stops a stale value
  // riding along to the create mutation. GitLab and generic both fill it.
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

// One field for every credential-holding host — GitLab and the generic hosts
// (Bitbucket, Gitea, self-hosted) alike. gitlab.com is the only one that can
// autocomplete its projects; everything else falls back to a plain path input,
// which is all a clone-only credential can support anyway.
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
  // `canListProjects` is why this is gated rather than just "is it GitLab":
  // `listGitlabProjects` addresses gitlab.com directly, so a self-hosted GitLab
  // connection — or any generic host — got an empty dropdown that read as "no
  // projects". Those fall through to the plain path input below.
  const listable = !!connection && canListProjects(connection);
  const projects = useGitlabProjects(listable ? connection.id : null, repoPath);

  // A generic host doesn't speak GitLab's nested-group vocabulary, so name the
  // field for what it is (a repository, at owner/repo) rather than a project.
  const isGitlab = connection?.provider === 'gitlab';
  const pathLabel = isGitlab ? 'Project' : 'Repository';
  const pathPlaceholder = isGitlab ? 'group/project (nested groups are fine)' : 'owner/repo';

  // The field is "ready" once a project path is typed or picked. Unlike GitHub
  // there is no install to gate on — a connected GitLab account either reaches
  // the project or it doesn't, and that surfaces as a clone error.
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
