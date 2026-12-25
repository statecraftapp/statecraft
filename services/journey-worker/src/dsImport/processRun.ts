// Per-run dispatcher for design-system imports. Called from the main polling
// loop after a successful `claimDsRun`. Owns the lifecycle:
//   claimed → boot turn → repo clone → agent loop → finalize → terminal state
//
// Phase 1: try_build is stubbed in tools.ts; finalize lands a kind:none DS row
// with no bundle attached. Phase 3 replaces the stub with the real Rust
// bundler and attaches bundle storage ids.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { log } from '../log.js';
import { describeError } from '../errors.js';
import { recordFailure } from '../failRun.js';
import { buildsAreSeparate } from '../buildHost/index.js';
import type {
  ClaimedDsRun,
  BackendClientWrapper,
  ProposedComponent,
  ProposedConfigPatch,
  StagedBundleInput,
} from '../backendClient.js';
import {
  RepoCloneError,
  cloneTargetFor,
  credentialFrom,
  shallowCloneRepo,
  type ClonedRepo,
} from '../repoIngest/git.js';
import { toRepoRef } from '../../../../backend/lib/repoCredential.js';
import { runDsAgent } from './agentLoop.js';
import {
  STAGED_DIR_NAME,
  computeBuildConfigHash,
  readBuildArtifactBytes,
  type StagedBuildArtifact,
} from './bundlerRunner.js';
import { buildAnalyzePrompt, buildRefinePrompt } from './prompts.js';
import { detectRepoBundler } from './detectBundler.js';
import { renderGeneratedManifest } from './manifest.js';
import { parseDesignSystemYaml } from './yamlValidator.js';
import { materializeFolderToTemp } from './materializeFolder.js';
import {
  FOLDER_PATH_NOT_RECORDED_MESSAGE,
  LocalFolderMissingError,
  folderPathNotRecorded,
  listFolderFiles,
  localBuildDir,
  removeLocalBuildDirIfEnded,
  localFolderPathFor,
  resolveLocalFolder,
} from '../localFolder.js';
import { workerCacheDir } from '../config.js';
import type { DsToolContext } from './tools.js';
import type { OfferedSetupCommand } from './setupCommand.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { fetchRunKey } from '../runKey.js';

export async function processDsRun(
  client: BackendClientWrapper,
  serviceToken: string,
  workerName: string,
  folderRelayUrl: string | null,
  run: ClaimedDsRun,
  readRunStatus: (runId: string) => Promise<string | null>,
): Promise<void> {
  log.info('ds: claimed run', {
    runId: run._id,
    status: run.status,
    repo: run.repoSource.repo ?? run.repoSource.label,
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
    const priorTurns = await client.raw.query(
      client.api.designSystemImports.getTurnsForRun,
      { serviceToken, runId: run._id },
    );
    if (priorTurns.length > 0) {
      const maxIdx = priorTurns.reduce(
        (m: number, t: { turnIndex: number }) => (t.turnIndex > m ? t.turnIndex : m),
        -1,
      );
      nextTurnIndex = maxIdx + 1;
    }
  } catch (err) {
    log.error('ds: seed turnIndex failed (using 0)', { runId: run._id, error: String(err) });
  }
  const turnIndex = { next: nextTurnIndex };

  try {
    await client.appendDsTurn(serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'worker_claimed', worker: workerName }),
    });
  } catch (err) {
    log.error('ds: append boot turn failed', { runId: run._id, error: String(err) });
    return;
  }

  // The run owner's own Anthropic key, or else the server's shared key.
  const { apiKey: runApiKey } = await fetchRunKey(client, serviceToken, run._id);

  // -- Refinement detection ---------------------------------------------------
  // A re-claimed run with prior proposedConfig is a refinement. The frontend's
  // submitRefinement mutation appends the user prompt as a turn and flips the
  // row back to `queued`. Phase 6 dropped the `lastSuccessfulConfig` half of
  // the guard so failed-state retries, where the agent never reached a green
  // build, still take the refinement path. The user's hint is what the agent
  // should act on, rather than a fresh analyze.
  const isRefinement = !!run.proposedConfig && Object.keys(run.proposedConfig).length > 0;

  // -- Resolve the repo tree (github clone, or issue-#223 folder materialize) -
  // Both produce a real on-disk `{ repoRoot, cleanup }` that the agent tools
  // and the bundler run against unchanged. `repoLabel` is the human-facing name
  // used in prompts (the repo spec, or the folder's display label).
  let cloned: ClonedRepo;
  let repoLabel: string;
  // Local mode: the agent and try_build work on the user's folder in place.
  let localFolder: DsToolContext['localFolder'];
  const localPath = run.repoSource.kind === 'folder' ? localFolderPathFor(run) : null;
  if (localPath) {
    // The folder is on this machine. Read it in place through the same filter
    // the daemon applies, and build it with its own node_modules. The build
    // installs nothing: a folder with nothing installed stops the run with
    // the command to run. Manifests and bundles go to a Statecraft-owned
    // directory. The build scratch goes into the folder's git-ignored
    // `.statecraft-live-build/`, where the daemon's own builds put theirs.
    repoLabel = run.repoSource.label?.trim() || 'your local folder';
    try {
      const root = await resolveLocalFolder(localPath);
      const visible = new Set((await listFolderFiles(root)).map((f) => f.path));
      localFolder = {
        visible: (rel) => visible.has(rel),
        buildDir: await localBuildDir(workerCacheDir(), run._id, readRunStatus),
      };
      cloned = { repoRoot: root, cleanup: async () => undefined };
    } catch (err) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        err instanceof LocalFolderMissingError ? 'folder_missing' : 'folder_read_failed',
        err instanceof Error ? err.message : String(err),
      );
      return;
    }
    log.info('ds: reading local folder in place', { runId: run._id, repoRoot: cloned.repoRoot });
  } else if (run.repoSource.kind === 'folder') {
    // Folder import: the user's daemon serves a filtered manifest over the
    // relay, and we download the whole tree into a temp dir so the bundler,
    // which needs a real tree, runs like a github clone. No GitHub and no
    // server-side path. The socket is fenced to this claim's attemptId.
    repoLabel = run.repoSource.label?.trim() || 'your local folder';
    // Local mode reads folders directly, and this run has no recorded path.
    if (folderPathNotRecorded(run)) {
      await fail(client, serviceToken, run._id, turnIndex, 'folder_path_not_recorded', FOLDER_PATH_NOT_RECORDED_MESSAGE);
      return;
    }
    if (!folderRelayUrl) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'folder_relay_unconfigured',
        'This worker is not configured for folder import (FOLDER_RELAY_URL is unset).',
      );
      return;
    }
    if (!run.attemptId) {
      // Should be unreachable, since the claim stamps attemptId. The relay
      // fences on it, so bail loudly rather than dial with an empty fence.
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'folder_missing_attempt',
        'Folder-import run has no attemptId at resolution time.',
      );
      return;
    }
    await client.updateDsRun(serviceToken, run._id, { currentPhase: 'connecting_folder' });
    await client.appendDsTurn(serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'connecting_folder', label: repoLabel }),
    });
    try {
      cloned = await materializeFolderToTemp({
        relayUrl: folderRelayUrl,
        runId: run._id,
        serviceToken,
        attemptId: run.attemptId,
      });
    } catch (err) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'folder_connect_failed',
        `Could not read the folder from your machine: ${err instanceof Error ? err.message : String(err)}. Make sure the Statecraft desktop app stayed open, then start the import again.`,
      );
      return;
    }
    log.info('ds: materialized folder', { runId: run._id, repoRoot: cloned.repoRoot });
  } else {
    // A clonable remote: GitHub or any other HTTPS host (issue #207).
    const target = cloneTargetFor(toRepoRef(run.repoSource));
    if (!target) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'invalid_repo',
        `repoSource.kind is ${run.repoSource.kind} but it carries no repository path.`,
      );
      return;
    }
    repoLabel = `${target.host}/${target.repoPath}`;

    let credentialResult: Awaited<ReturnType<typeof client.getDsRepoCredentialForRun>>;
    try {
      credentialResult = await client.getDsRepoCredentialForRun(serviceToken, run._id);
    } catch (err) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'repo_credential_fetch_failed',
        `Failed to resolve the credential for ${target.host}: ${String(err)}`,
      );
      return;
    }
    // No credential (null) or an unusable one (requiresReconnect) is not
    // fatal, because public repos clone anonymously on every host. A private
    // repo then 404s, where `classifyCloneError` names the right remedy for
    // that host.
    const credential = credentialFrom(credentialResult);

    await client.updateDsRun(serviceToken, run._id, { currentPhase: 'cloning_repo' });
    await client.appendDsTurn(serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'cloning_repo',
        repo: repoLabel,
        ref: run.repoSource.ref ?? '<default branch>',
      }),
    });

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
        serviceToken,
        run._id,
        turnIndex,
        `github_clone_${kind}`,
        err instanceof Error ? err.message : String(err),
      );
      return;
    }

    log.info('ds: cloned repo', { runId: run._id, repoRoot: cloned.repoRoot });
    for (const note of cloned.notes ?? []) {
      await client.appendDsTurn(serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: note,
      });
    }
  }

  // Mutable state shared with the agent's tools. Seeded from the run row on
  // refinement so the agent's `proposed_config` partial-merges land on top of
  // prior decisions instead of starting fresh.
  const proposedConfig: ProposedConfigPatch = {
    ...((run.proposedConfig as ProposedConfigPatch | undefined) ?? {}),
  };
  const proposedComponents: ProposedComponent[] = [
    ...(run.proposedComponents ?? []),
  ];

  // Detect whether the repo uses a supported native bundler (`build.bundler`).
  // Seed `proposedConfig` before the agent loop starts so both `try_build` and
  // `finalize` emit `build.bundler` (and skip legacy-only keys) automatically,
  // while leaving Vite < 4 and bundler-less repos on the legacy path.
  const detectedBundler = await detectRepoBundler(cloned.repoRoot, {
    subDir: proposedConfig.installCwd,
  });
  if (detectedBundler && !proposedConfig.bundler) {
    proposedConfig.bundler = detectedBundler.bundler;
    if (detectedBundler.bundlerConfig && !proposedConfig.bundlerConfig) {
      proposedConfig.bundlerConfig = detectedBundler.bundlerConfig;
    }
    if (detectedBundler.bundlerRoot && !proposedConfig.bundlerRoot) {
      proposedConfig.bundlerRoot = detectedBundler.bundlerRoot;
    }
    log.info('ds: detected repo bundler', {
      runId: run._id,
      bundler: detectedBundler.bundler,
      bundlerConfig: detectedBundler.bundlerConfig,
      bundlerRoot: detectedBundler.bundlerRoot,
      detectedVersion: detectedBundler.detectedVersion,
    });
  }

  // Flip to analyzing or building depending on mode. The schema's `analyzing`
  // state is the canonical "agent active" status, and `building` is reserved
  // for when try_build is in flight (Phase 3+).
  await client.updateDsRun(serviceToken, run._id, {
    status: 'analyzing',
    currentPhase: isRefinement ? 'refining' : 'agent_running',
  });
  await client.appendDsTurn(serviceToken, run._id, {
    turnIndex: turnIndex.next++,
    role: 'system',
    kind: 'phase',
    content: JSON.stringify({
      phase: isRefinement ? 'refining' : 'agent_running',
      mode: isRefinement ? 'refinement' : 'analyze',
    }),
  });

  // -- Build system prompt + user message ------------------------------------
  let systemPrompt: string;
  let userMessage: string;
  if (isRefinement) {
    // Pluck the most recent user/message turn, which is the refinement prompt.
    let refinementText = '';
    try {
      const turns = await client.raw.query(client.api.designSystemImports.getTurnsForRun, {
        serviceToken,
        runId: run._id,
      });
      const lastUser = [...turns].reverse().find(
        (t) => t.role === 'user' && t.kind === 'message',
      );
      refinementText = lastUser?.content ?? '';
    } catch (err) {
      log.error('ds: refinement prompt fetch failed', { runId: run._id, error: String(err) });
    }
    if (!refinementText) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'refinement_prompt_missing',
        'Refinement claimed but no user prompt found in transcript.',
      );
      await cloned.cleanup().catch(() => undefined);
      return;
    }
    systemPrompt = buildRefinePrompt({
      repoLabel,
      frameworkHint: run.frameworkHint,
      detectedBundler,
      currentConfig: proposedConfig as Record<string, unknown>,
      currentComponents: proposedComponents.map((c) => ({
        name: c.name,
        included: c.included,
      })),
      refinementText,
    });
    userMessage = `Apply the user's refinement to the import. The current proposed state is in the system prompt; only do what was asked.`;
  } else {
    systemPrompt = buildAnalyzePrompt({
      repoLabel,
      frameworkHint: run.frameworkHint,
      detectedBundler,
    });
    userMessage = `Analyze the repo (${repoLabel}) and produce a complete design-system import configuration. Start with read_package_json.`;
  }

  // -- Run the agent ---------------------------------------------------------
  let result: Awaited<ReturnType<typeof runDsAgent>>;
  try {
    result = await runDsAgent({
      anthropicApiKey: runApiKey,
      systemPrompt,
      userMessage,
      repoRoot: cloned.repoRoot,
      repoLabel,
      client,
      serviceToken,
      runId: run._id,
      turnIndex,
      proposedConfig,
      proposedComponents,
      localFolder,
    });

    await client.appendDsTurn(serviceToken, run._id, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: result.cancelled ? 'cancelled' : result.finalized ? 'staging' : 'agent_complete',
        iterations: result.iterations,
        stopReason: result.stopReason,
        usage: result.usage,
        cancelled: result.cancelled,
        finalized: result.finalized,
      }),
    });

    if (result.cancelled) {
      await client.updateDsRun(serviceToken, run._id, {
        status: 'idle',
        currentPhase: 'cancelled',
      });
      return;
    }

    // Local mode: the folder needs a command run in it first, such as a
    // package install. Statecraft does not change the folder on its own, so
    // the run stops with the commands, and the user starts it again.
    if (result.folderSetupNeeded) {
      await fail(
        client,
        serviceToken,
        run._id,
        turnIndex,
        'folder_setup_needed',
        result.folderSetupNeeded,
        result.folderSetupCommand ?? undefined,
      );
      return;
    }

    // Persist the last successful build's per-component render check so the
    // idle-review UI can badge each component. Maps the harness result to the
    // row's compact shape, and an `ok: false` entry carries its render error.
    // Best-effort: a failure here must not block staging the manifest.
    if (result.renderResults && result.renderResults.length > 0) {
      try {
        await client.recordComponentRenderStatus(
          serviceToken,
          run._id,
          result.renderResults.map((r) => ({
            name: r.name,
            status: r.ok ? ('ok' as const) : ('error' as const),
            message: r.ok ? undefined : r.error?.message?.slice(0, 600),
          })),
        );
      } catch (err) {
        log.warn('ds: failed to persist component render status', {
          runId: run._id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // -- Anti-dump backstop -------------------------------------------------
    // Hard guard against staging a design system where nothing renders (the
    // dubinc/dub case: 91 components, all broken). The finalize tool already
    // refuses to finalize on catastrophic render failure, so `result.finalized`
    // is normally false here. This is the backstop: whatever the agent did, if
    // the last render check shows a bundle-level load failure or every
    // component failing, the run lands in a `render_check_failed` diagnostic
    // phase and nothing is staged. Skipped checks (Vue, old CLI, empty catalog)
    // leave both signals null or empty and never trip this.
    const allComponentsFailed =
      !!result.renderResults &&
      result.renderResults.length > 0 &&
      result.renderResults.every((r) => !r.ok);
    if (result.renderBundleError || allComponentsFailed) {
      const diagnosis = result.renderBundleError
        ? `This design system built successfully, but its bundle could not be evaluated — so none of the components render. ${result.renderBundleError}`
        : `This design system built successfully, but all ${result.renderResults?.length ?? 0} components failed the render check, so none of them would work on the canvas.`;
      log.warn('ds: render check catastrophic — not staging', {
        runId: run._id,
        bundleError: result.renderBundleError ?? undefined,
        componentsChecked: result.renderResults?.length ?? 0,
      });
      await client.appendDsTurn(serviceToken, run._id, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase: 'render_check_failed' }),
      });
      await client.updateDsRun(serviceToken, run._id, {
        status: 'idle',
        currentPhase: 'render_check_failed',
        lastError: diagnosis,
      });
      return;
    }

    // -- Stage for user-confirmed publish ----------------------------------
    // Phase 4: the worker no longer auto-publishes. The agent's `finalize`
    // tool (Phase 2.5) validated the manifest, and here we stage it on the run
    // row and land in `idle` so the user reviews the proposed config and
    // components before clicking "Publish to workspace" in the editor, which
    // calls the public `publishToWorkspace` mutation to mint the DS row.
    if (result.finalized) {
      // The tool-layer invariant (finalized: true ⇒ generatedManifest set)
      // should hold, so a null here is a code bug rather than a runtime
      // condition. The defensive fallback re-renders and re-validates so we
      // never stage a manifest that was not gated.
      let manifest = result.generatedManifest;
      if (!manifest) {
        log.error('ds: finalized=true but generatedManifest=null — re-rendering as fallback', {
          runId: run._id,
        });
        manifest = renderGeneratedManifest({
          config: proposedConfig,
          components: proposedComponents,
          repo: repoLabel,
        });
        const fallbackValidation = parseDesignSystemYaml(manifest.dsYaml);
        if (!fallbackValidation.ok) {
          await fail(
            client,
            serviceToken,
            run._id,
            turnIndex,
            'stage_validation_failed',
            `Fallback YAML validation failed after agent finalized without a cached manifest: ${fallbackValidation.errors
              .slice(0, 5)
              .map((e) => `${e.path}: ${e.message}`)
              .join('; ')}`,
          );
          return;
        }
      }
      let stagedBundle: StagedBundleInput | undefined;
      if (result.stagedBuild) {
        try {
          stagedBundle = await uploadStagedBundleForRun({
            client,
            serviceToken,
            runId: run._id,
            proposedConfig,
            proposedComponents,
            dsYaml: manifest.dsYaml,
            staged: result.stagedBuild,
          });
        } catch (err) {
          log.warn('ds: staging bundle upload failed — falling back to manifest-only stage', {
            runId: run._id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      try {
        const stageResult = await client.markDsReadyForPublish(
          serviceToken,
          run._id,
          manifest,
          stagedBundle,
        );
        if (stageResult.alreadyPublished) {
          // Edge case: a refinement re-run on a row the user already
          // published. It should not happen, since submitRefinement gates on
          // `idle` and a published run is `done`, so log and exit cleanly.
          log.warn('ds: markReadyForPublish hit an already-published run', {
            runId: run._id,
            designSystemId: stageResult.designSystemId,
          });
          return;
        }
        log.info('ds: staged for user-confirmed publish', {
          runId: run._id,
          components: proposedComponents.filter((c) => c.included).length,
          stagedBundle: Boolean(stagedBundle),
        });
        await client.appendDsTurn(serviceToken, run._id, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'phase',
          content: JSON.stringify({
            phase: 'awaiting_publish_confirmation',
            components: proposedComponents.filter((c) => c.included).length,
            stagedBundle: Boolean(stagedBundle),
          }),
        });
      } catch (err) {
        await fail(
          client,
          serviceToken,
          run._id,
          turnIndex,
          'stage_failed',
          `Failed to stage manifest for publish: ${String(err)}`,
        );
      }
      return;
    }

    // The agent finished without a validated build, so no manifest was staged
    // and there is nothing publishable. Per the "a failure is a failure" flow
    // (issue #223 follow-up), end the run as `failed` with a clear reason drawn
    // from the agent's own closing explanation and let the user start a fresh
    // import. We deliberately do not park in a refinable `idle` here: that
    // state carried no manifest yet the UI framed it as "ready to publish"
    // (dead Publish button, no error), and in-place refinement cannot re-serve
    // a folder import anyway.
    await fail(
      client,
      serviceToken,
      run._id,
      turnIndex,
      'build_stuck',
      buildGiveUpMessage(result),
    );
  } catch (err) {
    log.errorWithCause('ds: agent loop error', err, { runId: run._id });
    await fail(
      client,
      serviceToken,
      run._id,
      turnIndex,
      'agent_error',
      `Agent loop failed: ${describeError(err)}`,
    );
  } finally {
    // Clean up any clean staged bundle directory written by `try_build`. On
    // team servers with separate build accounts, `cloned.cleanup()` removes
    // the build tree copy; in Local mode, `localFolder.buildDir` survives
    // until publish so we explicitly remove the staged bundle dir here.
    if (!buildsAreSeparate()) {
      const stagedDirs = new Set<string>();
      if (localFolder?.buildDir) {
        stagedDirs.add(path.join(localFolder.buildDir, STAGED_DIR_NAME));
      } else {
        stagedDirs.add(path.join(cloned.repoRoot, STAGED_DIR_NAME));
      }
      for (const dir of stagedDirs) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    try {
      await cloned.cleanup();
    } catch (err) {
      log.error('ds: repo cleanup failed', { runId: run._id, error: String(err) });
    }
    // Local mode: a run that failed here has ended, so its build directory
    // goes. A run waiting for the user to publish keeps it.
    if (localFolder) {
      await removeLocalBuildDirIfEnded(workerCacheDir(), run._id, async () =>
        (await client.getDsRunStatus(serviceToken, run._id))?.status,
      );
    }
  }
}

// Compose the human-facing failure reason when the agent gives up without a
// publishable config. Prefer the agent's own closing message (on exhaustion the
// prompt asks it to explain the blocker and the one thing to try next), and
// fall back to a generic line carrying the last build-error code. Always end
// with the "start a new import" nudge so the terminal state points somewhere.
function buildGiveUpMessage(result: {
  finalText: string | null;
  lastClassifiedError: string | null;
}): string {
  const restart =
    'This import has ended. Start a new import to try again — and give the agent a hint about what to change.';
  const agentText = result.finalText?.trim();
  if (agentText) {
    return `${agentText}\n\n${restart}`;
  }
  const cause = result.lastClassifiedError
    ? ` (last build error: ${result.lastClassifiedError})`
    : '';
  return `The agent stopped before it reached a publishable design system${cause}. ${restart}`;
}

async function fail(
  client: BackendClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  phase: string,
  message: string,
  // A command the failure offers the user to run, such as the folder's
  // install command. The run page shows it.
  setupCommand?: OfferedSetupCommand,
): Promise<void> {
  await recordFailure({
    label: 'ds',
    runId,
    phase,
    writeStatus: () =>
      client.updateDsRun(serviceToken, runId, {
        status: 'failed',
        currentPhase: phase,
        lastError: message,
        ...(setupCommand ? { lastErrorCommand: setupCommand } : {}),
      }),
    writeTranscript: () =>
      client.appendDsTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: message,
      }),
  });
}

const STAGED_UPLOAD_CONCURRENCY = 8;

/**
 * Upload the clean (map-free) staged bundle from the last green `try_build`
 * when `proposedConfig` still matches `staged.buildConfigHash` and every
 * component in `dsYaml` `scope:` / included `proposedComponents` is present in
 * `staged.bundleExports`. Returns `undefined` when staging should be skipped so
 * `publishToWorkspace` falls back to `processPublishRun`.
 */
export async function uploadStagedBundleForRun(opts: {
  client: Pick<BackendClientWrapper, 'generateStagedBundleUploadUrls'>;
  serviceToken: string;
  runId: Id<'runs'>;
  proposedConfig: ProposedConfigPatch;
  proposedComponents: ProposedComponent[];
  dsYaml: string;
  staged: StagedBuildArtifact;
  fetchImpl?: typeof fetch;
}): Promise<StagedBundleInput | undefined> {
  const { staged } = opts;
  const currentHash = computeBuildConfigHash(opts.proposedConfig);
  if (currentHash !== staged.buildConfigHash) {
    log.info('ds: skipping stagedBundle upload (config changed since last try_build)', {
      runId: opts.runId,
    });
    return undefined;
  }
  if (staged.bundleExports.length === 0) {
    return undefined;
  }

  const exportSet = new Set(staged.bundleExports);
  const parsedYaml = YAML.parse(opts.dsYaml) as { scope?: unknown } | null;
  if (!parsedYaml || !Array.isArray(parsedYaml.scope)) {
    return undefined;
  }
  for (const entry of parsedYaml.scope) {
    if (typeof entry !== 'string' || !exportSet.has(entry)) {
      log.info('ds: skipping stagedBundle upload (scope export missing from bundle)', {
        runId: opts.runId,
        missing: String(entry),
      });
      return undefined;
    }
  }
  for (const comp of opts.proposedComponents) {
    if (comp.included && !exportSet.has(comp.name)) {
      log.info('ds: skipping stagedBundle upload (included component missing from bundle)', {
        runId: opts.runId,
        missing: comp.name,
      });
      return undefined;
    }
  }

  // Filter out `.map` files as defense in depth (publish.rs already excludes them).
  const cleanAssets = staged.assets.filter(
    (a) => !a.path.toLowerCase().endsWith('.map') && !a.path.includes('..'),
  );
  const filesToUpload = staged.isMultiAsset
    ? cleanAssets
    : cleanAssets.filter(
        (a) => a.path === staged.entryPath || a.path === 'bundle.css',
      );
  if (filesToUpload.length === 0) return undefined;

  const { urls, limits } = await opts.client.generateStagedBundleUploadUrls(
    opts.serviceToken,
    opts.runId,
    filesToUpload.length,
  );
  if (urls.length !== filesToUpload.length) {
    throw new Error(
      `Expected ${filesToUpload.length} upload URLs, got ${urls.length}`,
    );
  }

  // Pre-check byte limits before POSTing blobs.
  const entryAsset = filesToUpload.find((a) => a.path === staged.entryPath);
  if (!entryAsset) return undefined;
  const cssAsset = filesToUpload.find((a) => a.path === 'bundle.css');
  if (limits.jsMaxBytes !== null && entryAsset.size > limits.jsMaxBytes) {
    log.warn('ds: staged JS exceeds server limit — skipping stage', {
      runId: opts.runId,
      size: entryAsset.size,
      limit: limits.jsMaxBytes,
    });
    return undefined;
  }
  if (
    cssAsset &&
    limits.cssMaxBytes !== null &&
    cssAsset.size > limits.cssMaxBytes
  ) {
    log.warn('ds: staged CSS exceeds server limit — skipping stage', {
      runId: opts.runId,
      size: cssAsset.size,
      limit: limits.cssMaxBytes,
    });
    return undefined;
  }
  if (staged.isMultiAsset) {
    const totalSize = filesToUpload.reduce((sum, a) => sum + a.size, 0);
    if (
      filesToUpload.length > limits.maxAssetCount ||
      (limits.totalMaxBytes !== null && totalSize > limits.totalMaxBytes)
    ) {
      log.warn('ds: staged multi-asset bundle exceeds server limit — skipping stage', {
        runId: opts.runId,
        count: filesToUpload.length,
        totalSize,
      });
      return undefined;
    }
  }

  const doFetch = opts.fetchImpl ?? fetch;
  const uploaded: Array<{
    path: string;
    storageId: Id<'_storage'>;
    contentType: string;
    size: number;
  }> = new Array(filesToUpload.length);

  let nextIdx = 0;
  const worker = async () => {
    for (;;) {
      const idx = nextIdx++;
      if (idx >= filesToUpload.length) return;
      const asset = filesToUpload[idx];
      const filePath = path.join(staged.stagedDir, asset.path);
      const bytes = await readBuildArtifactBytes(filePath, staged.stagedDir);
      const res = await doFetch(urls[idx], {
        method: 'POST',
        headers: { 'Content-Type': asset.contentType },
        body: new Uint8Array(bytes),
      });
      if (!res.ok) {
        throw new Error(
          `Upload failed for ${asset.path}: HTTP ${res.status}`,
        );
      }
      const body = (await res.json()) as { storageId?: string };
      if (!body.storageId) {
        throw new Error(`Upload response missing storageId for ${asset.path}`);
      }
      uploaded[idx] = {
        path: asset.path,
        storageId: body.storageId as Id<'_storage'>,
        contentType: asset.contentType,
        size: bytes.length,
      };
    }
  };

  const workers = Array.from(
    { length: Math.min(STAGED_UPLOAD_CONCURRENCY, filesToUpload.length) },
    () => worker(),
  );
  await Promise.all(workers);

  const uploadedEntry = uploaded.find((u) => u.path === staged.entryPath);
  if (!uploadedEntry) return undefined;
  const uploadedCss = uploaded.find((u) => u.path === 'bundle.css');

  return {
    buildConfigHash: staged.buildConfigHash,
    jsStorageId: uploadedEntry.storageId,
    ...(uploadedCss ? { cssStorageId: uploadedCss.storageId } : {}),
    ...(staged.isMultiAsset && staged.contentHash
      ? {
          assets: uploaded,
          entryPath: staged.entryPath,
          contentHash: staged.contentHash,
        }
      : {}),
    jsHash: staged.jsHash,
    ...(staged.cssHash ? { cssHash: staged.cssHash } : {}),
    bundleExports: staged.bundleExports,
    ...(staged.packageExports.length > 0
      ? { packageExports: staged.packageExports }
      : {}),
    hasFrame: staged.hasFrame,
  };
}
