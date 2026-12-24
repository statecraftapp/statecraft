// Export run processor (issue #186). A thin descriptor over the shared outbound
// envelope (`../outbound/runOutboundProcessor`): read the project out of its
// Y.Doc, clone the work branch (with base-branch fallback), run the agent
// (which writes code, verifies it against the repo's own toolchain, and opens a
// PR), and land idle. The envelope owns attempt fencing, GitHub-token
// branching, clone-with-fallback, DS load, terminal cancel/stale
// classification, and cleanup. This file supplies only the export-specific
// Backend adapter and config.

import { githubAppConfigured } from '../githubRemedy.js';
import { readFileSync } from 'node:fs';
import { existingFileInside } from '../pathInside.js';
import { log } from '../log.js';
import { readProjectFromYjs } from '../outbound/readProject.js';
import { readComponentSet, type ComponentBrief } from '../outbound/readComponentSet.js';
import { filterToState } from '../outbound/readProject.js';
import { isStaleAttemptError, type BackendClientWrapper, type ClaimedExportRun } from '../backendClient.js';
import { makeExportTools, type ExportToolContext, type StagedEntry } from './tools.js';
import { buildExportSystemPrompt, buildExportUserMessage } from './prompts.js';
import { runOutboundProcessor, type OutboundRunBackend } from '../outbound/runOutboundProcessor.js';
import {
  applyToLocalFolder,
  applyViaMailbox,
  collectChangedFiles,
  collectNewImages,
  type LocalApplyResult,
} from './applyLocal.js';
import { localFolderPathFor } from '../localFolder.js';
import { dsSourceTreeFromEntry } from './writeGuard.js';
import { buildProjectUrl, buildDesignSystemUrl } from '../outbound/appUrl.js';
import { toRepoRef } from '../../../../backend/lib/repoCredential.js';
import { backendBridgeChannel, findLocalAgentHandoff } from '../localAgentBridge.js';
import { DEFAULT_ASSETS_FOLDER } from '../../../../backend/lib/handoffImages.js';
import { copyHandoffImages, type CopiedImage } from './handoffImages.js';
import { fetchRunKey } from '../runKey.js';

/**
 * Does this run end without opening a pull request?
 *
 * There is one such case today: a folder-served design system has no repo to
 * open one against (#244), so it ends by applying the verified change to the
 * user's own tree. (Preview builds also end at a passing verify, but they are
 * their own run family, `preview/processRun.ts`, and no longer ride this one.)
 *
 * A named predicate rather than an inline test, because two consumers have to
 * agree: the tool list (which withholds `open_pr`) and the system prompt (which
 * tells the agent how to finish). When they disagreed, a folder run was told to
 * open a PR with no tool to do it.
 */
function hasNoPr(r: ClaimedExportRun): boolean {
  return r.repoSource?.kind === 'folder';
}

export async function processExportRun(
  client: BackendClientWrapper,
  serviceToken: string,
  workerName: string,
  run: ClaimedExportRun,
  folderRelayUrl: string | null,
): Promise<void> {
  const runId = run._id;
  const attemptId = run.attemptId ?? '';
  const api = client.api;
  // Hoisted so `finalize` can read the agent's final verify state. A
  // folder-served run (#244) has no `outcome.pr` to key the terminal
  // disposition on. A passing verify is the precondition for writing anything
  // to the user's machine, and `finalize` is where that check lives.
  let verifyState: { value: boolean } | undefined;
  // Set only on a collective component handoff, by `readDesign` below, because
  // the prompt needs to name each component and where it lives.
  let briefs: ComponentBrief[] = [];
  let dsName: string | undefined;
  // Set by `prepareDesign` when the design has images to commit.
  let images: { folder: string; files: CopiedImage[] } | undefined;

  const backend: OutboundRunBackend = {
    getExistingTurns: () => client.raw.query(api.exportRuns.getTurnsForRun, { serviceToken, runId }),
    updateRun: async (patch) => {
      await client.raw.mutation(api.exportRuns.update, { serviceToken, runId, expectedAttemptId: attemptId, patch });
    },
    appendTurn: async (turn) => {
      await client.raw.mutation(api.exportRuns.appendTurn, {
        serviceToken,
        runId,
        expectedAttemptId: attemptId,
        turnIndex: turn.turnIndex,
        role: turn.role,
        content: turn.content,
        kind: turn.kind,
      });
    },
    getRepoCredential: () => client.raw.action(api.exportRuns.getRepoCredentialForRun, { serviceToken, runId }),
    githubAppConfigured: () => githubAppConfigured(client),
    getDs: () => client.raw.query(api.exportRuns.getDsForRun, { serviceToken, runId }),
    hydration: {
      listIds: () => client.raw.query(api.exportRuns.listYjsIdsForRun, { serviceToken, runId }),
      getBytes: (ids) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        client.raw.query(api.exportRuns.getYjsBytesForRun, { serviceToken, runId, ids: ids as any }),
    },
    getStatus: () => client.raw.query(api.exportRuns.getRunStatus, { serviceToken, runId }),
    drainQueued: async () => {
      const { drained } = await client.raw.mutation(api.exportRuns.drainQueuedPrompts, {
        serviceToken,
        runId,
        expectedAttemptId: attemptId,
      });
      return drained.map((p) => p.text);
    },
    getKey: () => fetchRunKey(client, serviceToken, runId),
    localAgent: async () =>
      (await findLocalAgentHandoff(client, serviceToken, runId)) ? backendBridgeChannel(client, serviceToken, runId) : null,
  };

  await runOutboundProcessor(workerName, run, {
    kind: 'export',
    needsWriteMessage:
      'The Statecraft GitHub App cannot write to this repository yet. Open Account → Integrations → GitHub access, select Manage on GitHub and approve the updated permissions. Then retry.',
    emptyDesignMessage: 'The selected design has no states to export.',
    isRefinement: (r) => r.prNumber !== undefined,
    precheck: (r) =>
      r.workBranch
        ? null
        : { phase: 'no_work_branch', message: 'Internal error: the run has no work branch. Re-create the export.' },
    // `repoSource` is authoritative. `targetRepo` is a display string that,
    // for a folder handoff, is not a repo at all.
    getRepoRef: (r) => toRepoRef(r.repoSource) ?? { kind: 'github', repo: r.targetRepo },
    // Issue #244. A folder-served design system has no repo to clone. The tree
    // is materialized over the #223 relay, and the handoff ends by writing the
    // change into the user's own working tree instead of opening a PR.
    resolveFolderSource: (r) =>
      r.repoSource?.kind === 'folder'
        ? { attemptId: r.attemptId, relayUrl: folderRelayUrl, serviceToken, localPath: localFolderPathFor(r) }
        : null,
    // On a refinement, clone the accumulated work branch (issue #211) so the
    // agent edits real prior-turn state and `verify` runs against the same tree
    // the PR carries. The envelope degrades to the base branch if the work
    // branch was deleted upstream. The first run clones base directly
    // (primary === fallback, so no retry).
    resolveCloneRefs: (r) => ({
      primary: r.prNumber !== undefined && r.workBranch ? r.workBranch : r.baseBranch,
      fallback: r.baseBranch,
    }),
    // A collective component handoff (issue #164) reads N component projects
    // into one design, and anything else keeps the envelope's single-project
    // default. The preview build uses the same helper, so the two cannot
    // drift.
    readDesign: async (r) => {
      if (!r.coveredComponents?.length) return readProjectFromYjs(backend.hydration!);
      const ctxRow = await client.raw.query(api.exportRuns.getComponentSetForRun, {
        serviceToken,
        runId,
      });
      const { design, briefs: read } = await readComponentSet({
        covered: r.coveredComponents,
        meta: ctxRow?.components ?? [],
        hydrate: (projectId) => ({
          listIds: () =>
            client.raw.query(api.exportRuns.listYjsIdsForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
            }),
          getBytes: (ids) =>
            client.raw.query(api.exportRuns.getYjsBytesForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ids: ids as any,
            }),
        }),
        onEmpty: (component) =>
          log.warn('export: covered component has no frames — skipping', { runId, component }),
      });
      briefs = read;
      dsName = ctxRow?.dsName;
      return design;
    },
    applyDesignFilter: (design, r) => {
      // A collective handoff's scope is its covered set. There is no frame
      // selection to filter by, and `selectedStateIds` is never set on one.
      if (r.coveredComponents?.length) return design;
      if (r.exportUnit === 'single' && r.selectedStateIds && r.selectedStateIds.length > 0) {
        return filterToState(design, r.selectedStateIds[0]);
      }
      if (r.selectedStateIds && r.selectedStateIds.length > 0) {
        const set = new Set(r.selectedStateIds);
        return {
          states: design.states.filter((s) => set.has(s.id)),
          transitions: design.transitions.filter((t) => set.has(t.fromStateId) || set.has(t.toStateId)),
          meta: design.meta,
        };
      }
      return design;
    },
    // Copy the design's images into the clone and point the design at the
    // copies. On a folder run the apply step adds them as new files.
    prepareDesign: async ({ run: r, repoRoot, design, parsedDs }) => {
      const folder = r.assetsFolder ?? parsedDs?.handoffAssetsFolder ?? DEFAULT_ASSETS_FOLDER;
      const result = await copyHandoffImages({
        design,
        repoRoot,
        folder,
        getStoredImages: (storageIds) =>
          client.raw.query(api.exportRuns.getImagesForRun, { serviceToken, runId, storageIds }),
      });
      if (result.missing.length > 0 || result.failed.length > 0) {
        log.warn('export: some images were not copied', { runId, missing: result.missing, failed: result.failed });
      }
      if (result.copied.length > 0) images = { folder, files: result.copied };
      return result.design;
    },
    buildSystemPrompt: (r) =>
      buildExportSystemPrompt({
        framework: r.framework,
        exportUnit: r.exportUnit,
        repo: r.targetRepo,
        baseBranch: r.baseBranch,
        allowDependencyChanges: r.allowDependencyChanges ?? false,
        // Has to come from the same `hasNoPr` test that filters the tool list
        // below, or the agent is told to end by opening a pull request while
        // `open_pr` is withheld, then calls a tool that is not there and
        // improvises. A folder run publishes nothing (#244): its ending is a
        // passing verify, followed by a mechanical apply in `finalize`.
        ending: hasNoPr(r) ? 'local-apply' : 'pull-request',
        componentSet: briefs.length
          ? {
              dsName: dsName ?? 'the design system',
              components: briefs.map((b) => ({
                name: b.componentName,
                sourcePath: b.componentSourcePath,
              })),
            }
          : undefined,
      }),
    buildUserMessage: ({ isRefinement, refinementText, run: r }) =>
      buildExportUserMessage({ isRefinement, refinementText, brief: r.brief }),
    buildTools: ({ runId: rid, repoRoot, writeApi, design, parsedDs, run: r, updateRun, getStatus }) => {
      const staged = new Map<string, StagedEntry>();
      const outcome: ExportToolContext['outcome'] = {};
      const meta = design.meta as { name?: unknown; slug?: unknown; goal?: unknown };
      const nameStr = typeof meta.name === 'string' ? meta.name.trim() : '';
      const slugStr = typeof meta.slug === 'string' ? meta.slug.trim() : '';
      const goalStr = typeof meta.goal === 'string' ? meta.goal.trim() : '';
      // Null on a folder-served run (issue #244), which has no repo identity
      // and no credential. `open_pr` is withheld from the tool list below in
      // that case, so nothing needing it is reachable.
      const toolCtx: ExportToolContext = {
        repoRoot,
        writeApi,
        baseBranch: r.baseBranch,
        workBranch: r.workBranch!,
        exportUnit: r.exportUnit,
        design,
        parsedDs,
        projectUrl:
          r.projectId !== undefined
            ? buildProjectUrl(r.workspaceId, r.projectId)
            : buildDesignSystemUrl(r.workspaceId, r.designSystemId ?? ''),
        projectName: nameStr || slugStr || undefined,
        projectGoal: goalStr || undefined,
        allowDependencyChanges: r.allowDependencyChanges ?? false,
        // Component runs are confined to the design system's own source tree
        // (issue #164, risk 7). Derived from the manifest's `entry` in the
        // freshly-cloned repo, so it is repo content rather than agent output,
        // and it is resolved before the agent's first turn. An explicit scope on
        // the run row wins. An unresolvable one leaves the run unscoped (and
        // logged) rather than silently denying every write.
        allowedPathPrefixes:
          r.allowedPathPrefixes ??
          (r.exportUnit === 'component' ? resolveDsSourceTree(repoRoot, rid) : undefined),
        verifyCommands: r.verifyCommands,
        staged,
        lastVerifyOk: (verifyState = { value: false }),
        verifyAttempts: { count: 0 },
        recentCauses: { values: [] },
        outcome,
        getStatus,
        setStatus: async (status, phase) => {
          try {
            await updateRun({ status, currentPhase: phase });
          } catch (err) {
            if (!isStaleAttemptError(err)) log.warn('export setStatus failed', { runId: rid, error: String(err) });
          }
        },
        recordPr: async (pr, files) => {
          await updateRun({ prNumber: pr.number, prUrl: pr.url, writtenFiles: files });
        },
        recordVerifySetupCommand: async (command) => {
          try {
            await updateRun({ verifySetupCommand: command });
          } catch (err) {
            if (!isStaleAttemptError(err)) log.warn('export verify setup command not recorded', { runId: rid, error: String(err) });
          }
        },
        images,
      };
      // Stop-after-verify (issue #164): withhold `open_pr` entirely rather than
      // letting the agent call it and ignoring the result. The verify-before-PR
      // invariant lives inside `open_pr`, so removing the tool is the only
      // change that cannot weaken it, and the agent has no way to publish a PR
      // from a preview run.
      const allTools = makeExportTools(toolCtx);
      // Withhold `open_pr` when there is nothing to open: a preview stops one
      // step early (#164), a folder-served design system has no repo at all
      // (#244), and since issue #207 a host may have no change-request API we
      // implement. Removing the tool cannot be weakened, because the
      // verify-before-publish invariant lives inside `open_pr`, so leaving it
      // callable and ignoring the result would be weaker.
      //
      // Keying on `writeApi` as well as `hasNoPr` also makes the non-null
      // assertion inside `open_pr` true by construction rather than by
      // assumption.
      const tools =
        hasNoPr(r) || !writeApi ? allTools.filter((t) => t.name !== 'open_pr') : allTools;
      return { tools, outcome };
    },
    finalize: async ({ run: r, result, outcome, updateRun, fail, repoRoot, folderHashes }) => {
      if (result.cancelled) {
        await updateRun({ status: 'idle', currentPhase: 'cancelled' });
        return;
      }

      // --- Local apply (issue #244) -----------------------------------------
      // A folder-served design system has nowhere to open a pull request, so
      // the verified change goes where the code lives and the engineer reviews
      // it with `git diff`.
      //
      // This runs in `finalize` rather than as an agent tool. An apply is
      // mechanical, with no title or body to compose, so the agent needs no
      // capability to write to the user's machine. The verify-before-publish
      // invariant that `open_pr` enforces internally is enforced here instead,
      // by the same `verifyState` the preview branch below reads.
      if (hasNoPr(r)) {
        if (!verifyState?.value) {
          await fail(
            'verify_failed',
            "The change never reached a passing verify, so nothing was written to your repository. " +
              'Check the transcript for what the agent could not resolve.',
          );
          return;
        }
        if (!repoRoot || !folderHashes) {
          await fail('apply_not_configured', 'Internal error: the materialized tree is gone before the apply.');
          return;
        }
        // Local mode: the daemon left a directory on this machine for the
        // proposed change, so no relay and no size caps. It still checks the
        // change and asks the user before writing.
        const applyDir = localFolderPathFor(r) ? r.folderApplyDir : undefined;
        if (!applyDir && (!folderRelayUrl || !r.attemptId)) {
          await fail('folder_relay_unconfigured', 'This worker is not configured for folder handoff.');
          return;
        }
        await updateRun({ status: 'generating', currentPhase: 'applying_locally' });
        const maxFileBytes = applyDir ? null : undefined;
        const changed = await collectChangedFiles(repoRoot, folderHashes, { maxFileBytes });
        const newImages = await collectNewImages(
          repoRoot,
          (images?.files ?? []).map((f) => f.path),
          folderHashes,
          { maxFileBytes },
        );
        const files = [...changed.files, ...newImages.files];
        const skippedNew = [...changed.skippedNew, ...newImages.skipped];
        if (skippedNew.length > 0) {
          log.warn('export: skipped oversized files in local apply', { runId, skippedNew });
        }
        const summary = `Statecraft component changes (${files.length} file${files.length === 1 ? '' : 's'})`;
        const applied: LocalApplyResult = applyDir
          ? await applyViaMailbox({ applyDir, runId, files, summary })
          : await applyToLocalFolder({
              relayUrl: folderRelayUrl!,
              runId,
              serviceToken,
              attemptId: r.attemptId!,
              files,
              summary,
            });
        if (!applied.ok) {
          // The daemon's summary reason ("some paths are not writable") names
          // neither the path nor the rule it broke, and it has six candidate
          // rules. The per-path detail comes back in `rejected`, and dropping
          // it here made an apply refusal undiagnosable from either side. The
          // same applies to `conflicts` (the staleness interlock), where the
          // file that drifted is the thing to report.
          const detail = [
            ...(applied.rejected ?? []).map((r2) => `${r2.rel} — ${r2.reason}`),
            ...(applied.conflicts ?? []).map((c) => `${c} — changed on disk since the run started`),
          ];
          if (detail.length > 0) {
            log.warn('export: local apply refused', { runId, detail });
          }
          await fail(
            'apply_failed',
            [applied.message ?? 'The change was not applied.', ...detail].join('\n'),
          );
          return;
        }
        await updateRun({
          status: 'idle',
          currentPhase: 'applied_locally',
          writtenFiles: applied.written,
        });
        return;
      }
      if (outcome.pr) {
        await updateRun({ status: 'idle', currentPhase: 'pr_opened' });
        return;
      }
      if (outcome.fatalError) {
        await fail('open_pr_forbidden', outcome.fatalError);
        return;
      }
      await fail(
        'no_pr',
        'The agent finished without opening a PR. It may not have reached a passing verify — check the transcript.',
      );
    },
    backend,
  });
}

/**
 * Read the DS manifest out of the clone and derive the source tree the run may
 * write to. Best-effort by design: a missing or unparseable manifest returns
 * `undefined` (unscoped) rather than an empty scope, because denying every
 * write would fail the run in a way nobody could diagnose from the transcript.
 *
 * Parsed with a narrow regex rather than a YAML dependency. We need exactly one
 * scalar (`build.entry`), and the manifest is untrusted repo content, so the
 * less of it we interpret the better. `dsSourceTreeFromEntry` re-validates the
 * result (no absolute paths, no traversal) before it becomes a scope.
 */
function resolveDsSourceTree(repoRoot: string, runId: string): string[] | undefined {
  for (const candidate of ['statecraft.yaml', 'statecraft.yml']) {
    try {
      const text = readFileSync(existingFileInside(repoRoot, candidate), 'utf8');
      const match = /^\s{2,}entry:\s*['"]?([^'"\n#]+)/m.exec(text);
      const tree = dsSourceTreeFromEntry(match?.[1]?.trim());
      if (tree) {
        log.info('export: component run scoped to the design system source tree', { runId, tree });
        return tree;
      }
    } catch {
      /* try the next candidate */
    }
  }
  log.warn('export: could not resolve the design system source tree — run is UNSCOPED', { runId });
  return undefined;
}
