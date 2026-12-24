// "What branches does this repo have?", for every host (issue #207).
//
// Its own module rather than a third export on `gitConnections.ts`, because it
// serves the GitHub App path as well and is not about connections. It answers
// the one question both import forms need answered before a run starts, and one
// endpoint answers it on every host: the git smart-HTTP ref advertisement. See
// `lib/refAdvertisement.ts` for why that is preferred over each host's REST
// API.
//
// There is no `if (github)` dispatch here. `resolveRepoCredential` already turns
// a `repoSource` into a credential on either arm, so this file only ever sees
// "a host, a path, and maybe a token", the same line `repoIngest/git.ts` draws
// on the worker side.

import { v } from '../server/runtime/values';
import { action } from './_generated/server';
import { internal } from './_generated/api';
import { fetchRefs, type AdvertisedRef, type RefFetchError, type RefsResult } from './lib/refAdvertisement';
import { resolveRepoCredential } from './lib/gitCredential';
import { hostOfRepoRef, pathOfRepoRef, type RepoRef } from './lib/repoCredential';
import { parseRepoPath } from './lib/repoPath';
import { checkGitHostForSsrf, gitHostOptions, isSshGitHost } from './lib/ssrfGuard';
import { runOnWorker } from './gitHostRequests';

export const listGitRefs = action({
  args: {
    // Mirrors `RepoRef`, the same shape the create mutations take, so the forms
    // hand this exactly what they're about to submit.
    source: v.object({
      kind: v.union(v.literal('github'), v.literal('git')),
      repo: v.optional(v.string()),
      host: v.optional(v.string()),
      repoPath: v.optional(v.string()),
      connectionId: v.optional(v.id('gitConnections')),
    }),
  },
  handler: async (
    ctx,
    { source },
  ): Promise<{
    refs: AdvertisedRef[];
    defaultBranch: string | null;
    truncated: boolean;
    error: RefFetchError | null;
  }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});

    const ref = source as RepoRef;
    const host = hostOfRepoRef(ref);
    const rawPath = pathOfRepoRef(ref);
    const empty = { refs: [] as AdvertisedRef[], defaultBranch: null, truncated: false };
    if (!host || !rawPath) return { ...empty, error: null };

    // Parse before anything else touches it: this path is interpolated into a
    // URL below, and `parseRepoPath` is the one gate that keeps traversal and
    // shell-hostile characters out of it.
    const parsed = parseRepoPath(rawPath);
    if (!parsed) return { ...empty, error: null };
    // Only the worker can reach an SSH host, with the user's own SSH setup.
    // The branch field stays free text.
    if (isSshGitHost(host)) return { ...empty, error: null };

    // The SSRF re-guard, run here rather than leaned on. `resolveRepoCredential`
    // does check the git arm, but it returns null for "no credential", which is
    // also the public-repo case we go on to fetch anonymously, so a null tells
    // us nothing about whether the guard ran. Cheap, and fails closed.
    if (!checkGitHostForSsrf(host, gitHostOptions(process.env)).ok) return { ...empty, error: 'unreachable' };

    // `contents: 'read'` + `scopeToRepo: false` is what the import family passes.
    // Match it: an install-wide read token preserves the existing "repo isn't in
    // this install → 404 → install-the-App" path, which a repo-scoped mint would
    // replace with a vaguer failure earlier.
    const credential = await resolveRepoCredential(ctx, userId, ref, {
      permissions: { contents: 'read' },
      scopeToRepo: false,
    });

    // A null credential, or one that needs reconnecting, is not fatal here.
    // Public repos advertise their refs to anyone, on every host, and both
    // import forms deliberately accept a public repo with nothing connected.
    // Falling through anonymously lets the branch picker work before you've
    // installed the App.
    //
    // With a token, the worker sends the request (`gitHostRequests.ts`). It
    // checks the addresses the host resolves to, which Backend cannot do.
    // Without one, Backend asks the host itself.
    let result: RefsResult;
    if (credential && credential.accessToken !== null) {
      // A picker shows a shorter list rather than an error, so a worker that
      // does not answer counts as an unreachable host.
      const answer = await runOnWorker(ctx, {
        kind: 'refs',
        target: host,
        repoPath: parsed.path,
        scheme: credential.scheme,
        username: credential.username,
        token: credential.accessToken,
      }).catch(() => null);
      if (!answer?.ok || answer.kind !== 'refs') return { ...empty, error: 'unreachable' };
      result = answer.refs;
    } else {
      result = await fetchRefs({ host, repoPath: parsed.path, credential: null });
    }
    if (!result.ok) return { ...empty, error: result.error };
    return { ...result.advertisement, error: null };
  },
});
