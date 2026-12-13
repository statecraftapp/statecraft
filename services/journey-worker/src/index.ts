// Journey-worker entry point. Boots, validates the service token, then enters
// a loop that claims queued runs and processes them. A Convex subscription to
// the queue wakes the loop when a run is queued. See claimSignal.ts.
//
// Before the claim loop it calls `startSession`, which fails any run the
// previous worker process left behind. See `.claude/docs/run-lifecycle.md`.

import { loadConfig, runsHosting } from './config.js';
import { log } from './log.js';
import {
  makeConvexClient,
  type ClaimedRun,
  type ConvexClientWrapper,
} from './convexClient.js';
import { runAgent } from './agentLoop.js';
import { type FileSource, LocalFsSource } from './fileSource.js';
import { RemoteSocketSource } from './remoteSource.js';
import {
  FOLDER_PATH_NOT_RECORDED_MESSAGE,
  LocalFolderMissingError,
  LocalFolderSource,
  folderPathNotRecorded,
  localFolderPathFor,
  resolveLocalFolder,
} from './localFolder.js';
import { prereadChromeFiles, resolveAppRoots } from './chromePreread.js';
import { buildExtractPrompt, buildRefinementPrompt, buildSurveyPrompt } from './prompts.js';
import { parseDs, type ParsedDs } from './yamlScope.js';
import { fetchDsClassNames, effectiveStylingMode } from './dsCssClasses.js';
import { ProjectMutator } from './projectMutator.js';
import { renderStates, type StateRenderResult } from './renderHarness.js';
import type { ProposedJourney } from './tools.js';
import {
  RepoCloneError,
  cloneTargetFor,
  credentialFrom,
  shallowCloneRepo,
  type ClonedRepo,
} from './repoIngest/git.js';
import { toRepoRef } from '../../../convex/lib/repoCredential.js';
import { githubHost } from '../../../convex/lib/providerUrls.js';
import { processDsRun } from './dsImport/processRun.js';
import { processPublishRun } from './dsImport/processPublishRun.js';
import { processPrReviewRun } from './prReview/processRun.js';
import { processProposalRun } from './proposal/processRun.js';
import { processExportRun } from './export/processRun.js';
import { processFigmaRun } from './figmaImport/processRun.js';
import { processTraceRun } from './trace/processRun.js';
import { processComponentImportRun } from './componentImport/processRun.js';
import { processPreviewRun } from './preview/processRun.js';
import { startTrackedRun, type RunKind } from './runEnvelope.js';
import { describeError } from './errors.js';
import { recordFailure } from './failRun.js';
import { clearLocalHostingState, removeLeftoverClones, runHosting, stopAllDevServers } from './hosting/repoUpdates.js';
import { subscribeToQueue, Wakeup } from './claimSignal.js';
import { runDsHealthChecks } from './dsHealth.js';
import { runGitHostRequests } from './gitHostRequests/processor.js';
import { shouldExitIdle } from './idleExit.js';

// How long the claim has to keep failing before it is worth an alert.
const CLAIM_ESCALATE_AFTER_MS = 5 * 60_000;

const config = loadConfig();
// Error tracking is already wired: `src/boot.ts` initialises it before
// importing this module, so a failure resolving the import block above is
// reported too. Don't re-init here; Sentry would swap out the live client.
log.info('boot', {
  workerName: config.workerName,
  convexUrl: config.convexUrl,
  pollIntervalMs: config.pollIntervalMs,
  claimFallbackMs: config.claimFallbackMs,
  maxParallelRuns: config.maxParallelRuns,
  exitAfterIdleMs: config.exitAfterIdleMs,
});

const convex = makeConvexClient(config.convexUrl);
// runId -> kind, so a shutdown interrupting a run can name the table it lives
// in and fail it.
const inFlight = new Map<string, RunKind>();
// Runs in `inFlight` that are only polling their children (a PR-review parent).
// They do not count against `maxParallelRuns`, so the children can be claimed.
const waitingOnChildren = new Set<string>();


// Provenance string stored in the minted project's Description field. Records
// when the import happened (the worker is doing it now, so "now" is the import
// time) and which repo it came from, not the throwaway clone path. The run id
// is intentionally omitted: the project stays linked to its run row in Convex
// (the run's `projectId`), so traceability isn't lost.
function describeImportSource(src: ClaimedRun['repoSource']): string {
  const when = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  if (src.kind === 'github' && src.repo) {
    const slug = src.repo.trim().replace(/\.git$/, '');
    const ref = src.ref ? ` (${src.ref})` : '';
    return `Imported from ${githubHost()}/${slug}${ref} on ${when}.`;
  }
  return `Imported on ${when}.`;
}

async function main() {
  try {
    const result = await convex.validateServiceToken(config.serviceToken);
    // `serviceTokens.validate` no longer enforces a specific scope (it
    // resolves any non-revoked token), so a wrong-scope token will pass
    // boot and only fail at first claim. Surfacing the scopes here at
    // INFO makes that misconfiguration immediately grep-able in logs.
    const canJourney = result.scopes.includes('journey:run');
    const canPrReview = result.scopes.includes('prreview:run');
    log.info('service token validated', {
      scopes: result.scopes,
      claimsJourneyImport: canJourney,
      claimsDsImport: canJourney,
      claimsPrReview: canPrReview,
    });
    if (!canJourney && !canPrReview) {
      log.error(
        'service token has no useful scopes (neither journey:run nor prreview:run) — worker will idle forever',
        { scopes: result.scopes },
      );
    }
  } catch (err) {
    log.error('service token validation failed', { error: String(err) });
    process.exit(1);
  }

  // Any run in a worker-held status now was held by a previous worker process,
  // which is gone. Fail them before claiming anything. If this cannot reach
  // Convex, exit and let the stack restart us rather than claim on top of
  // stale rows.
  try {
    const swept = await convex.startSession(config.serviceToken);
    log.info('session started', swept);
  } catch (err) {
    log.errorWithCause('boot sweep failed', err);
    process.exit(1);
  }

  let shutdown = false;
  const onSignal = (sig: string) => {
    if (shutdown) return;
    shutdown = true;
    log.info('shutdown signal received', { signal: sig, inFlightCount: inFlight.size });
  };
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  process.on('SIGINT', () => onSignal('SIGINT'));

  // "Update from repo" and the dev servers it keeps. Only on a team server
  // worker that runs until stopped. See `runsHosting`.
  if (config.localSingleUser) {
    // Local mode never clones repos. Delete clones an earlier version left.
    await removeLeftoverClones().catch((err) => log.errorWithCause('hosting: could not remove old clones', err));
    // Clear the dev server records and unfinished updates that version left.
    await clearLocalHostingState(convex.raw, config.serviceToken);
  }
  const hosting = !runsHosting(config)
    ? Promise.resolve()
    : runHosting({
        raw: convex.raw,
        serviceToken: config.serviceToken,
        pollIntervalMs: config.pollIntervalMs,
        isShuttingDown: () => shutdown,
      });

  // The design-system health check. On a team server the worker runs it for
  // everyone. In Local mode the desktop daemon runs it.
  const dsHealth =
    config.exitAfterIdleMs > 0 || config.localSingleUser
      ? Promise.resolve()
      : runDsHealthChecks({
          raw: convex.raw,
          serviceToken: config.serviceToken,
          isShuttingDown: () => shutdown,
        });

  // Tracks the last time anything happened (a run or a git host request
  // started or finished). Idle-exit checks `Date.now() - lastNonIdleAt`
  // against `exitAfterIdleMs`. Initialised to "now" so a freshly-booted
  // worker with nothing queued still has to wait the full idle window before
  // exiting, giving `convex run` callers time to seed a run after starting
  // the worker.
  let lastNonIdleAt = Date.now();
  let gitHostRequestsInFlight = 0;

  // Requests that carry a git access token, which Convex queues for the
  // worker because only the worker can check a host's addresses first.
  const gitHostRequests = runGitHostRequests({
    convexUrl: config.convexUrl,
    raw: convex.raw,
    serviceToken: config.serviceToken,
    isShuttingDown: () => shutdown,
    onActiveChange: (active) => {
      gitHostRequestsInFlight = active;
      lastNonIdleAt = Date.now();
    },
  }).catch((err) => log.errorWithCause('git host requests stopped', err));

  // Wake the claim loop when the queue changes, a run finishes, or a shutdown
  // signal arrives. `claimFallbackMs` bounds the wait if none of these fire.
  const wakeup = new Wakeup();
  const closeQueueSubscription = subscribeToQueue(
    config.convexUrl,
    config.serviceToken,
    () => wakeup.wake(),
  );
  process.on('SIGTERM', () => wakeup.wake());
  process.on('SIGINT', () => wakeup.wake());
  // A worker that exits when idle checks the idle time at least this often.
  const waitMs =
    config.exitAfterIdleMs > 0
      ? Math.min(config.claimFallbackMs, config.exitAfterIdleMs)
      : config.claimFallbackMs;


  // A failing claim is usually transient: Convex has a blip and the next tick
  // succeeds. Escalating on the first failure filed STATECRAFT-56 and -57 for
  // two 60-second hiccups, so track how long the failure has been going on and
  // alert on the streak.
  let claimFailingSince: number | null = null;
  let claimFailureCount = 0;
  let claimFailureEscalated = false;

  while (!shutdown) {
    if (inFlight.size > 0) {
      lastNonIdleAt = Date.now();
    }

    if (inFlight.size - waitingOnChildren.size >= config.maxParallelRuns) {
      await wakeup.wait(waitMs);
      continue;
    }
    let claimedThisTick = false;
    try {
      // One claim across every queue. Priority order lives server-side in
      // `convex/workerClaims.ts`; `kind` tells us which processor to route to.
      const claimed = await convex.claimAny(config.serviceToken);
      if (claimFailingSince !== null) {
        if (claimFailureEscalated) {
          log.info('claim loop recovered', {
            downForMs: Date.now() - claimFailingSince,
            failures: claimFailureCount,
          });
        }
        claimFailingSince = null;
        claimFailureCount = 0;
        claimFailureEscalated = false;
      }
      claimedThisTick = claimed !== null;
      if (claimed) {
        lastNonIdleAt = Date.now();
        const runId = claimed.run._id;
        inFlight.set(runId, claimed.kind);
        const onDone = () => {
          inFlight.delete(runId);
          waitingOnChildren.delete(runId);
          lastNonIdleAt = Date.now();
          wakeup.wake();
        };
        // Every kind goes through the same envelope: it catches anything the
        // processor throws outside its own error handling, enforces a time
        // limit, and fails the run when either happens. See runEnvelope.ts.
        const attemptId = (claimed.run as { attemptId?: string }).attemptId;
        const track = (kind: RunKind, work: () => Promise<void>) =>
          startTrackedRun(
            { client: convex, serviceToken: config.serviceToken, kind, runId, attemptId, onDone },
            work,
          );
        switch (claimed.kind) {
          case 'journey':
            track('journey', () => processRun(convex, claimed.run));
            break;
          case 'ds':
            track('ds', () =>
              processDsRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                config.folderRelayUrl,
                claimed.run,
              ),
            );
            break;
          case 'publish':
            // Publish-step queue: user-confirmed publishes. Different workload
            // shape than the agent loop (bundler-bound vs ANT-API-bound); see
            // processPublishRun.ts for the rationale behind the split.
            track('publish', () =>
              processPublishRun(
                convex,
                config.serviceToken,
                config.folderRelayUrl,
                claimed.run,
              ),
            );
            break;
          case 'prReview':
            // PR-review queue. Spawned by the GitHub Action POSTing to
            // `/api/pr-reviews/run`; the run row's worker phase clones the
            // repo, surveys for affected journeys, and spawns one
            // journey-import child per affected journey. The children get
            // claimed as `kind: 'journey'` on subsequent iterations.
            track('prReview', () =>
              processPrReviewRun({
                client: convex,
                serviceToken: config.serviceToken,
                anthropicApiKey: config.anthropicApiKey,
                workerName: config.workerName,
                run: claimed.run,
                setWaiting: (waiting) => {
                  // A run the envelope has already let go (timed out) stays out.
                  if (waiting && inFlight.has(runId)) waitingOnChildren.add(runId);
                  else waitingOnChildren.delete(runId);
                  // Waiting on children frees a slot for them to be claimed.
                  wakeup.wake();
                },
              }),
            );
            break;
          case 'proposal':
            // Outbound: read a project OUT + publish a plan as a GitHub issue
            // (issue #208). See proposal/processRun.ts.
            track('proposal', () =>
              processProposalRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
              ),
            );
            break;
          case 'export':
            // Outbound: read a project OUT + open a GitHub PR of production
            // code (issue #186). See export/processRun.ts.
            track('export', () =>
              processExportRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
                config.folderRelayUrl,
              ),
            );
            break;
          case 'trace':
            // Inbound: capture a live web page + rebuild it as a frame in the
            // user's design system (issue #225). See trace/processRun.ts.
            track('trace', () =>
              processTraceRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
              ),
            );
            break;
          case 'componentImport':
            // Inbound: open one design-system component as editable frames
            // (issue #164). Reads its source from a clone, or, for a
            // folder-imported system (issue #244), over the #223 relay.
            track('componentImport', () =>
              processComponentImportRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
                config.folderRelayUrl,
              ),
            );
            break;
          case 'previewBuild':
            // Outbound: apply every pending component edit to a real tree,
            // verify it with the repo's own toolchain, and build the preview
            // bundle (issue #164, decision 6). Folder-served design systems
            // materialize instead of cloning (issue #244).
            track('previewBuild', () =>
              processPreviewRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
                config.folderRelayUrl,
              ),
            );
            break;
          case 'figma':
            // Import-from-Figma: read a Figma file in and recreate its frames
            // as canvas states using the project's design system. Two phases
            // (survey → build) keyed off the run's status. See
            // figmaImport/processRun.ts.
            track('figma', () =>
              processFigmaRun(
                convex,
                config.serviceToken,
                config.anthropicApiKey,
                config.workerName,
                claimed.run,
              ),
            );
            break;
        }
      }
    } catch (err) {
      claimFailingSince ??= Date.now();
      claimFailureCount += 1;
      // A blip is weather: warn, and alert once if it lasts.
      const failingForMs = Date.now() - claimFailingSince;
      if (!claimFailureEscalated && failingForMs >= CLAIM_ESCALATE_AFTER_MS) {
        claimFailureEscalated = true;
        log.errorWithCause('claim loop failing persistently', err, {
          failingForMs,
          failures: claimFailureCount,
        });
      } else {
        log.warn('claim failed, will retry', {
          error: describeError(err),
          failingForMs,
          failures: claimFailureCount,
        });
      }
    }

    // Idle-exit is checked after the catch, so a worker whose claim keeps
    // failing still counts as idle.
    if (
      shouldExitIdle({
        exitAfterIdleMs: config.exitAfterIdleMs,
        runsInFlight: inFlight.size,
        gitHostRequestsInFlight,
        lastNonIdleAt,
        now: Date.now(),
      })
    ) {
      log.info('exit-after-idle threshold reached', {
        idleMs: Date.now() - lastNonIdleAt,
        thresholdMs: config.exitAfterIdleMs,
        claimFailures: claimFailureCount,
      });
      break;
    }
    // A claim that found a run tries again at once, while there is room.
    // A failing claim retries on the short interval, since no queue change
    // may come to wake it.
    if (claimedThisTick) continue;
    await wakeup.wait(
      claimFailingSince !== null ? Math.min(config.pollIntervalMs, waitMs) : waitMs,
    );
  }
  await closeQueueSubscription().catch(() => {});

  const drainDeadline = Date.now() + 30_000;
  while (inFlight.size > 0 && Date.now() < drainDeadline) {
    log.info('draining', { inFlightCount: inFlight.size });
    await sleep(1000);
  }
  // Anything still running when the drain window closes is about to be killed
  // mid-flight. Fail it now. Best-effort: if this does not land, the next
  // worker's boot sweep fails it.
  if (inFlight.size > 0) {
    log.warn('drain window expired with runs still in flight, failing them', {
      inFlightCount: inFlight.size,
    });
    await Promise.all(
      [...inFlight.keys()].map(async (runId) => {
        try {
          await convex.failRun(
            config.serviceToken,
            runId,
            'Statecraft stopped before this run finished. Start a new run to try again.',
            { phase: 'worker_stopped' },
          );
        } catch (err) {
          log.warn('could not fail an interrupted run; the next boot sweep will', {
            runId,
            error: describeError(err),
          });
        }
      }),
    );
  }
  stopAllDevServers();
  await Promise.race([Promise.all([hosting, dsHealth, gitHostRequests]), sleep(1000)]);
  log.info('exit');
  process.exit(0);
}

async function processRun(client: ConvexClientWrapper, run: ClaimedRun): Promise<void> {
  log.info('claimed run', {
    runId: run._id,
    status: run.status,
    framework: run.framework,
    repoKind: run.repoSource.kind,
    targeted: run.targetedJourney?.name ?? '<survey>',
  });

  // Seed turnIndex past any prior turns on a re-claim (refinement / restart),
  // otherwise the second pass writes at 0,1,2,… alongside the first pass's
  // existing turns. The transcript index is `[runId, turnIndex]` ordered asc,
  // so duplicate indices interleave new activity into the middle of the
  // transcript, and the UI's auto-scroll-to-end lands on the first pass's
  // final turns, hiding the agent's live work. Starting from max+1 keeps the
  // second pass strictly appended.
  let nextTurnIndex = 0;
  try {
    const priorTurns = await client.listTurnsForRun(config.serviceToken, run._id);
    if (priorTurns.length > 0) {
      const maxIdx = priorTurns.reduce((m, t) => (t.turnIndex > m ? t.turnIndex : m), -1);
      nextTurnIndex = maxIdx + 1;
    }
  } catch (err) {
    log.error('seed turnIndex failed (using 0)', { runId: run._id, error: String(err) });
  }
  const turnIndex = { next: nextTurnIndex };

  // Boot turn so the frontend sees the worker picked up the row.
  try {
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'worker_claimed',
        worker: config.workerName,
      }),
    });
  } catch (err) {
    log.error('append boot turn failed', { runId: run._id, error: String(err) });
    throw err; // The run envelope fails the run.
  }

  // BYO-key handoff: if the run's owner stored an Anthropic key, use it for
  // every model call on this run and write usage events uncounted. Falls back
  // to the worker's shared key on any lookup failure.
  let runApiKey = config.anthropicApiKey;
  let runByoKey = false;
  try {
    const override = await client.getKeyOverrideForRun(
      config.serviceToken,
      run._id,
    );
    if (override) {
      runApiKey = override;
      runByoKey = true;
    }
  } catch (err) {
    log.error('byo key lookup failed (using shared key)', {
      runId: run._id,
      error: String(err),
    });
  }

  // Survey mode: parent rows that have no targetedJourney and no parent of
  // their own. After the agent enumerates journeys, the row transitions to
  // `awaiting_pick` and the frontend renders a picker. The agent runs
  // against the same repo / DS scope as the extract path; the only
  // difference is the tool set + prompt.
  const isSurvey = !run.targetedJourney && !run.parentRunId;
  // Refinement: a re-claimed run that already has a project. The user
  // submitted a follow-up instruction via `submitRefinement` which flipped
  // status idle→queued; we now run the extract loop again with the agent
  // seeing the existing project state + the new prompt.
  //
  // Survey takes precedence over refinement (survey runs never carry
  // projectId, so the order doesn't actually conflict; this is defensive
  // ordering).
  const isRefinement = !isSurvey && !!run.projectId;

  // -- Resolve repo source ---------------------------------------------------
  //
  // The agent loop reads files through a `FileSource` and never branches on
  // source kind past this boundary (issue #223). Resolve one here:
  //   - github → shallow-clone with the user's OAuth token, LocalFsSource.
  //   - folder → open a run-scoped relay socket to the user's daemon and back
  //     it with a RemoteSocketSource; the files stay on their machine.
  // `repoRoot` doubles as the human-readable label used in prompts (a real
  // path for local/github, a display name for folder). `cleanupRepo` releases
  // whatever the resolution allocated (a clone dir, or the relay socket).
  let repoRoot: string;
  let source: FileSource;
  let cleanupRepo: (() => Promise<void>) | null = null;
  // Local mode: the daemon recorded the folder's path, so read it directly.
  const localFolder = run.repoSource.kind === 'folder' ? localFolderPathFor(run) : null;
  if (localFolder) {
    repoRoot = run.repoSource.label?.trim() || 'your local folder';
    try {
      source = await LocalFolderSource.open(await resolveLocalFolder(localFolder));
    } catch (err) {
      await fail(
        client,
        run._id,
        turnIndex,
        err instanceof LocalFolderMissingError ? 'folder_missing' : 'folder_read_failed',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
  } else if (run.repoSource.kind === 'folder') {
    // Issue #223 — folder import. No clone, no server-side path. The user's
    // daemon streams a filtered manifest and answers reads over the relay; the
    // agent loop is otherwise identical. The socket is fenced to this claim's
    // attemptId so a stale worker can't keep reading a user's files.
    repoRoot = run.repoSource.label?.trim() || 'your local folder';
    // Local mode reads folders directly, and this run has no recorded path.
    if (folderPathNotRecorded(run)) {
      await fail(client, run._id, turnIndex, 'folder_path_not_recorded', FOLDER_PATH_NOT_RECORDED_MESSAGE);
      return;
    }
    if (!config.folderRelayUrl) {
      await fail(
        client,
        run._id,
        turnIndex,
        'folder_relay_unconfigured',
        'This worker is not configured for folder import (FOLDER_RELAY_URL is unset).',
      );
      return;
    }
    if (!run.attemptId) {
      // Should be unreachable (claim stamps attemptId), but the relay fences
      // on it, so bail loudly rather than dial with an empty fence.
      await fail(
        client,
        run._id,
        turnIndex,
        'folder_missing_attempt',
        'Folder-import run has no attemptId at resolution time.',
      );
      return;
    }
    await client.updateRun(config.serviceToken, run._id, { currentPhase: 'connecting_folder' });
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'connecting_folder', label: repoRoot }),
    });
    try {
      source = await RemoteSocketSource.connect({
        relayUrl: config.folderRelayUrl,
        runId: run._id,
        serviceToken: config.serviceToken,
        attemptId: run.attemptId,
        log,
      });
    } catch (err) {
      await fail(
        client,
        run._id,
        turnIndex,
        'folder_connect_failed',
        `Could not reach your machine to read the folder: ${err instanceof Error ? err.message : String(err)}. Make sure the Statecraft desktop app stayed open, then start the import again.`,
      );
      return;
    }
    cleanupRepo = async () => {
      await source.close();
    };
  } else {
    // A clonable remote: GitHub App or any other HTTPS host (issue #207). One
    // branch for both, since the difference lives entirely in the credential
    // Convex hands back, so nothing here asks which host it is.
    const target = cloneTargetFor(toRepoRef(run.repoSource));
    if (!target) {
      await fail(
        client,
        run._id,
        turnIndex,
        'invalid_repo',
        `repoSource.kind is ${run.repoSource.kind} but it carries no repository path.`,
      );
      return;
    }
    let credentialResult: Awaited<ReturnType<typeof client.getRepoCredentialForRun>>;
    try {
      credentialResult = await client.getRepoCredentialForRun(config.serviceToken, run._id);
    } catch (err) {
      await fail(
        client,
        run._id,
        turnIndex,
        'repo_credential_fetch_failed',
        `Failed to resolve the run owner's credential for ${target.host}: ${String(err)}`,
      );
      return;
    }
    // No credential (null) or an unusable one (requiresReconnect) is not fatal:
    // public repos clone anonymously on every host, so fall through with none.
    // A private repo then 404s on the anonymous clone, where `classifyCloneError`
    // points the user at the right remedy for that host.
    const credential = credentialFrom(credentialResult);
    await client.updateRun(config.serviceToken, run._id, {
      currentPhase: 'cloning_repo',
    });
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'cloning_repo',
        repo: `${target.host}/${target.repoPath}`,
        ref: run.repoSource.ref ?? '<default branch>',
      }),
    });
    let cloned: ClonedRepo;
    try {
      cloned = await shallowCloneRepo({
        ...target,
        ref: run.repoSource.ref,
        credential,
        runId: run._id,
      });
    } catch (err) {
      const kind = err instanceof RepoCloneError ? err.kind : 'unknown';
      await fail(
        client,
        run._id,
        turnIndex,
        `repo_clone_${kind}`,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    repoRoot = cloned.repoRoot;
    source = new LocalFsSource(repoRoot);
    cleanupRepo = cloned.cleanup;
    log.info('cloned repo', { runId: run._id, host: target.host, repo: target.repoPath, repoRoot });
    for (const note of cloned.notes ?? []) {
      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: note,
      });
    }
    // A submodule we couldn't fetch is a hole in what the agent can read, and
    // the agent has no way to tell that hole from "this repo has no layout".
    // Put it in the transcript so a thin extraction is explicable afterwards.
    if (cloned.submodules) {
      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: 'submodules',
          initialized: cloned.submodules.initialized,
          skipped: cloned.submodules.skipped,
        }),
      });
    }
  }

  // -- Load DS YAML + parse scope --------------------------------------------
  let parsedDs: ParsedDs;
  try {
    const ds = await client.getDsForRun(config.serviceToken, run._id);
    parsedDs = parseDs(ds);
    log.info('loaded ds', {
      runId: run._id,
      scopeSize: parsedDs.scope.length,
      namespacesSize: parsedDs.scopeNamespaces.length,
      bundleExportsSize: parsedDs.bundleExports.length,
      componentsSize: parsedDs.components.length,
      dsFramework: parsedDs.framework,
    });
  } catch (err) {
    await fail(client, run._id, turnIndex, 'ds_fetch_failed', `Failed to load design system: ${String(err)}`);
    return;
  }
  const scope = parsedDs.scope;
  // Class names the DS's own stylesheet defines: the authority for
  // commit_state's unknown-class warning. Null (check skipped) for a
  // Tailwind-in-frame or CSS-in-JS design system; see `dsCssClasses.ts`.
  // Fetched once per run and reused by every agent turn.
  const dsCssClassNames = (await fetchDsClassNames(parsedDs)) ?? undefined;
  // Whether utility classes resolve is a different question from whether the
  // Tailwind CDN is injected, and only the stylesheet can answer it. Measure
  // it here and correct `stylingMode` before any prompt is built: telling the
  // agent its classes are dead makes it rewrite the page in inline styles and
  // fight the DS components' own layout. See `dsCssClasses.ts`.
  const styling = effectiveStylingMode(parsedDs, dsCssClassNames);
  if (styling.mode !== parsedDs.stylingMode) {
    parsedDs = { ...parsedDs, stylingMode: styling.mode };
  }
  log.info('loaded ds css classes', {
    runId: run._id,
    classCount: dsCssClassNames?.length ?? 0,
    checkEnabled: !!dsCssClassNames,
    stylingMode: parsedDs.stylingMode,
    tailwindInFrame: parsedDs.tailwindInFrame,
    utilityCoverage: Math.round(styling.coverage * 100) / 100,
  });
  const dsFramework = parsedDs.framework;
  if (dsFramework !== run.framework) {
    await fail(
      client,
      run._id,
      turnIndex,
      'framework_mismatch',
      `Design system framework (${dsFramework}) does not match run framework (${run.framework}).`,
    );
    return;
  }

  // -- Branch on run mode ----------------------------------------------------
  //
  // Survey runs enumerate journeys without minting a project. The agent's
  // output is the list of candidate journeys, which we patch into
  // `journeys[]` and transition the run to `awaiting_pick`. The frontend
  // renders a picker; when the user confirms, `markJourneysPicked` spawns
  // child runs (each a targeted single-shot) which the worker claims via
  // the normal path.
  //
  // Targeted runs (single-shot or survey-child) mint a project up front so
  // the canvas appears live, then run the extract loop with the commit_*
  // tools wired to a ProjectMutator.

  if (isSurvey) {
    await client.updateRun(config.serviceToken, run._id, {
      currentPhase: 'surveying',
    });
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'surveying' }),
    });

    const surveyPrompt = buildSurveyPrompt({
      repoLabel: repoRoot,
      framework: run.framework,
    });
    const userMessage = `Survey the repo at ${repoRoot} and call propose_journey for each user-facing journey you identify. Aim for designer-level granularity (4–8 journeys is typical).`;

    const journeyCollector: { entries: ProposedJourney[] } = { entries: [] };

    try {
      const result = await runAgent({
        anthropicApiKey: runApiKey,
        mode: 'survey',
        systemPrompt: surveyPrompt,
        userMessage,
        source,
        client,
        serviceToken: config.serviceToken,
        runId: run._id,
        turnIndex,
        journeyCollector,
      });

      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: result.cancelled ? 'cancelled' : 'survey_complete',
          journeyCount: journeyCollector.entries.length,
          iterations: result.iterations,
          stopReason: result.stopReason,
          usage: result.usage,
          cancelled: result.cancelled,
        }),
      });

      if (journeyCollector.entries.length === 0) {
        // Don't strand the run in `awaiting_pick` with an empty picker;
        // there's nothing to pick. Fail loud (or surface cancellation) so
        // the user can retry with a tighter prompt / different repo.
        await fail(
          client,
          run._id,
          turnIndex,
          result.cancelled ? 'cancelled_before_journeys' : 'survey_no_journeys',
          result.cancelled
            ? 'Survey cancelled before any journeys were proposed.'
            : 'The survey agent finished without proposing any journeys. Try a smaller / more product-focused repo, or use targeted mode with a named journey.',
        );
        return;
      }

      // Survey produced at least one journey. Even if the user cancelled
      // mid-survey, the journeys we have are still useful, so surface the
      // picker. The phase content above flags `cancelled: true` so the
      // frontend can label the banner appropriately.
      await client.updateRun(config.serviceToken, run._id, {
        status: 'awaiting_pick',
        currentPhase: result.cancelled ? 'awaiting_pick_after_cancel' : 'awaiting_pick',
        journeys: journeyCollector.entries.map((j) => ({
          id: j.id,
          name: j.name,
          summary: j.summary,
          keyFiles: j.keyFiles,
          estStateCount: j.estStateCount,
          picked: false,
        })),
      });
      log.info('survey complete', {
        runId: run._id,
        journeyCount: journeyCollector.entries.length,
        iterations: result.iterations,
        cancelled: result.cancelled,
      });
    } catch (err) {
      log.errorWithCause('survey loop error', err, { runId: run._id });
      await fail(client, run._id, turnIndex, 'survey_error', `Survey loop failed: ${String(err)}`);
    } finally {
      if (cleanupRepo) {
        try {
          await cleanupRepo();
        } catch (err) {
          log.error('repo cleanup failed', { runId: run._id, error: String(err) });
        }
      }
    }
    return;
  }

  // -- Refinement: skip project mint, hydrate Y.Doc, run with prior state --
  //
  // The user typed a follow-up in the editor; the existing project lives at
  // run.projectId and the prompt is the most recent `user/message` turn.
  // Hydrate the local Y.Doc so subsequent appends record correct left-origins
  // in the CRDT (without hydration, new appends would interleave at random
  // positions in the canvas's existing ordering). Then prompt the agent with
  // the current project state + the new instruction.
  if (isRefinement) {
    if (!run.targetedJourney) {
      await fail(
        client,
        run._id,
        turnIndex,
        'missing_targeted_journey',
        'Refinement run is missing its targetedJourney payload — should be unreachable.',
      );
      if (cleanupRepo) await cleanupRepo().catch(() => undefined);
      return;
    }
    const targeted = run.targetedJourney;
    const projectId = run.projectId!;

    // Pluck the refinement prompt (the most recent user/message turn).
    let refinementText: string;
    try {
      const turns = await client.listTurnsForRun(config.serviceToken, run._id);
      const lastUser = [...turns]
        .reverse()
        .find((t) => t.role === 'user' && t.kind === 'message');
      if (!lastUser) {
        await fail(
          client,
          run._id,
          turnIndex,
          'refinement_prompt_missing',
          'Refinement run was claimed but no user prompt turn was found in the transcript.',
        );
        if (cleanupRepo) await cleanupRepo().catch(() => undefined);
        return;
      }
      refinementText = lastUser.content;
    } catch (err) {
      await fail(
        client,
        run._id,
        turnIndex,
        'refinement_prompt_fetch_failed',
        `Failed to fetch turns: ${String(err)}`,
      );
      if (cleanupRepo) await cleanupRepo().catch(() => undefined);
      return;
    }

    const mutator = new ProjectMutator(client, config.serviceToken, run._id);
    try {
      await mutator.attachExistingProject(projectId);
      await client.updateRun(config.serviceToken, run._id, {
        currentPhase: 'refinement_hydrated',
      });
      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'refinement_hydrated', projectId }),
      });
    } catch (err) {
      mutator.destroy();
      await fail(
        client,
        run._id,
        turnIndex,
        'refinement_hydrate_failed',
        `Failed to hydrate project Y.Doc: ${String(err)}`,
      );
      if (cleanupRepo) await cleanupRepo().catch(() => undefined);
      return;
    }

    // Parse current project state from the hydrated mutator for the prompt.
    const currentProject = (() => {
      try {
        return JSON.parse(mutator.bodyJson()) as {
          states: Array<{ id: string; name: string; code: string }>;
          transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
        };
      } catch {
        return { states: [], transitions: [] };
      }
    })();

    // Seed the mutator's stateCount (used by mintStateId) so new states get
    // ordinals that don't collide with existing ones.
    const baseStateCount = currentProject.states.length;

    await client.updateRun(config.serviceToken, run._id, {
      status: 'building',
      currentPhase: 'agent_running',
    });
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'agent_running',
        mode: 'refinement',
        existingStates: currentProject.states.length,
        existingTransitions: currentProject.transitions.length,
      }),
    });

    const systemPrompt = buildRefinementPrompt({
      repoLabel: repoRoot,
      framework: run.framework,
      journey: targeted,
      parsedDs,
      currentProject: {
        states: currentProject.states.map((s) => ({
          id: s.id,
          name: s.name,
          jsx: s.code,
        })),
        transitions: currentProject.transitions,
      },
      refinementText,
    });
    const userMessage = `Apply the user's refinement to the project. The current state is in the system prompt; only do what was asked.`;

    try {
      const result = await runAgent({
        anthropicApiKey: runApiKey,
        mode: 'extract',
        systemPrompt,
        userMessage,
        source,
        client,
        serviceToken: config.serviceToken,
        runId: run._id,
        turnIndex,
        mutator,
        baseStateCount,
        parsedDs,
        dsCssClassNames,
        isRefinement: true,
      });

      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: result.cancelled ? 'cancelled' : 'agent_complete',
          mode: 'refinement',
          iterations: result.iterations,
          stopReason: result.stopReason,
          usage: result.usage,
          cancelled: result.cancelled,
        }),
      });

      await client.updateRun(config.serviceToken, run._id, {
        status: 'idle',
        currentPhase: result.cancelled ? 'refinement_cancelled' : 'agent_complete',
      });
      log.info('refinement complete', {
        runId: run._id,
        iterations: result.iterations,
        cancelled: result.cancelled,
      });
    } catch (err) {
      log.error('refinement agent error', { runId: run._id, error: String(err) });
      await fail(
        client,
        run._id,
        turnIndex,
        'refinement_agent_error',
        `Refinement agent failed: ${String(err)}`,
      );
    } finally {
      mutator.destroy();
      if (cleanupRepo) {
        try {
          await cleanupRepo();
        } catch (err) {
          log.error('repo cleanup failed', { runId: run._id, error: String(err) });
        }
      }
    }
    return;
  }

  // -- Targeted run: mint the project + seed Y.Doc --------------------------
  //
  // The frontend canvas re-renders as soon as it sees yjsUpdates for the
  // project. Doing this before the agent runs means the project is visible
  // (empty) right away, then fills in live as each commit_state lands.
  //
  // Past the isSurvey gate above, `run.targetedJourney` is guaranteed
  // (single-shot runs require it at create time; survey children carry the
  // pick's name/summary through markJourneysPicked). Asserting explicitly so
  // TS narrowing kicks in.
  if (!run.targetedJourney) {
    await fail(
      client,
      run._id,
      turnIndex,
      'missing_targeted_journey',
      'Targeted run is missing its targetedJourney payload — should be unreachable.',
    );
    if (cleanupRepo) await cleanupRepo().catch(() => undefined);
    return;
  }
  const targeted = run.targetedJourney;
  const mutator = new ProjectMutator(client, config.serviceToken, run._id);
  try {
    if (run.preexistingProjectId) {
      // PR-review re-push path: a prior push for this PR already minted a
      // project for this journey slug. Attach to it and clear its content
      // so this push's extract re-fills the same project, keeping the PR
      // comment's preview URLs stable across pushes. We patch run.projectId
      // first so attachExistingProject's yjsUpdates lookup (by projectId)
      // finds the prior project's update history.
      await client.updateRun(config.serviceToken, run._id, {
        projectId: run.preexistingProjectId,
        currentPhase: 'attaching_existing_project',
      });
      await mutator.attachExistingProject(run.preexistingProjectId);
      const cleared = await mutator.clearAllContent();
      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({
          phase: 'project_attached',
          projectId: run.preexistingProjectId,
          clearedStates: cleared.removedStates,
          clearedTransitions: cleared.removedTransitions,
        }),
      });
    } else {
      const projectId = await mutator.init({
        name: targeted.name,
        goal: targeted.summary,
        description: describeImportSource(run.repoSource),
      });
      await client.updateRun(config.serviceToken, run._id, {
        projectId,
        currentPhase: 'project_minted',
      });
      await client.appendTurn(config.serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'project_minted', projectId }),
      });
    }
  } catch (err) {
    mutator.destroy();
    await fail(
      client,
      run._id,
      turnIndex,
      run.preexistingProjectId ? 'project_attach_failed' : 'project_mint_failed',
      `${run.preexistingProjectId ? 'Failed to attach to existing project' : 'Failed to mint project'}: ${String(err)}`,
    );
    if (cleanupRepo) await cleanupRepo().catch(() => undefined);
    return;
  }

  // -- Run the agent ---------------------------------------------------------
  await client.updateRun(config.serviceToken, run._id, {
    currentPhase: 'agent_running',
  });
  await client.appendTurn(config.serviceToken, run._id, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({ phase: 'agent_running', scopeSize: scope.length }),
  });

  const systemPrompt = buildExtractPrompt({
    repoLabel: repoRoot,
    framework: run.framework,
    journey: targeted,
    parsedDs,
    prChangedFiles: run.prChangedFiles,
  });

  // Pre-read chrome / layout / styling files into the user message so the
  // agent starts with the source already in context. The agent has
  // file-system tools and can explore further, but past runs have skipped
  // exploration entirely and committed states from world knowledge, so
  // pre-loading removes the need.
  const appRoots = await resolveAppRoots(source, parsedDs.manifestPath);
  const preread = await prereadChromeFiles({
    source,
    surveyKeyFiles: targeted.keyFiles,
    appRoots,
  });
  if (preread.readPaths.length > 0) {
    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'preread_chrome',
        appRoots,
        read: preread.readPaths,
        missing: preread.missingPaths,
      }),
    });
  }

  // `className` is React's attribute. A Vue template that carries it renders an
  // attribute Vue passes straight through and no stylesheet matches, so the
  // frame is unstyled with no error. Say `class` when the project is Vue.
  const classAttr = run.framework === 'vue' ? 'class' : 'className';
  const userMessage = [
    `Extract the "${targeted.name}" journey from the repo at ${repoRoot}. Commit states and transitions via the tools provided.`,
    '',
    `For each state, the **interactive contents** (buttons, cards, inputs, dialogs) must come from the design-system components listed in the system prompt above. The **chrome / layout / page wrapping** (background colors, headers, sidebars, spacing, flex containers) should be plain HTML elements with \`${classAttr}\` values copied verbatim from the source — those are not in the DS catalog because they're plain HTML, not components.`,
    '',
    `**Read the source before you write a ${classAttr}.** Every ${classAttr} value you emit must come from a file you have actually read in this run. Do not reconstruct one from the framework's or the template's conventions, and do not shorten or "tidy" one you did read — a class name that is one token off matches no rule and the frame renders unstyled, with no error anywhere. If the pre-read below is thin or missing the layout, \`grep\` for it (e.g. the layout component, the route component, the stylesheet that defines the layout classes) and read what you find. Committing states from an empty repo context produces a plausible-looking screen that is wrong in every specific, which is worse than a slow start.`,
    preread.userMessageBlock,
  ]
    .filter((s) => s.length > 0)
    .join('\n\n');

  try {
    const result = await runAgent({
      anthropicApiKey: runApiKey,
      mode: 'extract',
      systemPrompt,
      userMessage,
      source,
      client,
      serviceToken: config.serviceToken,
      runId: run._id,
      turnIndex,
      mutator,
      parsedDs,
      dsCssClassNames,
      prChangedFiles: run.prChangedFiles,
    });

    await client.appendTurn(config.serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: result.cancelled ? 'cancelled' : 'agent_complete',
        iterations: result.iterations,
        stopReason: result.stopReason,
        usage: result.usage,
        cancelled: result.cancelled,
      }),
    });

    // Post-flight render check + auto-refinement on render failures.
    // Skipped if the agent was cancelled mid-run (would race with the
    // cleanup path).
    if (!result.cancelled && parsedDs.bundleJsUrl) {
      try {
        const renderOutcome = await runRenderCheckAndMaybeRefine({
          client,
          serviceToken: config.serviceToken,
          runId: run._id,
          run,
          turnIndex,
          parsedDs,
          mutator,
          repoRoot,
          source,
          targeted,
          anthropicApiKey: runApiKey,
          byoKey: runByoKey,
          dsCssClassNames,
        });
        // Persist any leftover failures to `stateRenderStatus` so the
        // project's `_status.md` (and any newly-opened canvas) surfaces
        // them even before a real browser render. Without this, every
        // state shows fresh + OK until someone opens the canvas, at
        // which point the user sees the crash instead of a status
        // signal that pointed them there first.
        const projectId = run.projectId ?? run.preexistingProjectId;
        if (projectId) {
          const failed = renderOutcome.finalResults.filter((r) => !r.ok);
          for (const f of failed) {
            try {
              await client.reportStateRenderErrorFromAgent(
                config.serviceToken,
                run._id,
                projectId,
                f.stateId,
                buildAgentErrorPayload(f),
              );
            } catch (err) {
              log.error('reportStateRenderErrorFromAgent failed', {
                runId: run._id,
                stateId: f.stateId,
                error: String(err),
              });
            }
          }
        }
      } catch (err) {
        log.error('render check phase failed', { runId: run._id, error: String(err) });
      }
    }

    await client.updateRun(config.serviceToken, run._id, {
      status: 'idle',
      currentPhase: result.cancelled ? 'cancelled' : 'agent_complete',
    });
    log.info('run idle', {
      runId: run._id,
      iterations: result.iterations,
      cancelled: result.cancelled,
    });
  } catch (err) {
    log.errorWithCause('agent loop error', err, { runId: run._id });
    await fail(client, run._id, turnIndex, 'agent_error', `Agent loop failed: ${String(err)}`);
  } finally {
    // Flush projects.body before destroying the doc: bodyJson() reads
    // from this.doc, so order matters. Fixes the Home list showing
    // "0 states · 0 transitions" for freshly-imported projects.
    await mutator.flushBody();
    mutator.destroy();
    if (cleanupRepo) {
      try {
        await cleanupRepo();
      } catch (err) {
        log.error('repo cleanup failed', { runId: run._id, error: String(err) });
      }
    }
  }
}

/**
 * After the agent declares done in extract mode, render every committed
 * state through the JSDOM harness. If any state fails, kick off an
 * auto-refinement turn with the structured runtime errors injected. Cap
 * at MAX_AUTO_REFINEMENT_PASSES: running the harness is cheap, but
 * each refinement pass is a full Anthropic turn and we don't want
 * unbounded loops.
 */
const MAX_AUTO_REFINEMENT_PASSES = 2;

async function runRenderCheckAndMaybeRefine(args: {
  client: ConvexClientWrapper;
  serviceToken: string;
  runId: ClaimedRun['_id'];
  run: ClaimedRun;
  turnIndex: { next: number };
  parsedDs: ParsedDs;
  mutator: ProjectMutator;
  // `repoRoot` is the display label for prompts; `source` is where auto-
  // refinement reads files (a RemoteSocketSource for folder runs).
  repoRoot: string;
  source: FileSource;
  targeted: { name: string; summary: string };
  anthropicApiKey: string;
  byoKey: boolean;
  dsCssClassNames?: string[];
}): Promise<{ finalResults: StateRenderResult[]; refinementPasses: number }> {
  let refinementPasses = 0;
  let lastResults: StateRenderResult[] = [];

  for (let pass = 0; pass <= MAX_AUTO_REFINEMENT_PASSES; pass++) {
    const project = parseMutatorBody(args.mutator);
    if (project.states.length === 0) {
      return { finalResults: [], refinementPasses };
    }
    const states = project.states.map((s) => ({
      stateId: s.id,
      name: s.name,
      jsx: s.code,
    }));

    await args.client.appendTurn(args.serviceToken, args.runId, {
      turnIndex: args.turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'render_check',
        pass,
        stateCount: states.length,
      }),
    });

    const renderResult = await renderStates({ parsedDs: args.parsedDs, states });
    lastResults = renderResult.results;

    await args.client.appendTurn(args.serviceToken, args.runId, {
      turnIndex: args.turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'render_check_result',
        pass,
        ok: renderResult.ok,
        fatal: renderResult.fatal ?? null,
        skipped: renderResult.skipped ?? null,
        failedCount: renderResult.results.filter((r) => !r.ok).length,
        // Include the names so the run transcript shows what failed
        // without dumping the whole stack to telemetry.
        failed: renderResult.results.filter((r) => !r.ok).map((r) => ({
          stateId: r.stateId,
          name: r.name,
          message: r.error?.message,
          category: r.error?.category,
        })),
      }),
    });

    if (renderResult.ok) return { finalResults: lastResults, refinementPasses };

    // Out of refinement budget: surface and stop.
    if (pass === MAX_AUTO_REFINEMENT_PASSES) {
      return { finalResults: lastResults, refinementPasses };
    }

    // Kick off a refinement turn with the runtime errors injected. We
    // rebuild the refinement prompt from current state (the agent may
    // have committed more states since the last pass).
    const projectForPrompt = parseMutatorBody(args.mutator);
    const refinementText = buildAutoRefinementText(renderResult.results, args.run.framework);
    const systemPrompt = buildRefinementPrompt({
      repoLabel: args.repoRoot,
      framework: args.run.framework,
      journey: args.targeted,
      parsedDs: args.parsedDs,
      currentProject: {
        states: projectForPrompt.states.map((s) => ({ id: s.id, name: s.name, jsx: s.code })),
        transitions: projectForPrompt.transitions,
      },
      refinementText,
    });
    const userMessage =
      'Some states failed the render check. Apply the fixes listed in the refinement text and call update_transition / commit_state to correct them. Do not introduce new states unless explicitly required to.';
    try {
      await runAgent({
        anthropicApiKey: args.anthropicApiKey,
        mode: 'extract',
        systemPrompt,
        userMessage,
        source: args.source,
        client: args.client,
        serviceToken: args.serviceToken,
        runId: args.runId,
        turnIndex: args.turnIndex,
        mutator: args.mutator,
        baseStateCount: projectForPrompt.states.length,
        parsedDs: args.parsedDs,
        dsCssClassNames: args.dsCssClassNames,
        isRefinement: true,
      });
      refinementPasses += 1;
    } catch (err) {
      log.error('auto-refinement turn failed', { runId: args.runId, error: String(err) });
      return { finalResults: lastResults, refinementPasses };
    }
  }
  return { finalResults: lastResults, refinementPasses };
}

function parseMutatorBody(mutator: ProjectMutator): {
  states: Array<{ id: string; name: string; code: string }>;
  transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
} {
  try {
    return JSON.parse(mutator.bodyJson()) as {
      states: Array<{ id: string; name: string; code: string }>;
      transitions: Array<{ id: string; fromStateId: string; toStateId: string; label: string }>;
    };
  } catch {
    return { states: [], transitions: [] };
  }
}

/**
 * Map a failed `StateRenderResult` to the `stateRenderStatus` slot it
 * belongs in. Parse errors land in `parseError` (same slot the daemon and
 * react-live's Babel-side use); every other category is a runtime/render
 * failure so it lands in `runtimeError`. The `runtimeError.hintTitle`
 * carries the harness's classification so users opening `_status.md` see
 * why something failed, not just that it did.
 */
function buildAgentErrorPayload(result: StateRenderResult): {
  parseError: { message: string; line?: number; column?: number } | null;
  runtimeError: {
    message: string;
    hintTitle?: string;
    hintSuggestion?: string;
    offendingComponent?: string;
  } | null;
} {
  const error = result.error;
  if (!error) {
    return { parseError: null, runtimeError: null };
  }
  if (error.category === 'parse_error') {
    return {
      parseError: { message: error.message },
      runtimeError: null,
    };
  }
  return {
    parseError: null,
    runtimeError: {
      message: error.message,
      hintTitle: error.category ? `agent: ${error.category}` : 'agent: render failed',
    },
  };
}

// Per-category "likely cause" hints, split by framework because the same
// category means a different mistake in each. React's undefined-access is
// usually a dotted member reference into a bundle export; Vue templates have no
// such construct, so there the same class is a composable (a store, a router, an
// `inject`) reaching for something the frame never provided. Handing the React
// hint to a Vue agent sends it hunting for a construct its markup cannot
// contain.
function refinementHint(
  framework: 'react' | 'vue',
  category: NonNullable<StateRenderResult['error']>['category'],
): string | null {
  if (category === 'unknown_component') {
    return framework === 'vue'
      ? "Likely cause: the tag doesn't match anything the design-system bundle exports, so Vue renders it as an empty unknown element instead of failing. Re-read the Available components list and use an exact exported name — and note that dotted tags (`<Foo.Bar>`) do NOT resolve in Vue, even when `Foo` is in scope."
      : "Likely cause: the component name isn't in scope. Re-read the Available components list and pick the closest documented component.";
  }
  if (category === 'render_threw') {
    return 'Likely cause: the component received props in an unexpected shape and threw during render. Re-read its canonical snippet in the system prompt above and match prop names and value shapes exactly.';
  }
  if (category === 'invalid_element_type' || category === 'undefined_access' || category === 'missing_context') {
    return framework === 'vue'
      ? 'Likely cause: the component calls a composable — a store, a router, an `inject()` — whose provider the frame does not supply, so the lookup came back undefined. Prefer a component that renders standalone, or give this one the props it needs rather than relying on ambient app state.'
      : "Likely cause: a dotted member reference (`<Foo.Bar>`) where `Bar` isn't actually a static property of `Foo` in the published bundle. Check the canonical snippet for `Foo` in the system prompt above — if the snippet doesn't use dotted access, neither should you.";
  }
  return null;
}

function buildAutoRefinementText(
  results: StateRenderResult[],
  framework: 'react' | 'vue',
): string {
  const failed = results.filter((r) => !r.ok);
  const sourceLabel = framework === 'vue' ? 'template' : 'JSX';
  const lines: string[] = [
    `The post-flight render check failed on ${failed.length} state${failed.length === 1 ? '' : 's'}. Fix each by editing the offending ${sourceLabel} with commit_state (overwrite by name) — do not introduce new states unless asked.`,
    '',
  ];
  for (const f of failed) {
    lines.push(`### State \`${f.name}\` (id: \`${f.stateId}\`)`);
    if (f.error?.category) lines.push(`Category: \`${f.error.category}\``);
    if (f.error?.message) lines.push(`Error: ${f.error.message}`);
    const hint = refinementHint(framework, f.error?.category);
    if (hint) lines.push(hint);
    lines.push('');
  }
  return lines.join('\n');
}

async function fail(
  client: ConvexClientWrapper,
  runId: ClaimedRun['_id'],
  turnIndex: { next: number },
  phase: string,
  message: string,
): Promise<void> {
  await recordFailure({
    label: 'journey',
    runId,
    phase,
    writeStatus: () =>
      client.updateRun(config.serviceToken, runId, {
        status: 'failed',
        currentPhase: phase,
        lastError: message,
      }),
    writeTranscript: () =>
      client.appendTurn(config.serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: message,
      }),
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

main().catch(async (err) => {
  // Top-level crash: capture the real exception (with stack) before the
  // stringified log line, then flush so the async transport delivers it
  // before the process dies.
  log.error('fatal', { error: String(err) });
  process.exit(1);
});
