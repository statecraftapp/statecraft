import type { Doc, Id } from '../_generated/dataModel';
import type { MutationCtx } from '../_generated/server';

/**
 * Whether this deployment updates design systems from their repos. Local mode
 * (`LOCAL_SINGLE_USER=1`) does not: the user's folder is the source, and the
 * desktop daemon runs its dev server. Only a team server clones repos.
 */
export function repoUpdatesEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.LOCAL_SINGLE_USER !== '1';
}

/** The error a Local mode worker records on an update an older version left queued or running. */
export const LOCAL_MODE_UPDATE_STOPPED =
  'Local mode does not update design systems from a repository, so this update was stopped. Publish from the folder on this computer instead, for example with `statecraft publish`.';

/**
 * The patch that clears the hosting state an older Local stack left on a
 * design system, or `null` when there is none. An older worker ran team
 * hosting in Local mode, so a row can still hold its `devServer`, which
 * points at a loopback port nothing listens on, and a queued or running
 * `repoUpdate` nothing will finish.
 */
export function localModeHostingCleanup(
  row: Pick<Doc<'designSystems'>, 'devServer' | 'repoUpdate'>,
  now: number,
): Partial<Pick<Doc<'designSystems'>, 'devServer' | 'repoUpdate'>> | null {
  const patch: Partial<Pick<Doc<'designSystems'>, 'devServer' | 'repoUpdate'>> = {};
  if (row.devServer) patch.devServer = undefined;
  const update = row.repoUpdate;
  if (update && (update.status === 'queued' || update.status === 'running')) {
    patch.repoUpdate = { ...update, status: 'failed', completedAtMs: now, error: LOCAL_MODE_UPDATE_STOPPED };
  }
  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * What an update fetches: the repo, branch, manifest path and commit, and the
 * git connection whose credential it fetches with.
 */
export type RepoUpdateTarget = {
  repo: string;
  branch?: string;
  path: string;
  commit?: string;
  connectionId?: string;
};

/**
 * The target for a design system's current repository, or `null` when it is
 * not connected to one. `commit` is the commit asked for, when the caller
 * knows it. GitHub repo names and host names ignore case, so they are
 * compared in lower case.
 */
export function repoUpdateTarget(
  row: Pick<Doc<'designSystems'>, 'repoSource' | 'manifestPath'>,
  commit?: string,
): RepoUpdateTarget | null {
  const source = row.repoSource;
  if (!source || (source.kind !== 'github' && source.kind !== 'git')) return null;
  const repo =
    source.kind === 'github'
      ? source.repo && `github:${source.repo.toLowerCase()}`
      : source.host && source.repoPath && `git:${source.host.toLowerCase()}/${source.repoPath}`;
  if (!repo) return null;
  return {
    repo,
    branch: source.ref || undefined,
    path: row.manifestPath ?? 'statecraft.yaml',
    commit: commit || undefined,
    ...(source.kind === 'git' && source.connectionId ? { connectionId: source.connectionId } : {}),
  };
}

function sameTarget(a: RepoUpdateTarget | undefined, b: RepoUpdateTarget | null): boolean {
  return (
    !!a &&
    !!b &&
    a.repo === b.repo &&
    (a.branch ?? '') === (b.branch ?? '') &&
    a.path === b.path &&
    (a.commit ?? '') === (b.commit ?? '') &&
    (a.connectionId ?? '') === (b.connectionId ?? '')
  );
}

/**
 * Ask the team server to fetch the repo, publish it and start its dev server.
 * Does nothing in Local mode.
 *
 * When an update is already queued or running for the same repo, branch,
 * manifest path, commit and git connection, the new request is skipped, so
 * one registration makes one clone. When any of these changed, the new
 * request replaces the old one, so a new branch, commit or credential wins:
 * the worker ignores the result of an attempt that is no longer current.
 *
 * Returns whether it queued an update.
 */
export async function queueRepoUpdate(
  ctx: Pick<MutationCtx, 'db'>,
  designSystemId: Id<'designSystems'>,
  userId: Id<'users'>,
  env: Record<string, string | undefined> = process.env,
  opts: { commit?: string } = {},
): Promise<boolean> {
  if (!repoUpdatesEnabled(env)) return false;
  const row = await ctx.db.get(designSystemId);
  if (!row) return false;
  const target = repoUpdateTarget(row, opts.commit);
  const current = row.repoUpdate;
  if (current && (current.status === 'queued' || current.status === 'running') && sameTarget(current.target, target)) {
    return false;
  }
  await ctx.db.patch(designSystemId, {
    repoUpdate: {
      status: 'queued',
      requestedAtMs: Date.now(),
      requestedBy: userId,
      ...(target ? { target } : {}),
    },
  });
  return true;
}
