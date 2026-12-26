/**
 * Publish predicates shared by the run route and activity feed.
 * Typed structurally so frontend code can import this without generated data model types.
 *
 * `status === 'idle'` covers three phases:
 * - `awaiting_publish_confirmation`: manifest staged and ready to publish
 * - `cancelled`: worker exited at a cancel boundary
 * - `render_check_failed`: render check vetoed staging
 */
export interface DsImportPublishFields {
  status: string;
  currentPhase?: string | null;
  generatedManifest?: unknown;
  finalDesignSystemId?: string | null;
}

/**
 * True when `publishToWorkspace` can publish this run (manifest staged, not yet
 * published, and not vetoed by `render_check_failed`). Includes `failed` so a
 * run that staged a manifest before a later error can still be published/retried.
 */
export function canPublishDsImportRun(run: DsImportPublishFields): boolean {
  return (
    (run.status === 'idle' || run.status === 'failed') &&
    !!run.generatedManifest &&
    !run.finalDesignSystemId &&
    run.currentPhase !== 'render_check_failed'
  );
}

/**
 * True when the run is idle, publishable, and not cancelled (used to show the
 * primary "Review & publish" action).
 */
export function isDsImportAwaitingReview(run: DsImportPublishFields): boolean {
  return (
    canPublishDsImportRun(run) &&
    run.status === 'idle' &&
    run.currentPhase !== 'cancelled'
  );
}
