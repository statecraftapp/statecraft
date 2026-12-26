// Preview-build run processor: builds one bundle per design system across all
// components with pending edits so the combination is verified together.
// Uses the shared outbound envelope, but reads N component projects explicitly
// (`readDesign`), withholds `open_pr` completely (never pushes), and supports
// folder-served sources via `resolveFolderSource`. Keeps a full `runTurns`
// transcript for debugging failed builds, with no refinement prompt queue.

import { githubAppConfigured } from '../githubRemedy.js';
import { log } from '../log.js';
import type { BackendClientWrapper, ClaimedPreviewRun } from '../backendClient.js';
import { makeExportTools, type ExportToolContext, type StagedEntry } from '../export/tools.js';
import { runOutboundProcessor, type OutboundRunBackend } from '../outbound/runOutboundProcessor.js';
import { buildPreviewFromVerifiedTree } from '../export/previewBuild.js';
import { dsSourceTreeFromEntry } from '../export/writeGuard.js';
import { readComponentSet } from '../outbound/readComponentSet.js';
import { localFolderPathFor } from '../localFolder.js';
import {
  buildPreviewSystemPrompt,
  buildPreviewUserMessage,
  type PreviewComponentBrief,
} from './prompts.js';
import { toRepoRef } from '../../../../backend/lib/repoCredential.js';
import { fetchRunKey } from '../runKey.js';

export async function processPreviewRun(
  client: BackendClientWrapper,
  serviceToken: string,
  workerName: string,
  run: ClaimedPreviewRun,
  folderRelayUrl: string | null,
): Promise<void> {
  const runId = run._id;
  const api = client.api;

  // Hoisted so `finalize` can read what the agent's last `verify` concluded.
  // There is no `outcome.pr` to key success on here: a passing verify plus a
  // successful build is the success condition.
  let verifyState: { value: boolean } | undefined;
  // Hoisted for the same reason: an agent that concludes the frames hold no
  // genuine delta writes nothing and never calls `verify`, so `verifyState`
  // alone can't tell "declined to change anything" from "the repo rejected the
  // change". `staged` is the signal `open_pr` already uses for the former.
  let stagedState: Map<string, StagedEntry> | undefined;
  // Per-component briefs, resolved once in `readDesign` and reused to build the
  // user message. Reading each project twice would double the yjs traffic for
  // no gain.
  let briefs: PreviewComponentBrief[] = [];
  let buildContext: Awaited<ReturnType<typeof loadBuildContext>> | null = null;

  const loadBuildContext = () =>
    client.raw.query(api.designSystemPreviewRuns.getBuildContextForRun, {
      serviceToken,
      runId,
    });

  const backend: OutboundRunBackend = {
    getExistingTurns: () =>
      client.raw.query(api.designSystemPreviewRuns.getTurnsForRun, { serviceToken, runId }),
    appendTurn: async (turn) => {
      await client.raw.mutation(api.designSystemPreviewRuns.appendTurn, {
        serviceToken,
        runId,
        turnIndex: turn.turnIndex,
        role: turn.role,
        content: turn.content,
        kind: turn.kind,
      });
    },
    // Nor queued prompts: a preview cannot be refined, it is rebuilt.
    drainQueued: async () => [],
    updateRun: async (patch) => {
      await client.raw.mutation(api.designSystemPreviewRuns.update, {
        serviceToken,
        runId,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        patch: coarsenStatus(patch) as any,
      });
    },
    getRepoCredential: () =>
      client.raw.action(api.designSystemPreviewRuns.getRepoCredentialForRun, {
        serviceToken,
        runId,
      }),
    githubAppConfigured: () => githubAppConfigured(client),
    // No DS projection. `parsedDs` exists so a family can validate frames it
    // commits against the design system's scope; this run commits no frames.
    // It writes repo source files, which the write guard governs instead.
    getDs: async () => null,
    getStatus: () =>
      client.raw.query(api.designSystemPreviewRuns.getRunStatus, { serviceToken, runId }),
    getKey: () => fetchRunKey(client, serviceToken, runId),
  };

  await runOutboundProcessor(workerName, run, {
    backend,
    kind: 'preview',
    needsWriteMessage:
      'The Statecraft GitHub App cannot read this repository. Open Account → Integrations → GitHub access and select Manage on GitHub to give it access, or add a personal access token there. Then rebuild the preview.',
    emptyDesignMessage:
      'None of the edited components have any frames to apply. Edit a component, then rebuild.',
    isRefinement: () => false,
    precheck: () => null,
    getRepoRef: (r) => toRepoRef(r.repoSource),
    resolveFolderSource: (r) =>
      r.repoSource.kind === 'folder'
        ? { attemptId: r.attemptId, relayUrl: folderRelayUrl, serviceToken, localPath: localFolderPathFor(r) }
        : null,
    resolveCloneRefs: (r) => ({ primary: r.repoSource.ref }),

    // One run, N projects: the reason this family exists.
    readDesign: async (r) => {
      buildContext = await loadBuildContext();
      const { design, briefs: read } = await readComponentSet({
        covered: r.coveredComponents,
        meta: buildContext.components,
        hydrate: (projectId) => ({
          listIds: () =>
            client.raw.query(api.designSystemPreviewRuns.listYjsIdsForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
            }),
          getBytes: (ids) =>
            client.raw.query(api.designSystemPreviewRuns.getYjsBytesForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ids: ids as any,
            }),
        }),
        onEmpty: (component) =>
          log.warn('preview: covered component has no frames — skipping', { runId, component }),
      });
      briefs = read;
      return design;
    },

    applyDesignFilter: (design) => design,

    buildSystemPrompt: () =>
      buildPreviewSystemPrompt({
        dsName: buildContext?.dsName ?? 'the design system',
        framework: buildContext?.framework ?? 'react',
        componentCount: briefs.length,
        allowedPathPrefixes: previewScope(buildContext),
      }),
    buildUserMessage: () => buildPreviewUserMessage(briefs),

    buildTools: ({ runId: rid, repoRoot, design, parsedDs, updateRun, getStatus }) => {
      const staged = (stagedState = new Map<string, StagedEntry>());
      const outcome: ExportToolContext['outcome'] = {};
      const toolCtx: ExportToolContext = {
        repoRoot,
        // Previews never push: withhold both `writeApi` and the `open_pr` tool.
        writeApi: null,
        baseBranch: '',
        workBranch: '',
        exportUnit: 'component',
        design,
        parsedDs,
        projectUrl: '',
        allowDependencyChanges: false,
        // Confine writes to the design system's source tree derived from the manifest.
        allowedPathPrefixes: previewScope(buildContext) ?? undefined,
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
            log.warn('preview setStatus failed', { runId: rid, error: String(err) });
          }
        },
        recordPr: async () => {
          // Unreachable: `open_pr` is not in this run's tool list.
        },
      };
      return {
        tools: makeExportTools(toolCtx).filter((t) => t.name !== 'open_pr'),
        outcome,
      };
    },

    finalize: async ({ updateRun, fail, repoRoot }) => {
      // Nothing staged is a legitimate outcome, not a failure: the agent read
      // the frames, found no genuine delta to express, and correctly declined
      // to invent one. Reporting that as `verify_failed` blamed the repo's
      // typecheck for a check that never ran. It terminates non-failed, but
      // without a `previewDesignSystemId`, so no reader mistakes it for a
      // built preview.
      if ((stagedState?.size ?? 0) === 0) {
        await updateRun({ status: 'idle', currentPhase: 'no_changes' });
        return;
      }
      if (!verifyState?.value) {
        await fail(
          'verify_failed',
          "The change didn't pass the repo's own typecheck and lint, so no preview was built. Nothing was published.",
        );
        return;
      }
      if (!repoRoot) {
        await fail('no_tree', 'Internal error: the verified tree was gone before the build.');
        return;
      }
      await updateRun({ status: 'building', currentPhase: 'building_preview' });
      const token = await client.raw.mutation(
        api.designSystemPreviewRuns.mintPreviewPublishTokenForRun,
        { serviceToken, runId },
      );
      const built = await buildPreviewFromVerifiedTree({
        runId,
        repoRoot,
        manifestRelPath: buildContext?.manifestPath ?? 'statecraft.yaml',
        slug: token.slug,
        token: token.token,
      });
      if (!built.ok) {
        await fail(built.phase ?? 'preview_build_failed', built.message ?? 'Preview build failed.');
        return;
      }
      await updateRun({
        status: 'idle',
        currentPhase: 'preview_built',
        previewBundleHash: built.jsHash,
      });
    },
  });
}

/**
 * The repo-relative prefixes this run may write to, or null when unresolvable.
 * Shared by the prompt (so the agent is told) and the write guard (so it is
 * enforced): one derivation, not two that can drift.
 */
function previewScope(
  ctx: { dsYaml: string } | null,
): string[] | null {
  if (!ctx) return null;
  const entry = entryFromYaml(ctx.dsYaml);
  return entry ? (dsSourceTreeFromEntry(entry) ?? null) : null;
}

/**
 * Extract `entry:` from the design system YAML via regex (avoiding a YAML
 * parser dependency). An unresolved scope leaves the write guard unscoped
 * with a warning rather than denying all writes.
 */
function entryFromYaml(yaml: string): string | null {
  const m = /^\s{2,}entry:\s*['"]?([^'"\n#]+)/m.exec(yaml);
  return m ? m[1].trim() : null;
}

/**
 * Map fine-grained `runOutboundProcessor` statuses onto previewRuns' narrower
 * `queued → building → idle` union while passing `currentPhase` through intact.
 */
function coarsenStatus(patch: Record<string, unknown>): Record<string, unknown> {
  const status = patch.status;
  if (typeof status !== 'string') return patch;
  if (status === 'idle' || status === 'done' || status === 'failed') return patch;
  // Everything else the envelope emits is a stage of one build.
  return { ...patch, status: 'building' };
}
