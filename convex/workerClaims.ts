// The worker's claim.
//
// `claimAny` walks `CLAIM_ORDER` and claims the oldest claimable row of the
// first queue that has one, in one mutation. It returns `{ kind, run, runToken }`,
// or null. `kind` names the worker's processor (`journey`, `ds`, `publish`, ...).
// `runToken` is a service token that works on this run only (`serviceTokens.ts`). `nextClaimable` reports which row that would be, so the worker can
// subscribe to it and claim only when it changes.
//
// Every claim stamps a fresh `attemptId`; worker writes are fenced on it. A
// queue the token is not scoped for is skipped rather than refused, so a
// single-scope token still works.
//
// See `.claude/docs/run-lifecycle.md`.

import { v } from '../server/runtime/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { mintRunToken, peekWorkerToken, requireWorkerToken } from './serviceTokens';
import { waitingForLocalFolder } from './lib/folderRelay';
import { waitsForAgentSibling } from './localAgentTasks';
import {
  WORKER_SCOPE,
  isCodingAgentRun,
  isRunOfKind,
  newAttemptId,
  patchRun,
  type RunKind,
  type RunOf,
  type RunPatch,
  type RunStatusOf,
} from './lib/runs';

interface ClaimSpec<K extends RunKind> {
  /** The worker's processor for this queue. */
  tag: string;
  kind: K;
  /** The status a claimable row is in. */
  from: RunStatusOf<K>;
  /** Extra condition on a row in `from`. Rows that fail it are skipped. */
  accept?: (row: RunOf<K>) => boolean;
  /** What the claim writes, besides `attemptId` and `updatedAt`. */
  patch: (row: RunOf<K>, now: number) => RunPatch<K>;
}

// Typed per entry, then stored as one list.
function claim<K extends RunKind>(spec: ClaimSpec<K>): ClaimSpec<RunKind> {
  return spec as unknown as ClaimSpec<RunKind>;
}

/**
 * Claim priority. The interactive imports first, the outbound agents next,
 * then the slower kinds, so a burst of component mints or preview builds never
 * starves the rest. PR review needs the `prreview:run` scope.
 */
export const CLAIM_ORDER: readonly ClaimSpec<RunKind>[] = [
  // A survey parent (no target, no parent) surveys; a targeted run or a survey
  // child builds.
  claim({
    tag: 'journey',
    kind: 'journeyImport',
    from: 'queued',
    patch: (row) => ({
      status:
        row.targetedJourney === undefined && row.parentRunId === undefined
          ? 'surveying'
          : 'building',
    }),
  }),
  // A refinement re-claim also goes back to `analyzing`.
  claim({ tag: 'ds', kind: 'dsImport', from: 'queued', patch: () => ({ status: 'analyzing' }) }),
  // A DS publish waits in `publishing` until a worker stamps
  // `publishingClaimedAtMs`, which is what makes it worker-held.
  claim({
    tag: 'publish',
    kind: 'dsImport',
    from: 'publishing',
    accept: (row) => row.publishingClaimedAtMs === undefined,
    patch: (_row, now) => ({ publishingClaimedAtMs: now, currentPhase: 'publishing_started' }),
  }),
  claim({
    tag: 'proposal',
    kind: 'proposal',
    from: 'queued',
    patch: () => ({ status: 'cloning_repo', currentPhase: 'worker_claimed' }),
  }),
  claim({
    tag: 'export',
    kind: 'export',
    from: 'queued',
    patch: () => ({ status: 'cloning_repo', currentPhase: 'worker_claimed' }),
  }),
  // A row with a project has been picked and builds; one without surveys.
  claim({
    tag: 'figma',
    kind: 'figmaImport',
    from: 'queued',
    patch: (row) => ({ status: row.projectId === undefined ? 'surveying' : 'building' }),
  }),
  // An extension capture is not claimable until its screenshot is attached
  // and `dispatchedAt` is set.
  claim({
    tag: 'trace',
    kind: 'trace',
    from: 'queued',
    accept: (row) => row.dispatchedAt !== undefined,
    patch: () => ({ status: 'capturing' }),
  }),
  claim({
    tag: 'componentImport',
    kind: 'componentImport',
    from: 'queued',
    patch: () => ({ status: 'building' }),
  }),
  claim({
    tag: 'previewBuild',
    kind: 'previewBuild',
    from: 'queued',
    patch: () => ({ status: 'building' }),
  }),
  claim({
    tag: 'prReview',
    kind: 'prReview',
    from: 'queued',
    patch: () => ({ status: 'cloning_repo', currentPhase: 'worker_claimed' }),
  }),
];

/** The oldest row in `spec`'s queue that a worker may claim, or null. */
async function firstClaimable(ctx: QueryCtx, spec: ClaimSpec<RunKind>) {
  const rows = ctx.db
    .query('runs')
    .withIndex('by_status_kind', (q) => q.eq('status', spec.from).eq('kind', spec.kind))
    .order('asc');
  for await (const row of rows) {
    if (!isRunOfKind(row, spec.kind)) continue;
    // The user's coding agent carries out these runs; see `agentRuns.ts`.
    if (isCodingAgentRun(row)) continue;
    if (spec.accept && !spec.accept(row)) continue;
    if (waitingForLocalFolder(row as Parameters<typeof waitingForLocalFolder>[0])) continue;
    // A picked journey or a PR review render waits while its coding agent
    // works on a sibling, so it does not hold a worker slot while it waits.
    if (await waitsForAgentSibling(ctx, row)) continue;
    return row;
  }
  return null;
}

async function claimNext(ctx: MutationCtx, spec: ClaimSpec<RunKind>) {
  const row = await firstClaimable(ctx, spec);
  if (!row) return null;
  const now = Date.now();
  const patch = { ...spec.patch(row, now), attemptId: newAttemptId(now), updatedAt: now };
  await patchRun(ctx, row._id, spec.kind, patch);
  return { ...row, ...patch };
}

export const claimAny = mutation({
  args: {
    serviceToken: v.string(),
    // Both retired. Accepted and ignored so an older worker still validates.
    hostKind: v.optional(v.union(v.literal('server'), v.literal('daemon'))),
    claimToken: v.optional(v.string()),
  },
  handler: async (ctx, { serviceToken }) => {
    const { scopes } = await requireWorkerToken(ctx, serviceToken);
    for (const spec of CLAIM_ORDER) {
      const scope = WORKER_SCOPE[spec.kind];
      if (!scopes.includes(scope)) continue;
      const run = await claimNext(ctx, spec);
      if (run) return { kind: spec.tag, run, runToken: await mintRunToken(ctx, run._id, scope) };
    }
    return null;
  },
});

/**
 * The id of the run `claimAny` would claim next, or null. The worker
 * subscribes to this and claims when it changes, so an idle worker makes no
 * calls. Reads only, so it never patches the token's `lastUsedAt`.
 */
export const nextClaimable = query({
  args: { serviceToken: v.string() },
  handler: async (ctx, { serviceToken }) => {
    const { scopes } = await peekWorkerToken(ctx, serviceToken);
    for (const spec of CLAIM_ORDER) {
      if (!scopes.includes(WORKER_SCOPE[spec.kind])) continue;
      const row = await firstClaimable(ctx, spec);
      if (row) return row._id;
    }
    return null;
  },
});
