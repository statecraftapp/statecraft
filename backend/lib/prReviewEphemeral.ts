// How long a PR-review preview row (an ephemeral `designSystems` row) is kept
// after its run ends.

/** A runner-built preview that published is kept this long, so preview links stay viewable. */
export const PUBLISHED_PREVIEW_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** Any other preview is kept this long after its run ends, in case the worker is still finishing. */
export const UNPUBLISHED_PREVIEW_GRACE_MS = 60 * 60 * 1000;

/**
 * Whether the sweep keeps a preview row whose run has ended.
 *
 * A runner-built preview that published is the PR's snapshot, so it is kept
 * for `PUBLISHED_PREVIEW_TTL_MS`. A preview that never published shows
 * nothing, and its ended run will not publish it. Every project page then
 * logs that it "hasn't been published yet", so it is reaped after the short
 * grace period.
 */
export function keepEndedPreview(
  row: { publishedBundle?: unknown },
  run: { buildMode?: string; updatedAt: number },
  now: number,
): boolean {
  const keepFor =
    run.buildMode === 'runner' && row.publishedBundle !== undefined
      ? PUBLISHED_PREVIEW_TTL_MS
      : UNPUBLISHED_PREVIEW_GRACE_MS;
  return run.updatedAt > now - keepFor;
}

/**
 * Whether ending the run keeps its preview row. A runner-built preview that
 * published is kept for its preview links. One that never published is
 * deleted with the run's other leftovers.
 */
export function keepPreviewAtRunEnd(row: { publishedBundle?: unknown }, run: { buildMode?: string; updatedAt?: number }): boolean {
  return run.buildMode === 'runner' && row.publishedBundle !== undefined;
}
