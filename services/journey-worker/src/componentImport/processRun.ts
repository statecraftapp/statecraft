// Component-import run processor (issue #164), the inline half.
//
// Takes one design-system component and re-expresses its real source as editable
// canvas frames, one per meaningful variant. The project it mints is the
// component's pending edit (decision 2), which is what makes "preview it
// everywhere" and "revert to live" expressible without a detached copy to
// reconcile.
//
// Structurally this is Trace's processor with the capture step replaced by a
// repo read: same run-surface adapter shape, same `runAgent` + `ProjectMutator`,
// same render check. Nothing about the shared loop changes.
//
// # Where the source comes from (issue #244)
//
// Two arms, differing in one object:
//
//   github → shallow clone → LocalFsSource
//   folder → relay socket  → RemoteSocketSource
//
// Inline only reads and never compiles, so the folder arm streams reads rather
// than materializing the tree the way DS-import publish has to. That involves
// the user's machine only for the reads the agent makes, and costs nothing
// extra: the render check mounts each frame against the design system's
// already-published bundle rather than a fresh build, so no repo compilation
// happens on this half.
//
// Everything past the resolution boundary is source-agnostic. That is what the
// `FileSource` seam is for.

import type { Id } from '../../../../convex/_generated/dataModel.js';
import {
  makeRunSurfaceClient,
  runSurfaceMutatorApi,
  type ConvexClientWrapper,
  type ClaimedComponentImportRun,
} from '../convexClient.js';
import { runAgent } from '../agentLoop.js';
import { LocalFsSource, manifestFolderIn, type FileSource } from '../fileSource.js';
import { RemoteSocketSource } from '../remoteSource.js';
import {
  FOLDER_PATH_NOT_RECORDED_MESSAGE,
  LocalFolderMissingError,
  LocalFolderSource,
  folderPathNotRecorded,
  localFolderPathFor,
  resolveLocalFolder,
} from '../localFolder.js';
import { shallowCloneRepo, RepoCloneError, cloneTargetFor, credentialFrom } from '../repoIngest/git.js';
import { toRepoRef, type RepoCredential } from '../../../../convex/lib/repoCredential.js';
import { ProjectMutator } from '../projectMutator.js';
import { parseDs, type ParsedDs } from '../yamlScope.js';
import { renderStates } from '../renderHarness.js';
import { log } from '../log.js';
import { LocalAgentStoppedError } from '../localAgentBridge.js';
import { locateComponentSource } from './locate.js';
import { recordFailure } from '../failRun.js';
import { isCancelStateError } from '../convexClient.js';
import { cancelRequested, endCancelled, endIfCancelled, watchForCancel } from './cancel.js';
import { folderCheckoutNote } from './folderCheckout.js';
import { componentImportOutcome, type RenderCheckSummary } from './outcome.js';
import { componentProjectMeta } from '../../../../convex/lib/componentNaming.js';
import {
  buildComponentInlineSystemPrompt,
  buildComponentInlineUserMessage,
  formatTokenTable,
} from './prompts.js';

// Supporting files worth handing the agent alongside the component itself: a
// co-located stylesheet, the theme it reads tokens from, its stories. Bounded
// hard: every one is a round-trip on the folder arm, and the prompt already
// caps what reaches the model.
const MAX_SUPPORTING_FILES = 3;
const SUPPORTING_SUFFIXES = ['.css', '.scss', '.module.css', '.stories.tsx', '.stories.jsx'];

export async function processComponentImportRun(
  base: ConvexClientWrapper,
  serviceToken: string,
  anthropicApiKey: string,
  workerName: string,
  run: ClaimedComponentImportRun,
  // Passed in rather than read from a module-level config, matching the DS
  // processors: `loadConfig()` throws on missing env, so importing it at module
  // scope would make this file unloadable in any context without a full worker
  // environment. Null means folder-served runs are unsupported on this worker.
  folderRelayUrl: string | null,
): Promise<void> {
  const client = makeRunSurfaceClient(base, base.api.componentImports);
  const runId = run._id;
  const turnIndex = { next: 0 };

  log.info('claimed component-import run', {
    runId: run._id,
    component: run.componentName,
    repoKind: run.repoSource.kind,
    refinement: !!run.projectId,
  });

  // Seed past prior turns so a refinement re-claim doesn't collide.
  try {
    const prior = await client.listTurnsForRun(serviceToken, runId);
    if (prior.length > 0) {
      turnIndex.next = prior.reduce((m, t) => (t.turnIndex > m ? t.turnIndex : m), -1) + 1;
    }
  } catch (err) {
    log.error('component-import prior turn read failed', { runId: run._id, error: String(err) });
  }

  try {
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'worker_claimed', worker: workerName }),
    });
  } catch (err) {
    log.error('component-import append boot turn failed', { runId: run._id, error: String(err) });
    return;
  }

  // -- BYO key handoff --------------------------------------------------------
  let runApiKey = anthropicApiKey;
  try {
    const override = await base.getKeyOverrideForRun(serviceToken, run._id);
    if (override) {
      runApiKey = override;
    }
  } catch (err) {
    log.error('component-import byo key lookup failed (using shared key)', {
      runId: run._id,
      error: String(err),
    });
  }

  // -- Load DS scope ----------------------------------------------------------
  let parsedDs: ParsedDs | null = null;
  let dsName = 'the design system';
  let dsTokens: Record<string, unknown> = {};
  let manifestPath: string | null = null;
  try {
    const ds = await client.getDsForRun(serviceToken, runId);
    manifestPath = ds.manifestPath ?? null;
    dsName = (ds as { name?: string }).name ?? dsName;
    parsedDs = ds.yaml.trim() ? parseDs(ds) : null;
    dsTokens = (parsedDs as unknown as { tokens?: Record<string, unknown> })?.tokens ?? {};
    if (parsedDs && parsedDs.framework !== run.framework) {
      await fail(client, serviceToken, runId, turnIndex, 'framework_mismatch',
        `Design system framework (${parsedDs.framework}) does not match run framework (${run.framework}).`);
      return;
    }
  } catch (err) {
    await fail(client, serviceToken, runId, turnIndex, 'ds_fetch_failed',
      `Failed to load design system: ${String(err)}`);
    return;
  }

  // -- Resolve the file source (github clone | folder relay) -------------------
  let source: FileSource;
  let cleanupSource: () => Promise<void> = async () => undefined;
  // The folder the source is rooted at, relative to the repository root.
  // Empty unless the source is a clone of a repository whose manifest sits
  // in a sub-folder (`repo.path`).
  let sourceFolder = '';
  try {
    const resolved = await resolveSource(base, client, serviceToken, run, runId, turnIndex, folderRelayUrl, manifestPath);
    if (!resolved) return; // resolveSource already failed the run
    source = resolved.source;
    cleanupSource = resolved.cleanup;
    sourceFolder = resolved.folder;
  } catch (err) {
    await fail(client, serviceToken, runId, turnIndex, 'source_unavailable',
      `Could not reach the design system's source: ${String(err)}`);
    return;
  }

  const mutator = new ProjectMutator(client, serviceToken, runId, runSurfaceMutatorApi(base.api.componentImports));
  try {
    // A cancel that came during a step that does not watch for one, such as
    // a folder connection, ends the run here.
    if (await cancelRequested(client, serviceToken, runId)) {
      await endCancelled(client, serviceToken, runId, turnIndex);
      return;
    }

    // -- Locate + read the component's real source ----------------------------
    await client.updateRun(serviceToken, runId, {
      status: 'building',
      currentPhase: 'locating_component',
    });
    // Recorded so a run cancelled from here on shows which step it reached.
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'locating_component' }),
    });
    const located = await locateComponentSource(source, run.componentName);
    if (!located) {
      await fail(client, serviceToken, runId, turnIndex, 'component_not_found',
        `Couldn't find the source for "${run.componentName}" in ${
          run.repoSource.kind === 'folder'
            ? `the folder you selected${run.repoSource.label ? ` (${run.repoSource.label})` : ''}`
            : `${run.repoSource.repo}${sourceFolder ? ` (folder ${sourceFolder})` : ''}`
        }. It may be defined somewhere Statecraft can't see, or exported under a different name.`);
      return;
    }
    // `located.path` is relative to the source. The run and the project
    // record the path from the repository root, which the export agent and
    // the pull request use.
    const repoSourcePath = sourceFolder ? `${sourceFolder}/${located.path}` : located.path;
    log.info('component source located', {
      runId: run._id, path: repoSourcePath, via: located.via, chars: located.source.length,
    });

    // Persist before the agent runs. `baseSource` is the "before" the export
    // agent reads to see the frames as a change rather than a fresh design, so
    // it must be recorded as a fact about the repo, not reconstructed later
    // from whatever the model happened to say it read.
    // `componentSourcePath`/`baseSource` are accepted by
    // `componentImports.update` but absent from the shared `RunPatch` type,
    // which is journeyImports' shape, the same boundary cast trace makes for
    // `captureTitle`.
    await client.updateRun(serviceToken, runId, {
      componentSourcePath: repoSourcePath,
      baseSource: located.source,
      currentPhase: 'component_located',
    } as Parameters<ConvexClientWrapper['updateRun']>[2]);
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'component_located', path: repoSourcePath, via: located.via,
      }),
    });

    const supporting = await readSupportingFiles(source, located.path);

    // On the folder arm every read is a round-trip, so the search can be slow.
    if (await cancelRequested(client, serviceToken, runId)) {
      await endCancelled(client, serviceToken, runId, turnIndex);
      return;
    }

    // -- Mint the project ------------------------------------------------------
    let projectId: string;
    try {
      if (run.projectId) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await mutator.attachExistingProject(run.projectId as any);
        projectId = run.projectId;
      } else {
        // Shared with `statecraft component edit`'s mint path so the two cannot
        // drift (risk 6): a locally-minted component must be the same object as
        // one minted here rather than a lookalike.
        projectId = await mutator.init(
          componentProjectMeta({
            componentName: run.componentName,
            designSystemName: dsName,
            sourcePath: repoSourcePath,
            origin: 'agent',
          }),
        );
        await client.updateRun(serviceToken, runId, {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          projectId: projectId as any,
          currentPhase: 'project_minted',
        });
        await client.appendTurn(serviceToken, runId, {
          turnIndex: turnIndex.next++,
          role: 'system',
          kind: 'phase',
          content: JSON.stringify({ phase: 'project_minted', projectId }),
        });
      }
    } catch (err) {
      await fail(client, serviceToken, runId, turnIndex, 'project_mint_failed',
        `Failed to mint the component's project: ${String(err)}`);
      return;
    }

    if (await cancelRequested(client, serviceToken, runId)) {
      await endCancelled(client, serviceToken, runId, turnIndex);
      return;
    }

    // -- Run the inline agent --------------------------------------------------
    const tokenTable = formatTokenTable(dsTokens);
    const systemPrompt = buildComponentInlineSystemPrompt({
      componentName: run.componentName,
      framework: run.framework,
      dsName,
      scope: parsedDs?.scope ?? [],
      tokenTable: tokenTable || undefined,
    });
    const userMessage = buildComponentInlineUserMessage({
      componentName: run.componentName,
      sourcePath: located.path,
      source: located.source,
      supportingFiles: supporting,
    });

    await client.updateRun(serviceToken, runId, { currentPhase: 'inlining' });
    // The frames before the agent runs, to tell whether it built anything.
    const statesBefore = JSON.stringify(parseMutatorBody(mutator).states);
    const result = await runAgent({
      anthropicApiKey: runApiKey,
      mode: 'extract',
      systemPrompt,
      userMessage,
      source,
      client,
      serviceToken,
      runId,
      turnIndex,
      mutator,
      parsedDs: parsedDs ?? undefined,
    });
    await client.appendTurn(serviceToken, runId, {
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

    // -- Render check ----------------------------------------------------------
    // Decision 7a: on this half the render check is the verification. A frame
    // that references `styled`/`cva`/`clsx` passes every static check and then
    // throws as `undefined` at mount, and those frames are exactly the
    // before-and-after the export agent later reads to infer intent.
    const render =
      !result.cancelled && parsedDs?.bundleJsUrl
        ? await renderCheck(client, serviceToken, runId, turnIndex, parsedDs, mutator)
        : null;
    // A cancel that landed after the agent loop, during the render check, ends
    // the run as cancelled rather than ready.
    const writeFrameCount = () => mutator.flushBody();
    if (!result.cancelled && (await endIfCancelled(client, serviceToken, runId, turnIndex, writeFrameCount))) return;
    // The run page counts frames from the project row. Written before the
    // run ends, so "Cancelled" and "Partly built" give the real count.
    await writeFrameCount();

    const outcome = componentImportOutcome({
      cancelled: result.cancelled,
      componentName: run.componentName,
      statesBefore,
      statesAfter: JSON.stringify(parseMutatorBody(mutator).states),
      agentSummary: result.summary,
      render,
    });
    if (outcome.kind === 'failed') {
      log.info('component-import run ended without a usable frame', {
        runId: run._id,
        iterations: result.iterations,
        phase: outcome.phase,
      });
      await fail(client, serviceToken, runId, turnIndex, outcome.phase, outcome.message);
      return;
    }
    await client.updateRun(serviceToken, runId, { status: 'idle', currentPhase: outcome.phase });
  } catch (err) {
    // A cancel that landed between the checks above makes the next status
    // write fail with a `cancel-state-transition` CONFLICT. End the run as
    // cancelled rather than show that error.
    if (isCancelStateError(err)) {
      await endCancelled(client, serviceToken, runId, turnIndex, () => mutator.flushBody());
      return;
    }
    // `agent_stopped` tells the run page the coding agent stopped, so the
    // next step is a new run rather than a fix.
    // The coding agent's message already says what stopped, such as
    // "Claude Code stopped: …", so it is shown as it is.
    const stopped = err instanceof LocalAgentStoppedError;
    const message = err instanceof Error ? err.message : String(err);
    await fail(client, serviceToken, runId, turnIndex, stopped ? 'agent_stopped' : 'inline_failed',
      stopped ? message : `Statecraft could not build the frames: ${message}`);
  } finally {
    // The run page counts frames from the project row, which only this
    // write updates. Without it, a run cancelled after the agent built
    // frames says it built none.
    await mutator.flushBody();
    mutator.destroy();
    await cleanupSource().catch(() => undefined);
  }
}

// -----------------------------------------------------------------------------
// Source resolution: the one place the two repo kinds differ
// -----------------------------------------------------------------------------

async function resolveSource(
  base: ConvexClientWrapper,
  client: ConvexClientWrapper,
  serviceToken: string,
  run: ClaimedComponentImportRun,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  folderRelayUrl: string | null,
  manifestPath: string | null,
): Promise<{ source: FileSource; cleanup: () => Promise<void>; folder: string } | null> {
  // Local mode: read the recorded folder directly. See `localFolder.ts`.
  const localFolder = run.repoSource.kind === 'folder' ? localFolderPathFor(run) : null;
  if (localFolder) {
    try {
      const resolvedFolder = await resolveLocalFolder(localFolder);
      const local = await LocalFolderSource.open(resolvedFolder);
      const note = await folderCheckoutNote(resolvedFolder, run.prBase);
      if (note) {
        await client
          .appendTurn(serviceToken, runId, { turnIndex: turnIndex.next++, role: 'system', kind: 'message', content: note })
          .catch((err: unknown) => log.warn('component-import folder note not written', { runId: String(runId), error: String(err) }));
      }
      return { source: local, cleanup: () => local.close(), folder: '' };
    } catch (err) {
      await fail(client, serviceToken, runId, turnIndex,
        err instanceof LocalFolderMissingError ? 'folder_missing' : 'folder_read_failed',
        err instanceof Error ? err.message : String(err));
      return null;
    }
  }
  if (run.repoSource.kind === 'folder') {
    // Issue #244. The files live on the user's machine; the agent stays here
    // and reads them over the run-scoped relay socket. No clone, no GitHub
    // token, no install, and the daemon remains the enforcement point for
    // every path we ask for.
    // Local mode reads folders directly, and this run has no recorded path.
    if (folderPathNotRecorded(run)) {
      await fail(client, serviceToken, runId, turnIndex, 'folder_path_not_recorded', FOLDER_PATH_NOT_RECORDED_MESSAGE);
      return null;
    }
    if (!folderRelayUrl) {
      await fail(client, serviceToken, runId, turnIndex, 'folder_relay_unconfigured',
        'This worker is not configured for folder-served design systems (FOLDER_RELAY_URL is unset).');
      return null;
    }
    if (!run.attemptId) {
      await fail(client, serviceToken, runId, turnIndex, 'folder_missing_attempt',
        'Folder-served run has no attemptId.');
      return null;
    }
    await client.updateRun(serviceToken, runId, { currentPhase: 'connecting_folder' });
    try {
      const remote = await RemoteSocketSource.connect({
        relayUrl: folderRelayUrl,
        // `FolderRunId` covers every folder-servable table, so this needs no
        // cast — the relay and `_verifyFolderRelay` resolve it directly.
        runId: run._id,
        serviceToken,
        attemptId: run.attemptId,
        log,
      });
      return { source: remote, cleanup: () => remote.close(), folder: '' };
    } catch (err) {
      await fail(client, serviceToken, runId, turnIndex, 'folder_connect_failed',
        `Couldn't read the design system's folder from your machine: ${
          err instanceof Error ? err.message : String(err)
        }. Make sure the Statecraft desktop app is open, then try again.`);
      return null;
    }
  }

  // A clonable remote — GitHub or any other HTTPS host (issue #207).
  const target = cloneTargetFor(toRepoRef(run.repoSource));
  if (!target) {
    await fail(client, serviceToken, runId, turnIndex, 'invalid_repo',
      `repoSource.kind is ${run.repoSource.kind} but it carries no repository path.`);
    return null;
  }
  await client.updateRun(serviceToken, runId, { currentPhase: 'cloning_repo' });
  let credentialResult: RepoCredential | null;
  try {
    // This used to `as unknown as string` the action's result and pass the
    // whole object as the token, which stringified to "[object Object]" in the
    // clone URL, so component editing against a private repo could never have
    // authenticated. Fixed here by going through the shared `credentialFrom`.
    credentialResult = (await base.raw.action(base.api.componentImports.getRepoCredentialForRun, {
      serviceToken,
      runId: run._id,
    })) as RepoCredential | null;
  } catch (err) {
    await fail(client, serviceToken, runId, turnIndex, 'repo_credential_failed',
      `Couldn't get access to ${target.host}/${target.repoPath}: ${String(err)}`);
    return null;
  }
  // A large repository takes a minute or more to clone. A cancel stops git
  // straight away rather than after the clone.
  const cancelWatch = watchForCancel(client, serviceToken, runId);
  try {
    const cloned = await shallowCloneRepo({
      ...target,
      ref: run.repoSource.ref,
      credential: credentialFrom(credentialResult),
      runId: `component-${run._id}`,
      signal: cancelWatch.signal,
    });
    for (const note of cloned.notes ?? []) {
      await client.appendTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'message',
        content: note,
      });
    }
    // A monorepo's design system lives in a sub-folder: the manifest's
    // `repo.path`. Read from there, so the component search and the agent's
    // listings start in the design system rather than the repository root.
    let folder: { rel: string; abs: string };
    try {
      folder = await manifestFolderIn(cloned.repoRoot, manifestPath);
    } catch (err) {
      await cloned.cleanup().catch(() => undefined);
      await fail(client, serviceToken, runId, turnIndex, 'repo_path_invalid',
        err instanceof Error ? err.message : String(err));
      return null;
    }
    return { source: new LocalFsSource(folder.abs), cleanup: cloned.cleanup, folder: folder.rel };
  } catch (err) {
    if (err instanceof RepoCloneError && err.kind === 'cancelled') {
      await endCancelled(client, serviceToken, runId, turnIndex);
      return null;
    }
    const message = err instanceof RepoCloneError ? err.message : `Clone failed: ${String(err)}`;
    await fail(client, serviceToken, runId, turnIndex, 'clone_failed', message);
    return null;
  } finally {
    cancelWatch.stop();
  }
}

/**
 * Co-located files worth showing the agent: a stylesheet next to the component,
 * or its stories (a hand-written list of the variants worth a frame).
 * Best-effort, since a miss costs fidelity rather than the run.
 */
async function readSupportingFiles(
  source: FileSource,
  componentPath: string,
): Promise<Array<{ path: string; contents: string }>> {
  const out: Array<{ path: string; contents: string }> = [];
  const stem = componentPath.replace(/\.[^./]+$/, '');
  for (const suffix of SUPPORTING_SUFFIXES) {
    if (out.length >= MAX_SUPPORTING_FILES) break;
    const cand = `${stem}${suffix}`;
    try {
      const text = await source.readRaw(cand);
      if (text) out.push({ path: cand, contents: text });
    } catch {
      // ignore — supporting files are optional
    }
  }
  return out;
}

// -----------------------------------------------------------------------------
// Shared helpers (same shape as trace/processRun.ts)
// -----------------------------------------------------------------------------

function parseMutatorBody(mutator: ProjectMutator): {
  states: Array<{ id: string; name: string; code: string }>;
} {
  try {
    return JSON.parse(mutator.bodyJson());
  } catch {
    return { states: [] };
  }
}

async function renderCheck(
  client: ConvexClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  parsedDs: ParsedDs,
  mutator: ProjectMutator,
): Promise<RenderCheckSummary | null> {
  const project = parseMutatorBody(mutator);
  if (project.states.length === 0) return null;
  const states = project.states.map((s) => ({ stateId: s.id, name: s.name, jsx: s.code }));
  try {
    const render = await renderStates({ parsedDs, states });
    const failures = render.results.filter((r) => r.error);
    await client.appendTurn(serviceToken, runId, {
      turnIndex: turnIndex.next++,
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({
        phase: 'render_check',
        stateCount: states.length,
        failures: failures.length,
        failing: failures.map((f) => f.name ?? f.stateId),
        ...(render.skipped ? { skipped: render.skipped } : {}),
      }),
    });
    const first = failures[0];
    return {
      checked: render.results.length,
      failed: failures.length,
      first: first ? { name: first.name ?? first.stateId, message: first.error?.message ?? 'Unknown error' } : undefined,
    };
  } catch (err) {
    log.error('component-import render check failed', { runId: String(runId), error: String(err) });
    return null;
  }
}


async function fail(
  client: ConvexClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  turnIndex: { next: number },
  phase: string,
  message: string,
): Promise<void> {
  // A step that fails after the user cancelled ends the run as cancelled. The
  // user asked for the run to stop, so the error is not news to them.
  if (await cancelRequested(client, serviceToken, runId)) {
    await endCancelled(client, serviceToken, runId, turnIndex);
    return;
  }
  await recordFailure({
    label: 'component-import',
    runId: String(runId),
    phase,
    writeStatus: () =>
      client.updateRun(serviceToken, runId, {
        status: 'failed',
        currentPhase: phase,
        lastError: message,
      }),
    writeTranscript: () =>
      client.appendTurn(serviceToken, runId, {
        turnIndex: turnIndex.next++,
        role: 'system',
        kind: 'phase',
        content: JSON.stringify({ phase, error: message }),
      }),
  });
}
