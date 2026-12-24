// PR-review run dispatcher. Mirrors `services/journey-worker/src/index.ts`'s
// journey-import processRun but for PR-review runs:
//
//   1. Boot turn + claim phase already done by the caller (round-robin in
//      index.ts).
//   2. Resolve GitHub access token for the user behind the PR-review's API
//      token; fetch PR metadata + diff via REST.
//   3. Shallow-clone the repo at the PR's headSha.
//   4. Run the dedicated survey agent (surveyAgent.ts), which proposes one or
//      more affected journeys.
//   5. Spawn one journey-import child per proposed journey via the
//      service-token-gated `prReviewRuns.spawnJourneyImportChild` mutation.
//      Each child carries `targetedJourney.name = "PR #N: <journey>"` so the
//      resulting project is identifiable in the workspace list.
//   6. Poll the children until they all reach a terminal state
//      (idle/done/failed). Collect their projectIds into `previewLinks`.
//   7. Mark the PR-review run done.

import { githubAppConfigured, noGithubCredentialMessage } from '../githubRemedy.js';
import { promises as fs } from 'node:fs';
import {
  RepoCloneError,
  credentialFrom,
  shallowCloneRepo,
  type ClonedRepo,
} from '../repoIngest/git.js';
import {
  PrApiError,
  fetchPrDiff,
  fetchPrMetadata,
  parseDiffFiles,
  type PrMetadata,
  assessDiffCoverage,
} from './prApi.js';
import { readLocalChange, reviewProjectName } from './localChange.js';
import { localFolderPathFor } from '../localFolder.js';
import { runPrSurvey } from './surveyAgent.js';
import { buildSurveyPrompt, buildSurveyUserMessage } from './prompts.js';
import { detectDsSourceChange } from './dsDiffCheck.js';
import {
  MAX_ADDED_RENDERS,
  changedComponents,
  componentTagNames,
  journeysUsingChangedComponents,
  limitAddedRenders,
} from './componentUse.js';
import { readProjectFromYjs } from '../outbound/readProject.js';
import { log } from '../log.js';
import type { RepoCredential } from '../../../../backend/lib/repoCredential.js';
import { parseOwnerRepo, parseRepoPath } from '../../../../backend/lib/repoPath.js';
import { githubHost } from '../../../../backend/lib/providerUrls.js';
import {
  isStaleAttemptError,
  type BackendClientWrapper,
  type ClaimedPrReviewRun,
} from '../backendClient.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { describeError } from '../errors.js';
import { recordFailure } from '../failRun.js';
import { fetchRunKey } from '../runKey.js';
import { setRunQueued } from '../runEnvelope.js';

// How long the run waits for the DS build child, and how long it waits for
// the next render child to end. When that time passes, the run is done with
// whatever children did finish. Real renders typically take 30–120s; the cap
// of 30 minutes bounds a stuck child without livelocking the PR-review run.
const CHILD_POLL_MAX_MS = 30 * 60_000;
const CHILD_POLL_INTERVAL_MS = 2_000;

/**
 * The time limit on waiting for render children. Renders on a coding agent
 * run 1 at a time, so the last one may start long after the first. The
 * clock restarts each time another child ends. The limit then counts 1
 * render's time, not its siblings' as well.
 */
export function renderWaitLimit(start: number, maxMs = CHILD_POLL_MAX_MS) {
  let since = start;
  let ended = 0;
  return {
    /** True when no child has ended for longer than `maxMs`. */
    passed(endedCount: number, now: number): boolean {
      if (endedCount > ended) {
        ended = endedCount;
        since = now;
      }
      return now - since > maxMs;
    },
  };
}

export async function processPrReviewRun(args: {
  client: BackendClientWrapper;
  serviceToken: string;
  workerName: string;
  run: ClaimedPrReviewRun;
  /**
   * Called with `true` while this run only polls its children and `false` when
   * it resumes work. The worker does not count a waiting parent against
   * `MAX_PARALLEL_RUNS`, so the children it waits on can always be claimed.
   * Without this, enough parents at once fill every slot and their children
   * stay queued until the parents time out.
   */
  setWaiting?: (waiting: boolean) => void;
}): Promise<void> {
  const { client, serviceToken, workerName, run } = args;
  const setWaiting = args.setWaiting ?? (() => {});
  // Captured at claim time. Every write-side mutation threads this so
  // mid-flight writes get fenced if a newer push re-claims the row. See
  // `backend/prReviewRuns.ts` ERROR_CODES.STALE_ATTEMPT.
  const attemptId = run.attemptId;

  log.info('claimed pr-review run', {
    runId: run._id,
    repo: run.repo,
    prNumber: run.prNumber,
    headSha: run.headSha.slice(0, 7),
    workspaceId: run.workspaceId,
    attemptId,
  });

  // On a re-run (push to same PR), prior turns are still in the table
  // because we want the editor's transcript view to show history across
  // pushes. Seed `next` past the max prior index so this run's appends
  // don't collide with the previous attempt's turns at indices 0,1,2,…
  let nextTurnIndex = 0;
  try {
    const prior = await client.raw.query(client.api.prReviewRuns.getTurnsForRun, {
      serviceToken,
      runId: run._id,
    });
    if (prior.length > 0) {
      const maxIdx = prior.reduce(
        (m: number, t: { turnIndex: number }) => (t.turnIndex > m ? t.turnIndex : m),
        -1,
      );
      nextTurnIndex = maxIdx + 1;
    }
  } catch (err) {
    log.error('pr-review seed turnIndex failed (using 0)', {
      runId: run._id,
      error: String(err),
    });
  }
  const turnIndex = { next: nextTurnIndex };

  // Boot turn.
  try {
    await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'worker_claimed',
        worker: workerName,
        repo: run.repo,
        prNumber: run.prNumber,
        headSha: run.headSha,
      }),
    });
  } catch (err) {
    log.error('pr-review boot turn append failed', { runId: run._id, error: String(err) });
    return;
  }

  // The run owner's own Anthropic key, or else the server's shared key.
  const { apiKey: runApiKey } = await fetchRunKey(client, serviceToken, run._id);

  let prMetadata: PrMetadata;
  let diffText: string;
  let cloned: ClonedRepo;
  if (run.localCheckout) {
    // `statecraft pr-review`: the change is a checkout on this machine. Read
    // it in place. Nothing is fetched from the host and nothing is cloned.
    const folder = localFolderPathFor({ folderLocalPath: run.localCheckout.path });
    if (!folder) {
      await fail(client, serviceToken, run._id, attemptId, turnIndex, 'local_checkout_unavailable',
        'This review reads a folder on the computer that started it, so it runs only in Local mode.');
      return;
    }
    try {
      const local = await readLocalChange({
        folder,
        baseSha: run.baseSha,
        baseRef: run.localCheckout.baseRef,
        headSha: run.headSha,
        prNumber: run.prNumber,
      });
      prMetadata = local.prMetadata;
      diffText = local.diffText;
      // The user's own checkout: kept, so the clean-up below leaves it alone.
      cloned = { repoRoot: local.repoRoot, kept: true, cleanup: async () => {} };
    } catch (err) {
      await fail(client, serviceToken, run._id, attemptId, turnIndex, 'local_checkout_unreadable',
        err instanceof Error ? err.message : String(err));
      return;
    }
  } else {
    // -- Resolve the repo credential ---------------------------------------------
    let accessToken: string;
    let credentialResult: RepoCredential | null = null;
    try {
      const result = await client.getRepoCredentialForPrReviewRun(serviceToken, run._id);
      credentialResult = result;
      if (!result) {
        await fail(client, serviceToken, run._id, attemptId, turnIndex, 'repo_not_connected',
          run.provider !== 'gitlab'
            ? `The user who made this token has no credential for this repository. ${noGithubCredentialMessage(await githubAppConfigured(client))}`
            : `The user who made this token has no credential for ${run.host ?? 'gitlab.com'}. Add one under Account → Integrations. Then try again.`);
        return;
      }
      if (result.requiresReconnect) {
        await fail(client, serviceToken, run._id, attemptId, turnIndex, 'repo_scope_insufficient',
          "The credential for this repository can't be used — a suspended GitHub App installation, a repo no longer in its selected set, or a connection that needs reconnecting. Fix it under Account → Integrations and retry.");
        return;
      }
      accessToken = result.accessToken;
    } catch (err) {
      await fail(client, serviceToken, run._id, attemptId, turnIndex, 'repo_credential_fetch_failed',
        `Failed to resolve the repository credential: ${String(err)}`);
      return;
    }

    // -- Resolve where this change lives -----------------------------------------
    // Issue #207 Phase 3. `provider` absent means github, so every existing run
    // takes the identical path. The credential above already resolved against
    // the same coordinates, so a mismatch here would indicate a bug rather than
    // a configuration problem.
    const provider = run.provider ?? 'github';
    const host = provider === 'gitlab' ? (run.host ?? 'gitlab.com') : githubHost();
    const parsedPath = provider === 'gitlab' ? parseRepoPath(run.repo) : parseOwnerRepo(run.repo);
    const repoPath = parsedPath ? run.repo.trim() : null;
    if (!repoPath) {
      await fail(client, serviceToken, run._id, attemptId, turnIndex, 'invalid_repo',
        provider === 'gitlab'
          ? `repo must be a project path like group/project (got: ${run.repo}).`
          : `repo must be in "owner/name" form (got: ${run.repo}).`);
      return;
    }
    const prSource = { provider, host, repoPath, prNumber: run.prNumber, accessToken } as const;

    // -- Fetch PR metadata + diff -----------------------------------------------
    try {
      await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
        currentPhase: 'fetching_pr_data',
      });
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'fetching_pr_data' }),
      });
      [prMetadata, diffText] = await Promise.all([
        fetchPrMetadata(prSource),
        fetchPrDiff(prSource),
      ]);
    } catch (err) {
      const kind = err instanceof PrApiError ? `pr_api_${err.status}` : 'pr_api_unknown';
      await fail(client, serviceToken, run._id, attemptId, turnIndex, kind,
        err instanceof Error ? err.message : String(err));
      return;
    }

    // -- Clone repo at headSha ---------------------------------------------------
    await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
      currentPhase: 'cloning_repo',
    });
    await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'cloning_repo',
        repo: run.repo,
        ref: run.headSha,
      }),
    });

    try {
      cloned = await shallowCloneRepo({
        host,
        repoPath,
        ref: run.headSha,
        credential: credentialFrom(credentialResult),
        // Per-run cache dir; PR-review uses a `pr-` prefix to avoid colliding
        // with a journey-import clone of the same repo on the same machine.
        runId: `pr-${run._id}`,
      });
      for (const note of cloned.notes ?? []) {
        await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'message',
          content: note,
        });
      }
    } catch (err) {
      const kind = err instanceof RepoCloneError ? `repo_clone_${err.kind}` : 'repo_clone_unknown';
      await fail(client, serviceToken, run._id, attemptId, turnIndex, kind,
        err instanceof Error ? err.message : String(err));
      return;
    }
  }
  const repoRoot = cloned.repoRoot;

  // -- Survey phase ------------------------------------------------------------
  try {
    await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
      status: 'surveying',
      currentPhase: 'agent_surveying',
    });
    await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'agent_surveying',
        changedFiles: prMetadata.changedFiles,
      }),
    });

    const parsedDiff = parseDiffFiles(diffText);
    // The host may hand us only part of the change. A truncated diff parses
    // perfectly cleanly, so this is the only place it can be caught. Record
    // it on the run and tell the agent, since a survey of half a PR that
    // doesn't know it's half a PR reports its findings as complete.
    const coverage = assessDiffCoverage(parsedDiff, prMetadata);
    if (coverage.partial) {
      log.warn('pr diff is partial', {
        runId: String(run._id),
        parsedFiles: coverage.parsedFiles,
        reportedFiles: coverage.reportedFiles,
      });
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: 'agent_surveying',
          partialDiff: true,
          parsedFiles: coverage.parsedFiles,
          reportedFiles: coverage.reportedFiles,
        }),
      });
    }
    // Repo-relative paths the PR changed, threaded onto each render child so
    // the extract agent + worker can flag the frames the PR touched.
    const prChangedFilePaths = parsedDiff.map((f) => f.path);
    const systemPrompt = buildSurveyPrompt({
      pr: prMetadata,
      repoLabel: run.repo,
      framework: run.framework,
      scope: run.scope ?? null,
      previousJourneys: run.previousJourneys.map((j) => ({
        slug: j.slug,
        projectId: String(j.projectId),
      })),
      changedFilePaths: parsedDiff.map((f) => f.path),
      partialDiffReason: coverage.reason,
    });
    const userMessage = buildSurveyUserMessage({
      repoLabel: run.repo,
      prNumber: run.prNumber,
    });

    const surveyResult = await runPrSurvey({
      anthropicApiKey: runApiKey,
      systemPrompt,
      userMessage,
      repoRoot,
      diffText,
      client,
      serviceToken,
      runId: run._id,
      attemptId,
      turnIndex,
    });


    // If the survey bailed because a newer push superseded us, exit cleanly
    // without touching the row, since the new attempt owns it. We bail out
    // before the appendTurn below so we don't get fenced by the mutation and
    // have to swallow STALE_ATTEMPT inline. Children spawned earlier in this
    // attempt are cancelled so they don't keep rendering against the old
    // headSha.
    if (surveyResult.superseded) {
      log.info('pr-review survey returned superseded; exiting', {
        runId: run._id,
        attemptId,
      });
      await client.cancelPrReviewChildren(serviceToken, run._id).catch((err) => {
        log.error('cancel cascade on survey-superseded failed', {
          runId: run._id,
          error: String(err),
        });
      });
      return;
    }

    try {
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: surveyResult.cancelled ? 'cancelled' : 'survey_complete',
          iterations: surveyResult.iterations,
          stopReason: surveyResult.stopReason,
          proposedJourneys: surveyResult.journeys.length,
        }),
      });
    } catch (err) {
      if (isStaleAttemptError(err)) {
        log.info('pr-review post-survey appendTurn fenced; exiting', {
          runId: run._id,
          attemptId,
        });
        return;
      }
      throw err;
    }

    if (surveyResult.cancelled) {
      await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
        status: 'failed',
        currentPhase: 'cancelled',
        lastError: 'PR review survey was cancelled before completion.',
      });
      await client.cancelPrReviewChildren(serviceToken, run._id).catch((err) => {
        log.error('cancel cascade on cancelled survey failed', {
          runId: run._id,
          error: String(err),
        });
      });
      return;
    }

    // Every journey that uses a changed component is affected, whatever the
    // survey agent proposed. See `componentUse.ts`.
    const forcedJourneys = await journeysUsingChangedComponentsForRun(
      client,
      serviceToken,
      run._id,
      prChangedFilePaths,
      new Set(surveyResult.journeys.map((j) => j.slug)),
    );
    // Every one of them stays in the list of affected journeys, but only the
    // first `MAX_ADDED_RENDERS`, the ones that use the most changed
    // components, are rendered.
    const { render: forcedRenders, notRendered } = limitAddedRenders(forcedJourneys);
    if (forcedJourneys.length > 0) {
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: 'component_use_check',
          journeys: forcedJourneys.map((j) => j.slug),
          rendered: forcedRenders.map((j) => j.slug),
          notRendered: notRendered.map((j) => j.slug),
          renderLimit: MAX_ADDED_RENDERS,
        }),
      });
    }
    if (notRendered.length > 0) {
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: `${forcedJourneys.length} more journeys use a changed component. Statecraft renders at most ${MAX_ADDED_RENDERS} of them, starting with the ones that use the most changed components. Also affected, but not rendered: ${notRendered.map((j) => j.name).join(', ')}.`,
      });
    }
    const affected = [...surveyResult.journeys, ...forcedJourneys];
    const journeys = [...surveyResult.journeys, ...forcedRenders];

    // Persist every affected journey, rendered or not. The next push's row
    // carries the rendered ones as `previousJourneys` for slug continuity.
    await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
      surveyedJourneys: affected,
      notRenderedJourneys: notRendered.map((j) => ({ slug: j.slug, name: j.name })),
    });

    if (journeys.length === 0) {
      // Nothing to render is a valid outcome (CI-only PR, internal refactor
      // with no UI surface). Surface it clearly.
      await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
        status: 'done',
        currentPhase: 'no_journeys_affected',
        previewLinks: [],
      });
      log.info('pr review: no affected journeys', { runId: run._id });
      return;
    }

    // -- DS-build phase (conditional) ------------------------------------------
    // PR-review v2 uses a runner-side build path. If the GitHub Action runner
    // did the build itself (via `mintEphemeralPublishToken` + `statecraft
    // publish` before the action's create-run POST), `_createFromHttp`
    // pre-populated `dsRowOverrideId` and the worker-side build is skipped
    // entirely. The runner uses the customer's exact CI environment (their
    // pnpm version, their lockfile, their `.npmrc`), which avoids the
    // runtime-mismatch class of bug that broke calendly under our Fly
    // worker's corepack pnpm-10.
    //
    // For v1 callers (no `buildMode` field) and explicit `'worker'`, fall
    // through to the legacy build branch: dsDiffCheck → spawnDsBuildChild →
    // poll. The legacy branch stays in place during the 90-day v1
    // deprecation window so older `pr-review-action@v1` clients keep
    // working; once telemetry shows no `buildMode !== 'runner'` rows for 30
    // days, a follow-up PR deletes everything in the `else` branch below and
    // the `dsDiffCheck` import + file.
    let designSystemIdForChildren: Id<'designSystems'> | undefined;
    if (run.buildMode === 'runner') {
      designSystemIdForChildren = run.dsRowOverrideId ?? undefined;
      log.info('pr-review skipping ds diff check (runner mode)', {
        runId: run._id,
        dsRowOverrideId: designSystemIdForChildren,
      });
    } else {
    // If the PR touched design-system source, the DS bundle has to be
    // rebuilt from the PR's checkout into an ephemeral row before the render
    // children spawn. Otherwise the agent's component palette and the bundle
    // both come from the last-published, stale workspace DS and the new
    // components in the PR are invisible. See `dsDiffCheck.ts`.
    // A review of a local checkout builds that folder in place, so the
    // change does not have to be on the host.
    //
    // The build child runs the existing `processPublishRun` path against the
    // PR's headSha. On done, it patches the parent's `dsRowOverrideId` so
    // this poll loop picks it up. On failure, the whole PR-review fails,
    // since there is no point spawning render children that can't see the
    // new components.
    const dsDiff = await detectDsSourceChange({
      repoRoot,
      parsedDiff,
      canonicalGeneratedStatecraftYaml: null,
    });
    log.info('pr-review ds diff check', {
      runId: run._id,
      needsBuild: dsDiff.needsBuild,
      reason: dsDiff.reason,
    });
    if (dsDiff.needsBuild) {
      await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: 'spawning_ds_build',
          reason: dsDiff.reason,
        }),
      });
      try {
        await client.spawnPrReviewDsBuildChild(serviceToken, run._id, attemptId);
      } catch (err) {
        if (isStaleAttemptError(err)) return;
        await fail(
          client,
          serviceToken,
          run._id,
          attemptId,
          turnIndex,
          'ds_build_spawn_failed',
          `Failed to spawn DS-build child: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }

      // Poll DS-build child via the parent-side rollup. `dsBuildStatus`
      // transitions building → done|failed; `dsRowOverrideId` is patched in
      // by `completePublishRun` on success. Same supersession + cancel
      // checks as the render-phase poll loop below.
      const dsStart = Date.now();
      setWaiting(true);
      while (true) {
        const status = await client.getPrReviewRunStatus(serviceToken, run._id);
        if (!status) {
          await fail(
            client,
            serviceToken,
            run._id,
            attemptId,
            turnIndex,
            'unexpected_state',
            'PR-review row disappeared during DS-build poll.',
          );
          return;
        }
        if (status.status === 'cancel_requested') {
          await client.cancelPrReviewChildren(serviceToken, run._id).catch((e) => {
            log.error('cancel cascade during ds-build poll failed', {
              runId: run._id,
              error: String(e),
            });
          });
          try {
            await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
              status: 'failed',
              currentPhase: 'cancelled_during_ds_build',
              lastError: 'PR review was cancelled during DS build.',
            });
          } catch (err) {
            if (!isStaleAttemptError(err)) throw err;
          }
          return;
        }
        if (status.attemptId !== null && status.attemptId !== attemptId) {
          log.info('pr-review run superseded during ds-build; exiting', {
            runId: run._id,
            captured: attemptId,
            current: status.attemptId,
          });
          await client.cancelPrReviewChildren(serviceToken, run._id).catch((e) => {
            log.error('cancel cascade on ds-build supersession failed', {
              runId: run._id,
              error: String(e),
            });
          });
          return;
        }
        if (status.dsBuildStatus === 'failed') {
          await fail(
            client,
            serviceToken,
            run._id,
            attemptId,
            turnIndex,
            'ds_build_failed',
            status.lastError ?? 'Design system build failed (no error captured).',
          );
          return;
        }
        if (status.dsBuildStatus === 'done') {
          designSystemIdForChildren = status.dsRowOverrideId ?? undefined;
          await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
            turnIndex: turnIndex.next++,
            role: 'system',
            kind: 'phase',
            content: JSON.stringify({
              phase: 'ds_build_complete',
              ephemeralDsId: String(designSystemIdForChildren ?? ''),
            }),
          });
          break;
        }
        if (Date.now() - dsStart > CHILD_POLL_MAX_MS) {
          await fail(
            client,
            serviceToken,
            run._id,
            attemptId,
            turnIndex,
            'ds_build_timeout',
            `DS build did not finish within ${Math.round(CHILD_POLL_MAX_MS / 1000)}s.`,
          );
          return;
        }
        await sleep(CHILD_POLL_INTERVAL_MS);
      }
      setWaiting(false);
    }
    } // end legacy worker-side ds-build branch (else of buildMode==='runner')

    // -- Rendering phase: spawn one journey-import child per surveyed journey
    await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
      status: 'rendering',
      currentPhase: 'spawning_renderers',
    });
    await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'spawning_renderers',
        count: journeys.length,
        journeys: journeys.map((j) => j.slug),
      }),
    });

    // Slug → projectId from the prior push for this PR. Looked up per
    // spawn so the journey-import worker can render into the previous
    // project instead of minting a duplicate. URLs in the PR comment
    // stay stable across pushes; old content is cleared atomically before
    // the new extract starts.
    const previousProjectBySlug = new Map<string, Id<'projects'>>();
    for (const prev of run.previousJourneys) {
      previousProjectBySlug.set(prev.slug, prev.projectId);
    }

    const childRunIds: Array<{
      childRunId: Id<'runs'>;
      slug: string;
      journeyName: string;
    }> = [];
    for (const journey of journeys) {
      // Project name is the user-facing identifier in the workspace list.
      const projectName = reviewProjectName(run.prNumber, journey.name);
      const preexistingProjectId = previousProjectBySlug.get(journey.slug);
      try {
        const { childRunId } = await client.spawnPrReviewJourneyChild(
          serviceToken,
          run._id,
          attemptId,
          projectName,
          journey.summary,
          journey.keyFiles,
          prChangedFilePaths,
          preexistingProjectId,
          designSystemIdForChildren,
        );
        childRunIds.push({ childRunId, slug: journey.slug, journeyName: journey.name });
      } catch (err) {
        log.error('spawn child failed', {
          runId: run._id,
          journeySlug: journey.slug,
          error: String(err),
        });
        await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'message',
          content: `Failed to spawn render run for journey "${journey.slug}": ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    if (childRunIds.length === 0) {
      await fail(client, serviceToken, run._id, attemptId, turnIndex, 'no_children_spawned',
        'Survey proposed journeys but no render runs could be spawned.');
      return;
    }

    // -- Poll children until terminal -----------------------------------------
    await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'awaiting_renders',
        childCount: childRunIds.length,
      }),
    });

    const start = Date.now();
    const waitLimit = renderWaitLimit(start);
    let lastReportedCount = -1;
    // `cancel_requested` is included so a child that's been cancelled
    // individually doesn't spin-wait until CHILD_POLL_MAX_MS. journeyImports'
    // `cancel_requested` is itself a non-terminal transient state, but for
    // the PR-review parent's accounting, the child is effectively done.
    const terminalStatuses = new Set([
      'idle',
      'done',
      'failed',
      'cancel_requested',
    ]);
    // Every exit from this loop returns, and the worker stops counting the run
    // when it ends, so there is no matching `setWaiting(false)`. The run's
    // own time limit also stops while it waits, because renders on a coding
    // agent run 1 at a time. `waitLimit` and the run's wall-clock limit still
    // end a wait that stops moving.
    setWaiting(true);
    setRunQueued(true);
    while (true) {
      // Combined cancel + supersession check. If a newer push to the same PR
      // bumped attemptId on the row, this worker is now stale — exit before
      // we waste another poll round-trip (and before we'd be fenced on the
      // next write anyway).
      const status = await client.getPrReviewRunStatus(serviceToken, run._id);
      if (status?.status === 'cancel_requested') {
        try {
          await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
            status: 'failed',
            currentPhase: 'cancelled_during_render',
            lastError: 'PR review was cancelled while children were rendering.',
          });
        } catch (err) {
          if (!isStaleAttemptError(err)) throw err;
        }
        await client.cancelPrReviewChildren(serviceToken, run._id).catch((err) => {
          log.error('cancel cascade failed', { runId: run._id, error: String(err) });
        });
        return;
      }
      if (status && status.attemptId !== null && status.attemptId !== attemptId) {
        log.info('pr-review run superseded; exiting', {
          runId: run._id,
          captured: attemptId,
          current: status.attemptId,
        });
        // Children of this attempt are now wrong-headSha, so cancel them
        // rather than let them keep rendering. The new attempt will spawn
        // its own.
        await client.cancelPrReviewChildren(serviceToken, run._id).catch((err) => {
          log.error('cancel cascade on supersession failed', {
            runId: run._id,
            error: String(err),
          });
        });
        return;
      }

      const results = await client.getPrReviewChildJourneyImportProjects(
        serviceToken,
        run._id,
        childRunIds.map((c) => c.childRunId),
      );
      const terminalCount = results.filter((r) => terminalStatuses.has(r.status)).length;
      if (terminalCount !== lastReportedCount) {
        lastReportedCount = terminalCount;
        await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'phase',
          content: JSON.stringify({
            phase: 'render_progress',
            terminalCount,
            totalCount: results.length,
          }),
        });
      }
      if (terminalCount === results.length) {
        // All done.
        const previewLinks = results
          .map((r) => {
            if (r.status === 'failed' || r.status === 'cancel_requested') return null;
            const meta = childRunIds.find((c) => c.childRunId === r.runId);
            if (!meta || !r.projectId || !r.projectSlug) return null;
            return {
              projectId: r.projectId,
              slug: meta.slug,
              journeyName: r.projectName ?? meta.journeyName,
            };
          })
          .filter((p): p is NonNullable<typeof p> => p !== null);
        const failedCount = results.filter((r) => r.status === 'failed').length;
        await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
          status: 'done',
          currentPhase: failedCount > 0 ? 'done_with_failures' : 'done',
          previewLinks,
        });
        await client.appendPrReviewTurn(serviceToken, run._id, attemptId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'phase',
          content: JSON.stringify({
            phase: 'done',
            previewCount: previewLinks.length,
            failedCount,
          }),
        });
        log.info('pr review done', {
          runId: run._id,
          previewCount: previewLinks.length,
          failedCount,
        });
        return;
      }
      if (waitLimit.passed(terminalCount, Date.now())) {
        // Timeout: surface whatever children did complete and stop.
        const previewLinks = results
          .map((r) => {
            if (r.status === 'failed' || r.status === 'cancel_requested') return null;
            const meta = childRunIds.find((c) => c.childRunId === r.runId);
            if (!meta || !r.projectId || !r.projectSlug) return null;
            return {
              projectId: r.projectId,
              slug: meta.slug,
              journeyName: r.projectName ?? meta.journeyName,
            };
          })
          .filter((p): p is NonNullable<typeof p> => p !== null);
        await client.updatePrReviewRun(serviceToken, run._id, attemptId, {
          status: 'done',
          currentPhase: 'timeout',
          lastError: `Timed out after ${Math.round((Date.now() - start) / 1000)}s waiting for children (${terminalCount}/${results.length} terminal).`,
          previewLinks,
        });
        log.info('pr review timeout', {
          runId: run._id,
          terminalCount,
          total: results.length,
          previewLinks: previewLinks.length,
        });
        return;
      }
      await sleep(CHILD_POLL_INTERVAL_MS);
    }
  } catch (err) {
    log.error('pr review run error', { runId: run._id, error: String(err) });
    await fail(client, serviceToken, run._id, attemptId, turnIndex, 'unexpected_error',
      `PR review failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    try {
      await cloned.cleanup();
    } catch (err) {
      log.error('pr-review repo cleanup failed', { runId: run._id, error: String(err) });
    }
    // The repo dir is gone; force-rm in case cleanup hooks left anything.
    // A kept checkout belongs to the next run, so leave it.
    if (!cloned.kept) {
      try {
        await fs.rm(repoRoot, { recursive: true, force: true });
      } catch {
        // Best-effort.
      }
    }
    // Delete the ephemeral PR-scoped DS row (no-op if this run didn't spawn
    // one). Best-effort: a failure here just means the safety-net cron in
    // `backend/crons.ts` will pick it up on the next sweep.
    try {
      await client.cleanupPrReviewEphemeralDs(serviceToken, run._id);
    } catch (err) {
      log.error('pr-review ephemeral DS cleanup failed', {
        runId: run._id,
        error: String(err),
      });
    }
  }
}

async function fail(
  client: BackendClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  attemptId: string,
  turnIndex: { next: number },
  phase: string,
  message: string,
): Promise<void> {
  // Children of a failed parent are cascaded to cancel_requested so they don't
  // keep rendering after their parent has bowed out. This runs unfenced and
  // outside the pass/fail split: an older attempt's children are wrong-headSha
  // either way, so cancelling them is correct even when this fail() turns out
  // to be the stale one.
  const cascade = async () => {
    await client.cancelPrReviewChildren(serviceToken, runId).catch((err) => {
      log.warn('pr-review: could not cancel the child runs of this review', {
        runId,
        error: describeError(err),
      });
    });
  };

  try {
    await recordFailure({
      label: 'pr-review',
      runId,
      phase,
      writeStatus: () =>
        client.updatePrReviewRun(serviceToken, runId, attemptId, {
          status: 'failed',
          currentPhase: phase,
          lastError: message,
        }),
      writeTranscript: () =>
        client.appendPrReviewTurn(serviceToken, runId, attemptId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'message',
          content: message,
        }),
    });
  } finally {
    await cascade();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The workspace's journeys on the run's design system that use a component
 * the change touched, and that the survey did not propose. A failed read is
 * logged and gives no journeys, so the survey's own answer still stands.
 */
async function journeysUsingChangedComponentsForRun(
  client: BackendClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  changedFiles: string[],
  proposedSlugs: Set<string>,
) {
  try {
    const listed = await client.raw.query(client.api.prReviewRuns.listDesignSystemJourneys, { serviceToken, runId });
    const changed = changedComponents(componentTagNames(listed.dsYaml), changedFiles);
    if (changed.size === 0 || listed.journeys.length === 0) return [];
    const withFrames = [];
    for (const j of listed.journeys) {
      if (proposedSlugs.has(j.slug)) continue;
      const read = await readProjectFromYjs({
        listIds: () =>
          client.raw.query(client.api.prReviewRuns.listJourneyYjsIds, { serviceToken, runId, projectId: j.projectId }),
        getBytes: (ids) =>
          client.raw.query(client.api.prReviewRuns.getJourneyYjsBytes, {
            serviceToken,
            runId,
            projectId: j.projectId,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ids: ids as any,
          }),
      });
      withFrames.push({ name: j.name, slug: j.slug, states: read.states });
    }
    const forced = journeysUsingChangedComponents(withFrames, changed, proposedSlugs);
    log.info('pr-review component use check', {
      runId,
      changedComponents: [...changed.keys()],
      forcedJourneys: forced.map((f) => f.slug),
    });
    return forced;
  } catch (err) {
    log.error('pr-review component use check failed', { runId, error: String(err) });
    return [];
  }
}
