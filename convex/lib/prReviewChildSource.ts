// Where a PR review's child runs read the change from.
//
// A review of a checkout on this machine (`statecraft pr-review`) reads that
// folder in place, as the review read it. The change may not be on the host
// yet, so neither the design system build nor the journey renders clone it.
// Any other review clones the repository at the change's head commit.

export interface PrReviewSourceFields {
  repo: string;
  provider?: 'github' | 'gitlab';
  host?: string;
  headSha: string;
  localCheckout?: { path: string; baseRef: string };
}

export type PrReviewChildSource =
  | { repoSource: { kind: 'folder'; label: string }; folderLocalPath: string }
  | {
      repoSource:
        | { kind: 'github'; repo: string; ref: string }
        | { kind: 'git'; host: string; repoPath: string; gitProvider: 'gitlab'; ref: string };
    };

export function prReviewChildSource(run: PrReviewSourceFields): PrReviewChildSource {
  if (run.localCheckout) {
    return { repoSource: { kind: 'folder', label: run.repo }, folderLocalPath: run.localCheckout.path };
  }
  if ((run.provider ?? 'github') === 'gitlab') {
    return {
      repoSource: {
        kind: 'git',
        host: run.host ?? 'gitlab.com',
        repoPath: run.repo,
        gitProvider: 'gitlab',
        ref: run.headSha,
      },
    };
  }
  return { repoSource: { kind: 'github', repo: run.repo, ref: run.headSha } };
}
