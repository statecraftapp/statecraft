// The `provider` half of `prReviewRuns.by_workspace_provider_repo_pr`, and of
// the matching `designSystems.pendingPrReview` re-mint claim.
//
// Issue #207 put `provider` into the upsert key because `repo` alone is not a
// namespace: a GitHub PR #42 and a GitLab MR !42 on identically-named projects
// would otherwise land on one row, one review overwriting the other with no
// error.
//
// GitHub's key is `undefined` rather than `'github'`. Every `prReviewRuns` row
// written before #207 predates the column entirely, so it stores no provider at
// all, confirmed against prod 2026-07-22, where the live
// `statecraftapp/demo-northwind-pay` rows (PRs #6/#7/#8) carry no `provider`
// field. A Backend index compares `undefined` to `undefined`, so those rows keep
// matching a GitHub run only for as long as GitHub keeps writing `undefined`.
//
// That held only because the action omits `provider` from its request body and
// every write passed the argument through raw. The moment anything normalizes
// on write (`args.provider ?? 'github'` sits in the same file as a read-time
// default) every in-flight PR forks onto a second row, losing its
// `previousJourneys` slug mapping and its sticky comment continuity.
//
// Collapsing it here instead puts the rule in one place both the write and the
// read call. `'github'` and `undefined` become the same key, so the mismatch is
// unrepresentable rather than merely absent: an action that starts sending
// `provider: 'github'` explicitly is a no-op instead of a data split.
//
// Reads elsewhere still normalize the other way (`run.provider ?? 'github'`)
// when they want a provider to branch on. That is the display and dispatch
// question rather than the identity one, and the two stay separate.
export function prReviewProviderKey(
  provider: 'github' | 'gitlab' | undefined,
): 'gitlab' | undefined {
  return provider === 'gitlab' ? 'gitlab' : undefined;
}
