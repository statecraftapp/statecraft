import { useEffect, useMemo, useState } from 'react';
import { useAction } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import type { RepoComboboxEntry } from '../github/RepoCombobox';

// The GitLab project list behind both repo pickers — the Handoff modal's
// (`outbound/RepoField.tsx`) and the import forms' (`GitHostSourceFields.tsx`).
//
// `listGitlabProjects` shipped wired into the first only; when the second needed
// it, copying the load-and-filter effect would have left two places to fix the
// next time a connection can go stale mid-session.
//
// **gitlab.com only, and the gate is here rather than at the call sites.**
// `listGitlabProjects` addresses `https://gitlab.com/api/v4/projects` directly,
// so a self-hosted GitLab connection sends a valid token to the wrong instance,
// gets a 401, and returns an empty list — a dropdown reading "no projects" for
// an account with plenty. Free text is the honest control there until the action
// learns to use the connection's own host.
export function canListProjects(connection: {
  provider?: 'gitlab' | 'generic';
  host: string;
  scopeKind?: 'host' | 'repo';
  repoPath?: string;
}): boolean {
  if (connection.provider !== 'gitlab') return false;
  if (connection.host !== 'gitlab.com') return false;
  // A repo-scoped credential covers exactly one project and the field is locked
  // to it, so there is nothing to pick.
  if (connection.scopeKind === 'repo' && connection.repoPath) return false;
  return true;
}

export interface GitlabProjectsState {
  projects: RepoComboboxEntry[] | null;
  loading: boolean;
  error: string | null;
  /** Already substring-filtered by `query` and capped for rendering. */
  filtered: RepoComboboxEntry[];
  totalCount: number;
}

/**
 * Load the projects for one connection, filtered as the user types.
 *
 * Pass `null` to load nothing — that's the not-a-listable-host case, and the
 * caller renders a plain text input instead.
 */
export function useGitlabProjects(
  connectionId: Id<'gitConnections'> | null,
  query: string,
): GitlabProjectsState {
  const listProjects = useAction(api.gitConnections.listGitlabProjects);
  const [projects, setProjects] = useState<RepoComboboxEntry[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);

  useEffect(() => {
    if (!connectionId) {
      setProjects(null);
      setLoadedFor(null);
      return;
    }
    if (loadedFor === connectionId) return;
    setLoading(true);
    setError(null);
    setProjects(null);
    setLoadedFor(connectionId);
    listProjects({ connectionId })
      .then((res) => {
        setProjects(
          res.projects.map((p) => ({
            fullName: p.fullName,
            private: p.private,
            language: null,
          })),
        );
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load projects'))
      .finally(() => setLoading(false));
  }, [connectionId, loadedFor, listProjects]);

  const filtered = useMemo(() => {
    if (!projects) return [] as RepoComboboxEntry[];
    const q = query.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter((p) => p.fullName.toLowerCase().includes(q));
  }, [projects, query]);

  return { projects, loading, error, filtered, totalCount: projects?.length ?? 0 };
}
