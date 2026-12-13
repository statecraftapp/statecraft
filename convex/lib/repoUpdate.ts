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

/** What an update fetches: the repo, branch, manifest path and commit. */
export type RepoUpdateTarget = {
  repo: string;
  branch?: string;
  path: string;
  commit?: string;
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
  };
}

function sameTarget(a: RepoUpdateTarget | undefined, b: RepoUpdateTarget | null): boolean {
  return (
    !!a &&
    !!b &&
    a.repo === b.repo &&
    (a.branch ?? '') === (b.branch ?? '') &&
    a.path === b.path &&
    (a.commit ?? '') === (b.commit ?? '')
  );
}

/**
 * Ask the team server to fetch the repo, publish it and start its dev server.
 * Does nothing in Local mode.
 *
 * When an update is already queued or running for the same repo, branch,
 * manifest path and commit, the new request is skipped, so one registration
 * makes one clone. When any of these changed, the new request replaces the
 * old one, so a new branch or commit wins: the worker ignores the result of
 * an attempt that is no longer current.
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
