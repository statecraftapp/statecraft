// Normalizes the `provider` component of `prReviewRuns.by_workspace_provider_repo_pr`
// and `designSystems.pendingPrReview` so GitHub PRs and GitLab MRs on same-named repos
// never collide on one row.
//
// GitHub rows store `undefined` (matching legacy rows without a `provider` field);
// writing `'github'` would fork in-flight PRs onto a second row. Callers use this
// for index reads/writes and `run.provider ?? 'github'` for display/dispatch.
export function prReviewProviderKey(
  provider: 'github' | 'gitlab' | undefined,
): 'gitlab' | undefined {
  return provider === 'gitlab' ? 'gitlab' : undefined;
}
