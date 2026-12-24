/**
 * The one publish gate for a design-system import run.
 *
 * A DS-import run's `status === 'idle'` is not a single state: it carries
 * three different outcomes on `currentPhase`, and only one of them has anything
 * staged to publish.
 *
 *   - `awaiting_publish_confirmation` — `markReadyForPublish` staged a validated
 *     manifest. Publishable.
 *   - `cancelled` — the worker exited at a cancel boundary (processRun.ts).
 *   - `render_check_failed` — the anti-dump backstop staged nothing on purpose.
 *
 * The run route read all three correctly; `backend/activity.ts` switched on
 * `status` alone and so offered a primary "Review & publish" button on cancelled
 * and non-rendering runs. Both surfaces now call these predicates rather than
 * the feed carrying a second copy of the three-way rule, free to drift again.
 *
 * Typed over a structural field subset rather than
 * `RunOf<'dsImport'>`, so the React route can import it without
 * pulling in the generated data model.
 */
export interface DsImportPublishFields {
  status: string;
  currentPhase?: string | null;
  generatedManifest?: unknown;
  finalDesignSystemId?: string | null;
}

/**
 * Would `publishToWorkspace` actually do something with this run? Mirrors that
 * mutation's own gate: a manifest is staged, nothing has been published from it
 * yet, and the render check did not veto the bundle.
 *
 * `failed` is included deliberately. A run that staged a manifest and then hit
 * a later failure is still publishable, so the run route's Publish button doubles
 * as a retry affordance.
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
 * The stronger claim: the run is parked, healthy, and the next move is the
 * user's. Only that earns a primary call-to-action ("Review & publish", the
 * Ready callout). Publishable is necessary but not sufficient, because a
 * cancelled or already-failed run should not be framed as waiting on you.
 */
export function isDsImportAwaitingReview(run: DsImportPublishFields): boolean {
  return (
    canPublishDsImportRun(run) &&
    run.status === 'idle' &&
    run.currentPhase !== 'cancelled'
  );
}
