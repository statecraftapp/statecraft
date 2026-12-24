import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { getRunOfKind, patchRun, type RunOf } from './lib/runs';

/**
 * Tells the user their design-system import needs them, or failed.
 *
 * This is a reconciler rather than a hook per call site. Terminal writes on
 * DS-import runs are spread across five files and nine sites (the
 * worker's generic `update`, `completePublishRun`, `failPublishRun`,
 * `markReadyForPublish`, the shared `_markRunFailedFromDispatch`, and a direct
 * `db.patch` in the PR-review cancel cascade), and nothing sits underneath all
 * of them. Two of the failure paths (the run envelope's crash report and the
 * boot sweep) can even fire against the same row moments apart.
 *
 * The call sites therefore decide nothing. They say "this row moved, look at
 * it", and this module decides from the row itself whether a notification is
 * owed, to whom, and whether it was already sent. Adding a fifth call site
 * later is safe by construction.
 *
 * The idempotency key is `notifiedPhase`: we only speak once per phase. That is
 * also why there is no rate limiter. The existing mailer buckets
 * (`rateLimits.ts`) are bound to the comment action rather than to `sendMail`,
 * and would be the wrong shape here anyway: the row itself bounds this path at
 * one email per run per outcome, however often anyone calls it.
 */

type Run = RunOf<'dsImport'>;

/**
 * Which outcome, if any, the user needs to hear about.
 *
 * `idle` is three different states discriminated on `currentPhase` (see
 * `backend/lib/dsImportPublish.ts`), so it cannot be treated as one thing:
 *
 * - `awaiting_publish_confirmation` — the agent finished and handed the run
 *   back. This is the outcome that unblocks work, and the row can sit here for
 *   days.
 * - `render_check_failed` — the agent built something that would not mount and
 *   deliberately staged nothing. A dead end, so it reads as a failure.
 * - `cancelled` — the user cancelled it, so they already know. Stay silent.
 *
 * `done` is also silent: reaching it requires the user to have pressed Publish,
 * so they are already looking at the result.
 */
function outcomeFor(run: Run): 'ready' | 'failed' | null {
  const phase = run.currentPhase ?? '';
  if (run.status === 'failed') return 'failed';
  if (run.status === 'idle') {
    if (phase === 'awaiting_publish_confirmation') return 'ready';
    if (phase === 'render_check_failed') return 'failed';
  }
  return null;
}

/**
 * What to call the import in a notification.
 *
 * Deliberately local rather than reusing `activity.ts`'s `normalizeDsImport`,
 * which derives the same label: that module is ~900 lines, and Backend charges a
 * function's whole import graph against the 1s cold-isolate budget. A four-line
 * helper costs less than importing it.
 */
function runTitle(run: Run): string {
  return (
    run.proposedConfig?.name ??
    run.repoSource.repo ??
    run.repoSource.repoPath ??
    run.repoSource.label ??
    'Design system import'
  );
}

export const reconcile = internalMutation({
  args: { runId: v.id('runs') },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, 'dsImport');
    if (!run) return;

    // PR-review spawns DS-build children whose `userId` is whoever triggered
    // the review, frequently CI and never someone waiting on an import. These
    // rows are infrastructure, and notifying on them would mail a person for
    // every pull request.
    if (run.prReviewParentId !== undefined) return;

    const outcome = outcomeFor(run);
    if (!outcome) return;

    const phase = run.currentPhase ?? '';
    if (run.notifiedPhase === phase) return;

    const title = runTitle(run);

    await ctx.db.insert('notifications', {
      userId: run.userId,
      kind: 'run',
      title:
        outcome === 'ready'
          ? `${title} is ready to publish`
          : `${title} could not be imported`,
      body:
        outcome === 'ready'
          ? 'The agent finished. Review what it found and publish it to the workspace.'
          : (run.lastError ?? 'The import stopped before it finished.'),
      // App-relative: the bell feeds this straight to the router, so an
      // absolute URL would break navigation. The email builds its own absolute
      // one from SITE_URL.
      href: `/w/${run.workspaceId}/design-system-import/${runId}`,
      read: false,
    });

    await ctx.scheduler.runAfter(0, internal.email.sendRunFinishedEmail, {
      runId,
      outcome,
      runName: title,
      errorMessage: outcome === 'failed' ? run.lastError : undefined,
    });

    await patchRun(ctx, runId, 'dsImport', { notifiedPhase: phase });
  },
});
