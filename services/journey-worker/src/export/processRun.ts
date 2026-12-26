// Export run processor: a thin descriptor over `runOutboundProcessor`.
// Reads the project from Y.Doc, clones the work branch (with base fallback),
// runs the code-export agent, and lands idle.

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
 * True when this run finishes by applying locally instead of opening a PR
 * (folder-served design systems have no repo). Shared by the tool list
 * (which withholds `open_pr`) and the system prompt so they never disagree.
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
  // Hoisted so `finalize` can check whether the agent reached a passing verify
  // before applying changes locally on folder-served runs (no `outcome.pr`).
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
    // Folder-served design systems materialize over the relay (or copy locally)
    // and apply changes back to the working tree instead of opening a PR.
    resolveFolderSource: (r) =>
      r.repoSource?.kind === 'folder'
        ? { attemptId: r.attemptId, relayUrl: folderRelayUrl, serviceToken, localPath: localFolderPathFor(r) }
        : null,
    // On refinement, clone the accumulated work branch so the agent edits real
    // prior-turn state and `verify` runs against the PR tree; falls back to
    // base if the work branch was deleted upstream.
    resolveCloneRefs: (r) => ({
      primary: r.prNumber !== undefined && r.workBranch ? r.workBranch : r.baseBranch,
      fallback: r.baseBranch,
    }),
    // Collective component handoffs merge N component projects into one design
    // using the same helper as preview builds.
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
        // Must agree with the `hasNoPr` tool filter below so the agent is never
        // told to open a PR when `open_pr` is withheld.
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
      buildExportUserMessage({
        isRefinement,
        refinementText,
        brief: r.brief,
        ending: hasNoPr(r) ? 'local-apply' : 'pull-request',
      }),
    buildTools: ({ runId: rid, repoRoot, writeApi, design, parsedDs, run: r, updateRun, getStatus }) => {
      const staged = new Map<string, StagedEntry>();
      const outcome: ExportToolContext['outcome'] = {};
      const meta = design.meta as { name?: unknown; slug?: unknown; goal?: unknown };
      const nameStr = typeof meta.name === 'string' ? meta.name.trim() : '';
      const slugStr = typeof meta.slug === 'string' ? meta.slug.trim() : '';
      const goalStr = typeof meta.goal === 'string' ? meta.goal.trim() : '';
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
        // (derived from the manifest's `entry` before the first turn; explicit
        // scope on the run row wins; unresolvable leaves the run unscoped).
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
      const allTools = makeExportTools(toolCtx);
      // Withhold `open_pr` when there is no PR target (folder-served DS or
      // unsupported host). Also ensures `writeApi` is non-null inside `open_pr`.
      const tools =
        hasNoPr(r) || !writeApi ? allTools.filter((t) => t.name !== 'open_pr') : allTools;
      return { tools, outcome };
    },
    finalize: async ({ run: r, result, outcome, updateRun, fail, repoRoot, folderHashes }) => {
      if (result.cancelled) {
        await updateRun({ status: 'idle', currentPhase: 'cancelled' });
        return;
      }

      // Local apply for folder-served design systems: runs mechanically in
      // `finalize` (rather than as an agent tool) so the agent has no direct
      // write capability to the user's machine; enforces `verifyState` here.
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
