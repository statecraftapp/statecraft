import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { internalMutation } from './_generated/server';
import { getRunOfKind, patchRun, type RunOf } from './lib/runs';

/**
 * Reconciles user notifications (in-app + email) for design-system import runs.
 * Call sites invoke `reconcile` whenever a run transitions; this module inspects
 * the row to decide whether a notification is owed. `notifiedPhase` provides
 * per-phase idempotency so duplicate or concurrent triggers send at most once.
 */

type Run = RunOf<'dsImport'>;

/**
 * Maps a run to its notifiable outcome: `failed` or `idle/render_check_failed` -> 'failed',
 * `idle/awaiting_publish_confirmation` -> 'ready'. `idle/cancelled` and `done` are silent
 * because the user initiated them directly.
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

/** Display label for a DS import run (kept local to avoid pulling in `activity.ts`). */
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

    // Skip PR-review child DS builds; they are CI infrastructure, not user-initiated imports.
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
      // App-relative for the in-app router; email builds its own absolute URL from SITE_URL.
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
