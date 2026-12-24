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
  localCheckout?: { path: string; baseRef: string; manifestPath?: string };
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

/**
 * A path inside a checkout, written with `/` and no leading `./`, or null when
 * it is empty, absolute or climbs out with `..`. Used for the manifest path of
 * a review of a checkout on this machine.
 */
export function checkoutRelativePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (trimmed === '' || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  const parts = trimmed.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.length === 0 || parts.some((p) => p === '..')) return null;
  return parts.join('/');
}

/**
 * The error when a PR review's design system build cannot find its manifest.
 * `recorded` is the path `statecraft pr-review --manifest` recorded, if any.
 */
export function prReviewManifestMissingMessage(recorded: string | undefined): string {
  if (recorded === undefined) {
    return (
      'The design system build found no `statecraft.yaml` at the root of the checkout. ' +
      'If the manifest is in a package folder, run `statecraft pr-review` with `--manifest <path>`.'
    );
  }
  const rel = checkoutRelativePath(recorded);
  if (rel === null) {
    return `The design system build cannot read \`${recorded}\`, because it is not inside the checkout.`;
  }
  return `The design system build found no manifest at \`${rel}\` in the checkout.`;
}
