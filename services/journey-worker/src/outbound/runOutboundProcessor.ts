// Shared outbound-run processor envelope (issue #219). The proposal (#208) and
// export (#186) processors were ~90% identical: seed turnIndex → `worker_claimed`
// turn → BYO-key handoff → resolve GitHub token (identical not-connected /
// suspended / needs-write / repo-not-in-install branches) → clone → read the
// project out of its Y.Doc → load the DS scope → run the shared outbound agent
// with identical callbacks → record usage → terminal disposition → cleanup. All
// of that (including the security-relevant stale-attempt / cancel-state
// classification and the `/tmp/journey-cache/<prefix>-<runId>` wipe) lives here
// once.
//
// What stays per-family is supplied by an `OutboundProcessorDescriptor`: the
// Backend adapter (`backend`), the only api.*Runs-namespace-bound part, kept
// concrete-typed in each thin processRun because the two namespaces' Id brands
// can't be unified without erasing types, plus the clone-ref accessor (export
// clones the accumulated work branch with a base-branch fallback; proposal
// clones a single ref), the design filter, the prompt builders, the tool-context
// builder, and the terminal disposition. See proposal/processRun.ts +
// export/processRun.ts (each now ~a descriptor) and `ARCHITECTURE.md`.

import { noGithubCredentialMessage } from '../githubRemedy.js';
import { githubHost } from '../../../../backend/lib/providerUrls.js';
import { gitHostName, insecureHttpTokenMessage } from '../../../../backend/lib/ssrfGuard.js';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { log } from '../log.js';
import { unexpectedRunErrorMessage } from '../errors.js';
import { isStaleAttemptError, isCancelStateError } from '../backendClient.js';
import { recordFailure } from '../failRun.js';
import { parseDs, type ParsedDs } from '../yamlScope.js';
import {
  RepoCloneError,
  cloneTargetFor,
  credentialFrom,
  shallowCloneRepo,
  type ClonedRepo,
} from '../repoIngest/git.js';
import {
  describeGitlabPermissions,
  type CredentialScope,
  type RepoCredential,
  type RepoRef,
} from '../../../../backend/lib/repoCredential.js';
import {
  readProjectFromYjs,
  ProjectTooLargeError,
  type ProjectReadout,
  type YjsHydrationSource,
} from './readProject.js';
import { runOutboundAgent, type AgentRunResult, type OutboundToolDef } from './agentLoop.js';
import type { BridgeChannel } from '../localAgentBridge.js';
import { makeGitWriteApi, type GitWriteApi } from './gitWriteApi.js';
import { materializeFolderToTemp } from '../dsImport/materializeFolder.js';
import {
  FOLDER_PATH_NOT_RECORDED_MESSAGE,
  LocalFolderMissingError,
  copyFolderToTemp,
  folderPathNotRecorded,
  resolveLocalFolder,
} from '../localFolder.js';
import { ANTHROPIC_MODEL, resolveWorkerAnthropicModel } from '../model.js';
import { type RunKey } from '../runKey.js';

// Was a locally-declared mirror of the Backend action's return union; issue #207
// made it an alias of the shared contract so the two can't drift.
export type OutboundTokenResult = RepoCredential | null;

export interface DsProjection {
  yaml: string;
  framework: 'react' | 'vue';
  bundleExports: string[];
  hasFrame: boolean;
  bundleJsUrl: string | null;
  bundleCssUrl: string | null;
}

// The api.*Runs-bound calls, built per-family in the thin processRun (closing
// over the concrete `api.proposalRuns` / `api.exportRuns` namespace + the run's
// serviceToken / id / attemptId). Every write is attempt-fenced server-side; a
// stale write throws `[stale_attempt]` which the envelope lets propagate.
export interface OutboundRunBackend {
  getExistingTurns(): Promise<Array<{ turnIndex: number; role: string; content: string; kind: string }>>;
  updateRun(patch: Record<string, unknown>): Promise<void>;
  appendTurn(turn: {
    turnIndex: number;
    role: 'user' | 'assistant' | 'system';
    content: string;
    kind: 'message' | 'phase';
  }): Promise<void>;
  getRepoCredential(): Promise<OutboundTokenResult>;
  /** Whether this deployment has a GitHub App (`githubRemedy.ts`). */
  githubAppConfigured(): Promise<boolean>;
  getDs(): Promise<DsProjection | null>;
  /**
   * Single-project yjs source. Optional because the preview build reads N
   * component projects instead and supplies `readDesign` (see there).
   */
  hydration?: YjsHydrationSource;
  getStatus(): Promise<{ status: string } | null>;
  drainQueued(): Promise<string[]>;
  getKey(): Promise<RunKey>;
  /**
   * The channel to the user's coding agent when it carries out this run's
   * model part, or null to use an Anthropic key. See `localAgentBridge.ts`.
   */
  localAgent?(): Promise<BridgeChannel | null>;
}

// Outcome object the family's tools mutate and its `finalize` reads. Kept loose
// here so both ProposalOutcome ({ published }) and ExportOutcome ({ pr }) flow
// through by structural compatibility.
export interface OutboundOutcome {
  fatalError?: string;
  published?: unknown;
  pr?: unknown;
}

export interface OutboundToolBuildContext<Run> {
  runId: string;
  repoRoot: string;
  /**
   * How this run writes back, or null when it can't.
   *
   * Null on a folder-served run (issue #244): no repo identity, no credential,
   * which is why it cannot open a pull request. Also null for a host whose
   * REST API we have no implementation for. Tool factories that need it must
   * say so; `open_pr` is withheld from the tool list rather than handed empty
   * strings, so the impossibility is structural rather than a runtime
   * surprise.
   *
   * Replaced `owner` / `repo` / `accessToken` in issue #207 Phase 2: those three
   * only ever existed to be reassembled into GitHub REST calls, and a GitLab
   * merge request isn't addressable that way.
   */
  writeApi: GitWriteApi | null;
  design: ProjectReadout;
  parsedDs: ParsedDs | null;
  run: Run;
  updateRun: (patch: Record<string, unknown>) => Promise<void>;
  getStatus: () => Promise<{ status: string } | null>;
  // Whatever `desc.resolveExtraContext` returned (e.g. a resolved third-party
  // integration token). Loose here; the family's buildTools narrows it.
  extras: unknown;
}

export interface OutboundFinalizeContext<Run> {
  run: Run;
  result: AgentRunResult;
  outcome: OutboundOutcome;
  updateRun: (patch: Record<string, unknown>) => Promise<void>;
  fail: (phase: string, message: string) => Promise<void>;
  // The clone still exists here: `finalize` is called before the cleanup
  // `finally` below. Export's stop-after-verify mode (issue #164) needs it to
  // build the verified tree in place; every other family ignores it.
  // `undefined` only if the run failed before the clone.
  repoRoot: string | undefined;
  /**
   * sha256 of every file as it was downloaded, for a folder-served run
   * (issue #244). Diffing the agent's tree against this is how the local apply
   * knows what changed, and each hash is the `sha256Before` precondition that
   * stops a stale change clobbering work someone did in the meantime.
   *
   * `undefined` on the github arm, since a clone has nothing to write back to.
   */
  folderHashes: Map<string, string> | undefined;
}

export interface OutboundProcessorDescriptor<Run> {
  // 'proposal' | 'export': drives log prefixes, the `/tmp/journey-cache`
  // subdir, and the crash message ("The <kind> worker hit …").
  kind: 'proposal' | 'export' | 'preview';
  // The `needs_write` reconnect message differs per family (issue vs PR write);
  // the other three GitHub-reconnect messages are identical.
  needsWriteMessage: string;
  emptyDesignMessage: string;
  isRefinement: (run: Run) => boolean;
  // Runs after repo-spec parse, before the clone. Non-null return fails the run
  // (export uses it to guard a missing work branch); proposal returns null.
  precheck: (run: Run) => { phase: string; message: string } | null;
  /**
   * Where this run's tree comes from. Was `getRepoSpec: (run) => string` (an
   * `owner/name`) until issue #207; a GitLab nested group can't be expressed
   * that way, and the host is no longer implicit.
   */
  getRepoRef: (run: Run) => RepoRef | null;
  /**
   * True when this run only reads the repository, such as a plan for
   * Markdown, Linear or Notion. Such a run clones with no token first and
   * asks for a credential only when the host refuses the read. Omitted means
   * the run writes, so it needs a credential before it clones.
   */
  readsOnly?: (run: Run) => boolean;
  /**
   * Overrides the default "read the project out of its Y.Doc" step.
   *
   * Every other outbound family is one run, one project. The preview build is
   * one run, N component projects (decision 6: a single agent run over a single
   * tree, because N runs would verify each change in isolation and never prove
   * the combination compiles). It supplies this to merge them into one readout.
   */
  readDesign?: (run: Run) => Promise<ProjectReadout>;
  /**
   * Non-null when this run's source is a folder served from the user's own
   * machine (issue #244) rather than a GitHub repo, in which case there is
   * nothing to clone and no installation token to fetch. The envelope
   * materializes the tree over the #223 relay instead and skips the whole
   * GitHub branch.
   *
   * Descriptors whose runs can never be folder-served simply omit this.
   */
  resolveFolderSource?: (run: Run) => {
    attemptId: string | undefined;
    /** Null when this worker has no FOLDER_RELAY_URL configured. */
    relayUrl: string | null;
    serviceToken: string;
    /**
     * Local mode: the folder's path on this machine (see `localFolder.ts`).
     * When set, the tree is copied from disk and the relay is not used.
     */
    localPath?: string | null;
  } | null;
  // `primary` = the ref to clone (undefined → the repo default branch). If the
  // primary clone 404s on a missing ref/branch and `fallback` is set + distinct,
  // the envelope retries the fallback (export's work-branch → base degrade).
  resolveCloneRefs: (run: Run) => { primary: string | undefined; fallback?: string };
  applyDesignFilter: (design: ProjectReadout, run: Run) => ProjectReadout;
  buildSystemPrompt: (run: Run) => string;
  // `run` is passed so creation-time context riding the row (the user's brief)
  // can reach the message builders on first and refinement turns: a refinement
  // claim is a fresh agent loop, so anything not restated is forgotten.
  buildUserMessage: (args: { isRefinement: boolean; refinementText: string | undefined; run: Run }) => string;
  buildTools: (ctx: OutboundToolBuildContext<Run>) => { tools: OutboundToolDef[]; outcome: OutboundOutcome };
  // Optional step after the clone, design read and DS load, before buildTools.
  // It may write into the clone and returns the design the agent reads. Export
  // uses it to copy the design's images into the repository.
  prepareDesign?: (args: {
    run: Run;
    repoRoot: string;
    design: ProjectReadout;
    parsedDs: ParsedDs | null;
  }) => Promise<ProjectReadout>;
  finalize: (ctx: OutboundFinalizeContext<Run>) => Promise<void>;
  // Optional pre-agent step to resolve extra credentials/config the tools need
  // (e.g. a third-party integration token for a native publish destination).
  // Runs after the repo clone + design read, before buildTools; a not-ok result
  // fails the run cleanly (before burning an agent turn). Its `extras` is passed
  // through to buildTools' ctx.
  resolveExtraContext?: (
    run: Run,
  ) => Promise<{ ok: false; phase: string; message: string } | { ok: true; extras: unknown }>;
  backend: OutboundRunBackend;
}

/**
 * True when a clone failed because the host wants a sign-in: it hid the
 * repository, refused the request or rejected the credential. A read-only run
 * then retries with the user's credential.
 */
export function isSignInCloneError(err: unknown): boolean {
  return err instanceof RepoCloneError && (err.kind === 'not_found' || err.kind === 'auth_failed' || err.kind === 'forbidden');
}

export async function runOutboundProcessor<Run extends { _id: string; attemptId?: string }>(
  workerName: string,
  run: Run,
  desc: OutboundProcessorDescriptor<Run>,
): Promise<void> {
  const runId = run._id;
  const prefix = desc.kind;
  const backend = desc.backend;
  const turnIndex = { next: 0 };

  // A cancelled refinement leaves the earlier result usable, so it ends with
  // phase `refinement_cancelled`. A cancelled first run ends `cancelled`, and
  // every page shows it as cancelled (`backend/lib/runCancel.ts`).
  const refining = desc.isRefinement(run);
  const updateRun = (patch: Record<string, unknown>) =>
    backend.updateRun(
      refining && patch.currentPhase === 'cancelled'
        ? { ...patch, currentPhase: 'refinement_cancelled' }
        : patch,
    );
  const appendTurn = async (turn: {
    role: 'user' | 'assistant' | 'system';
    kind: 'message' | 'phase';
    content: string;
  }) => {
    await backend.appendTurn({ turnIndex: turnIndex.next++, role: turn.role, content: turn.content, kind: turn.kind });
  };

  let cleanupRepo: (() => Promise<void>) | null = null;
  // Held for `finalize`, which runs before the cleanup `finally` (issue #164).
  let clonedRepoRoot: string | undefined;
  let materializedHashes: Map<string, string> | undefined;

  const fail = async (phase: string, message: string) => {
    await recordFailure({
      label: prefix,
      runId,
      phase,
      writeStatus: () => updateRun({ status: 'failed', currentPhase: phase, lastError: message }),
      writeTranscript: () =>
        backend.appendTurn({
          turnIndex: turnIndex.next++,
          role: 'system',
          content: message,
          kind: 'message',
        }),
    });
  };

  try {
    // Seed turnIndex from any existing transcript (refinement continues it).
    const existingTurns = await backend.getExistingTurns();
    turnIndex.next = existingTurns.length;
    const isRefinement = desc.isRefinement(run);

    await appendTurn({
      role: 'system',
      kind: 'phase',
      content: JSON.stringify({ phase: 'worker_claimed', worker: workerName }),
    });

    // The run owner's own Anthropic key, or else the server's shared key.
    const { apiKey } = await backend.getKey();

    // -- Resolve the tree: folder materialize (#244) or GitHub clone ---------
    //
    // A folder-served run has no repo identity and no installation, so the
    // entire GitHub branch below (token, spec parse, clone) is skipped. What
    // it produces is the same `{ repoRoot, cleanup }` the clone produces, so
    // everything downstream (write guard, verify, build) is untouched.
    const folderSource = desc.resolveFolderSource?.(run) ?? null;
    // Shared across both arms. `parsed`/`accessToken` stay null on the folder
    // arm: there is no repo to name and no installation to hold, which is
    // precisely why a folder run cannot open a pull request (issue #244 routes
    // its handoff through a local apply instead).
    let cloned: ClonedRepo;
    // The ref the write API is built from. Stays null on the folder arm, which
    // is what makes `writeApi` null and `open_pr` structurally absent there.
    let repoRefForTools: RepoRef | null = null;
    let accessToken: string | null = null;
    // App installation or the user's own token. Picks the write-error hint.
    let credentialScope: CredentialScope | undefined;

    if (folderSource?.localPath) {
      // The folder is on this machine: copy its visible files into a temp
      // tree for the agent to edit. The user's folder changes only through an
      // approved write-back.
      await updateRun({ status: 'cloning_repo', currentPhase: 'copying_folder' });
      try {
        const root = await resolveLocalFolder(folderSource.localPath);
        const copy = await copyFolderToTemp({ root, runId, tmpPrefix: prefix });
        cleanupRepo = copy.cleanup;
        clonedRepoRoot = copy.repoRoot;
        materializedHashes = copy.hashes;
        cloned = { repoRoot: copy.repoRoot, cleanup: copy.cleanup };
      } catch (err) {
        await fail(
          err instanceof LocalFolderMissingError ? 'folder_missing' : 'folder_read_failed',
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
    } else if (folderSource) {
      // Local mode reads folders directly, and this run has no recorded path.
      if (folderPathNotRecorded({ repoSource: { kind: 'folder' }, folderLocalPath: folderSource.localPath ?? undefined })) {
        await fail('folder_path_not_recorded', FOLDER_PATH_NOT_RECORDED_MESSAGE);
        return;
      }
      if (!folderSource.relayUrl) {
        await fail(
          'folder_relay_unconfigured',
          'This worker is not configured for folder-served design systems (FOLDER_RELAY_URL is unset).',
        );
        return;
      }
      if (!folderSource.attemptId) {
        await fail('folder_missing_attempt', 'Folder-served run has no attemptId.');
        return;
      }
      await updateRun({ status: 'cloning_repo', currentPhase: 'connecting_folder' });
      try {
        const mat = await materializeFolderToTemp({
          relayUrl: folderSource.relayUrl,
          // Every folder-servable table is covered by `FolderRunId`.
          runId: runId as Parameters<typeof materializeFolderToTemp>[0]['runId'],
          serviceToken: folderSource.serviceToken,
          attemptId: folderSource.attemptId,
          tmpPrefix: prefix,
        });
        cleanupRepo = mat.cleanup;
        clonedRepoRoot = mat.repoRoot;
        materializedHashes = mat.hashes;
        cloned = { repoRoot: mat.repoRoot, cleanup: mat.cleanup };
      } catch (err) {
        await fail(
          'folder_connect_failed',
          `Couldn't read the design system's folder from your machine: ${
            err instanceof Error ? err.message : String(err)
          }. Make sure the Statecraft desktop app stayed open, then try again.`,
        );
        return;
      }
    } else {
    const repoRef = desc.getRepoRef(run);
    repoRefForTools = repoRef;
    const target = cloneTargetFor(repoRef);
    if (!target) {
      await fail('bad_repo_spec', 'This run has no repository to clone.');
      return;
    }
    const refs = desc.resolveCloneRefs(run);
    // Clone `refs.primary`, falling back to `refs.fallback` when the primary
    // ref is missing (export's work-branch to base degrade).
    const cloneWith = async (credential: ReturnType<typeof credentialFrom>): Promise<ClonedRepo> => {
      const clone = (ref: string | undefined) =>
        shallowCloneRepo({ ...target, ref, credential, runId: `${prefix}-${runId}` });
      try {
        return await clone(refs.primary);
      } catch (err) {
        const branchMissing =
          err instanceof RepoCloneError && (err.kind === 'ref_not_found' || err.kind === 'not_found');
        if (refs.fallback === undefined || refs.fallback === refs.primary || !branchMissing) throw err;
        log.warn(`${prefix}: primary-ref clone failed, falling back`, { runId, primary: refs.primary });
        return clone(refs.fallback);
      }
    };
    const pre = desc.precheck(run);
    if (pre) {
      await fail(pre.phase, pre.message);
      return;
    }
    // A run that only reads tries the clone with no token first, so a public
    // repository needs no credential.
    let anonymous: ClonedRepo | null = null;
    const readsOnly = desc.readsOnly?.(run) ?? false;
    if (readsOnly) {
      await updateRun({ status: 'cloning_repo', currentPhase: 'cloning_repo' });
      try {
        anonymous = await cloneWith(null);
      } catch (err) {
        if (!isSignInCloneError(err)) {
          await fail('clone_failed', err instanceof RepoCloneError ? err.message : `Clone failed: ${String(err)}`);
          return;
        }
        log.info(`${prefix}: clone with no token was refused; using the credential`, { runId });
      }
    }
    if (anonymous) {
      cloned = anonymous;
    } else {
      // Resolve the repo credential. A run that writes needs it to publish
      // the issue or open the PR. A run that only reads needs it when the
      // host refused the read with no token.
      const credentialResult = await backend.getRepoCredential();
      if (!credentialResult) {
        const refused = readsOnly ? `${target.host} would not let Statecraft read this repository without signing in. ` : '';
        await fail(
          'repo_not_connected',
          refused +
            (target.host === githubHost()
              ? noGithubCredentialMessage(await backend.githubAppConfigured())
              : `You have not connected ${target.host}. Add a credential under Account → Integrations. Then try again.`),
        );
        return;
      }
      if (credentialResult.requiresReconnect || !credentialResult.accessToken) {
        const reason = 'reason' in credentialResult && credentialResult.reason
          ? credentialResult.reason
          : 'suspended';
        // When Backend could introspect the token it tells us exactly which
        // permissions are missing, unlike every family's generic
        // GitHub-App-worded message, which sends a GitLab user to a page that
        // doesn't exist for them.
        const missing =
          'missingPermissions' in credentialResult ? credentialResult.missingPermissions : undefined;
        const message =
          reason === 'needs_write'
            ? missing?.length
              ? `Your ${target.host} token is missing ${describeGitlabPermissions(missing)}. Re-mint it with those permissions on this project, reconnect it under Account → Integrations, then retry.`
              : target.host === githubHost() && credentialResult.scope === 'connection'
                ? 'Your GitHub token can only read this repository. Replace it under Account → Integrations → GitHub access with a token that can write, then retry.'
                : desc.needsWriteMessage
            : reason === 'repo_not_in_install'
              ? 'This repository isn\'t included in the Statecraft GitHub App installation. Add it under Account → Integrations → "Manage on GitHub", then retry.'
              : reason === 'reconnect'
                ? `Your ${target.host} credential stopped working. Reconnect it under Account → Integrations, then retry.`
                : reason === 'insecure_http'
                  ? `${insecureHttpTokenMessage(gitHostName(target.host))} Change the host under Account → Integrations, then retry.`
                  : "Statecraft's GitHub App installation is suspended. Re-enable it on GitHub and retry.";
        await fail(`repo_${reason}`, message);
        return;
      }
      accessToken = credentialResult.accessToken;
      credentialScope = credentialResult.scope;
      // Clone read-only (proposal) / clone the work branch with a base fallback
      // (export).
      await updateRun({ status: 'cloning_repo', currentPhase: 'cloning_repo' });
      try {
        cloned = await cloneWith(credentialFrom(credentialResult));
      } catch (err) {
        const message = err instanceof RepoCloneError ? err.message : `Clone failed: ${String(err)}`;
        await fail('clone_failed', message);
        return;
      }
    }
    }
    cleanupRepo = cloned.cleanup;
    clonedRepoRoot = cloned.repoRoot;

    // Read the project out of its Y.Doc, then narrow to the export unit.
    await updateRun({ status: 'reading_project', currentPhase: 'reading_project' });
    let design = desc.readDesign
      ? await desc.readDesign(run)
      : await readProjectFromYjs(backend.hydration!);
    design = desc.applyDesignFilter(design, run);
    if (design.states.length === 0) {
      await fail('empty_design', desc.emptyDesignMessage);
      return;
    }

    // Load + parse the design system (may be null for plain-HTML projects).
    let parsedDs: ParsedDs | null = null;
    try {
      const ds = await backend.getDs();
      if (ds) parsedDs = parseDs(ds);
    } catch (err) {
      log.warn(`${prefix} getDsForRun failed (continuing without DS scope)`, { runId, error: String(err) });
    }

    // Refinement text: the latest user/message turn.
    const refinementText = isRefinement
      ? [...existingTurns].reverse().find((t) => t.role === 'user' && t.kind === 'message')?.content
      : undefined;

    // Resolve any extra credentials/config the tools need (e.g. a native
    // destination's integration token), failing cleanly before running the agent.
    let extras: unknown = undefined;
    if (desc.resolveExtraContext) {
      const resolved = await desc.resolveExtraContext(run);
      if (!resolved.ok) {
        await fail(resolved.phase, resolved.message);
        return;
      }
      extras = resolved.extras;
    }

    if (desc.prepareDesign) {
      design = await desc.prepareDesign({ run, repoRoot: cloned.repoRoot, design, parsedDs });
    }

    // Run the agent.
    await updateRun({ status: 'generating', currentPhase: 'generating' });
    const { tools, outcome } = desc.buildTools({
      runId,
      repoRoot: cloned.repoRoot,
      writeApi: makeGitWriteApi(repoRefForTools, accessToken, credentialScope),
      design,
      parsedDs,
      run,
      updateRun,
      getStatus: backend.getStatus,
      extras,
    });

    let result: AgentRunResult;
    try {
      const localAgent = (await backend.localAgent?.()) ?? null;
      const model = localAgent
        ? ANTHROPIC_MODEL
        : await resolveWorkerAnthropicModel(apiKey);
      result = await runOutboundAgent({
        anthropicApiKey: apiKey,
        model,
        localAgent,
        taskTitle: prefix === 'export' ? 'Write the code' : 'Write the plan',
        systemPrompt: desc.buildSystemPrompt(run),
        userMessage: desc.buildUserMessage({ isRefinement, refinementText, run }),
        tools,
        logLabel: `${prefix}:${runId}`,
        callbacks: {
          getStatus: backend.getStatus,
          appendTurn,
          drainQueued: backend.drainQueued,
        },
      });
    } catch (err) {
      if (isStaleAttemptError(err)) {
        log.info(`${prefix} run superseded — bowing out`, { runId });
        return;
      }
      throw err;
    }

    // Terminal disposition (family-specific).
    await desc.finalize({
      run,
      result,
      outcome,
      updateRun,
      fail,
      repoRoot: clonedRepoRoot,
      folderHashes: materializedHashes,
    });
  } catch (err) {
    if (isStaleAttemptError(err)) {
      log.info(`${prefix} run superseded — bowing out`, { runId });
      return;
    }
    // Cancel that landed during a bare phase transition (clone/read/generate,
    // outside the agent loop): the terminal-state guard raised a
    // `cancel-state-transition` CONFLICT. Finalize the clean cancelled state
    // (idle is permitted from cancel_requested) instead of a raw worker error.
    if (isCancelStateError(err)) {
      log.info(`${prefix} run cancelled during phase transition`, { runId });
      try {
        await updateRun({ status: 'idle', currentPhase: 'cancelled' });
      } catch (e) {
        if (!isStaleAttemptError(e)) log.warn(`${prefix} cancel-finalize write failed`, { runId, error: String(e) });
      }
      return;
    }
    if (err instanceof ProjectTooLargeError) {
      await fail('project_too_large', err.message);
      return;
    }
    log.errorWithCause(`${prefix} run crashed`, err, { runId });
    const ended = unexpectedRunErrorMessage(desc.kind, err);
    await fail(ended.phase, ended.message);
  } finally {
    if (cleanupRepo) {
      try {
        await cleanupRepo();
      } catch (err) {
        log.error(`${prefix} repo cleanup failed`, { runId, error: String(err) });
      }
    }
    // Belt-and-braces temp wipe.
    try {
      await fs.rm(path.join(os.tmpdir(), 'journey-cache', `${prefix}-${runId}`), { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
