// Proposal run processor (issue #208). A thin descriptor over the shared
// outbound envelope (`../outbound/runOutboundProcessor`): read the project OUT
// of its Y.Doc, clone the repo read-only, run the agent (which publishes a
// GitHub issue via `publish_proposal`), and land idle. All the envelope
// machinery — attempt fencing, GitHub-token branching, clone, DS load, terminal
// cancel/stale classification, cleanup — lives in the shared processor; this
// file only supplies the proposal-specific Convex adapter + config.

import { githubAppConfigured } from '../githubRemedy.js';
import { filterToState } from '../outbound/readProject.js';
import type { ConvexClientWrapper, ClaimedProposalRun } from '../convexClient.js';
import { makeProposalTools, type ProposalToolContext } from './tools.js';
import { buildProposalSystemPrompt, buildProposalUserMessage } from './prompts.js';
import { runOutboundProcessor, type OutboundRunConvex } from '../outbound/runOutboundProcessor.js';
import {
  makeIssueTarget,
  makeMarkdownTarget,
  makeLinearTarget,
  makeNotionTarget,
  type PublishTarget,
} from '../outbound/publishTargets.js';
import { buildProjectUrl, buildDesignSystemUrl } from '../outbound/appUrl.js';
import { log } from '../log.js';
import { readProjectFromYjs } from '../outbound/readProject.js';
import { readComponentSet, type ComponentBrief } from '../outbound/readComponentSet.js';
import { toRepoRef } from '../../../../convex/lib/repoCredential.js';
import { convexBridgeChannel, findLocalAgentHandoff } from '../localAgentBridge.js';

export async function processProposalRun(
  client: ConvexClientWrapper,
  serviceToken: string,
  anthropicApiKey: string,
  workerName: string,
  run: ClaimedProposalRun,
): Promise<void> {
  const runId = run._id;
  const attemptId = run.attemptId ?? '';
  const api = client.api;
  // Set only on a collective component handoff, by `readDesign` below — the
  // prompt needs to name each component and where it lives.
  let briefs: ComponentBrief[] = [];
  let dsName: string | undefined;

  const convex: OutboundRunConvex = {
    getExistingTurns: () => client.raw.query(api.proposalRuns.getTurnsForRun, { serviceToken, runId }),
    updateRun: async (patch) => {
      await client.raw.mutation(api.proposalRuns.update, { serviceToken, runId, expectedAttemptId: attemptId, patch });
    },
    appendTurn: async (turn) => {
      await client.raw.mutation(api.proposalRuns.appendTurn, {
        serviceToken,
        runId,
        expectedAttemptId: attemptId,
        turnIndex: turn.turnIndex,
        role: turn.role,
        content: turn.content,
        kind: turn.kind,
      });
    },
    getRepoCredential: () => client.raw.action(api.proposalRuns.getRepoCredentialForRun, { serviceToken, runId }),
    githubAppConfigured: () => githubAppConfigured(client),
    getDs: () => client.raw.query(api.proposalRuns.getDsForRun, { serviceToken, runId }),
    hydration: {
      listIds: () => client.raw.query(api.proposalRuns.listYjsIdsForRun, { serviceToken, runId }),
      getBytes: (ids) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        client.raw.query(api.proposalRuns.getYjsBytesForRun, { serviceToken, runId, ids: ids as any }),
    },
    getStatus: () => client.raw.query(api.proposalRuns.getRunStatus, { serviceToken, runId }),
    drainQueued: async () => {
      const { drained } = await client.raw.mutation(api.proposalRuns.drainQueuedPrompts, {
        serviceToken,
        runId,
        expectedAttemptId: attemptId,
      });
      return drained.map((p) => p.text);
    },
    getKeyOverride: () => client.getKeyOverrideForRun(serviceToken, runId),
    localAgent: async () =>
      (await findLocalAgentHandoff(client, serviceToken, runId)) ? convexBridgeChannel(client, serviceToken, runId) : null,
  };

  await runOutboundProcessor(anthropicApiKey, workerName, run, {
    kind: 'proposal',
    needsWriteMessage:
      'The Statecraft GitHub App cannot open issues on this repository yet. Open Account → Integrations → GitHub access, select Manage on GitHub and approve the updated permissions. Then retry.',
    emptyDesignMessage:
      'The selected design has no states to plan. Add at least one screen to the project first.',
    // A plan exists (and so the run is refinable) once EITHER an issue was
    // opened (github-issue) or the plan Markdown was stored (any destination).
    isRefinement: (r) => r.issueNumber !== undefined || r.planMarkdown !== undefined,
    precheck: () => null,
    getRepoRef: (r) => toRepoRef(r.repoSource),
    // Only a GitHub issue writes to the repository. Markdown, Linear and
    // Notion plans read it, so a public repository needs no token.
    readsOnly: (r) => (r.destination?.kind ?? 'github-issue') !== 'github-issue',
    resolveCloneRefs: (r) => ({ primary: r.repoSource.ref }),
    // A collective component handoff (issue #164) reads N component projects
    // into one design; anything else keeps the envelope's single-project
    // default. Same helper the preview build and the export twin use.
    readDesign: async (r) => {
      if (!r.coveredComponents?.length) return readProjectFromYjs(convex.hydration!);
      const ctxRow = await client.raw.query(api.proposalRuns.getComponentSetForRun, {
        serviceToken,
        runId,
      });
      const { design, briefs: read } = await readComponentSet({
        covered: r.coveredComponents,
        meta: ctxRow?.components ?? [],
        hydrate: (projectId) => ({
          listIds: () =>
            client.raw.query(api.proposalRuns.listYjsIdsForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
            }),
          getBytes: (ids) =>
            client.raw.query(api.proposalRuns.getYjsBytesForRun, {
              serviceToken,
              runId,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              projectId: projectId as any,
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              ids: ids as any,
            }),
        }),
        onEmpty: (component) =>
          log.warn('proposal: covered component has no frames — skipping', { runId, component }),
      });
      briefs = read;
      dsName = ctxRow?.dsName;
      return design;
    },
    applyDesignFilter: (design, r) =>
      r.exportUnit.kind === 'state' ? filterToState(design, r.exportUnit.stateId) : design,
    buildSystemPrompt: (r) =>
      buildProposalSystemPrompt({
        framework: r.framework,
        exportUnit: r.exportUnit,
        repo: r.repoSource.repo,
        destination: r.destination?.kind ?? 'github-issue',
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
      buildProposalUserMessage({ isRefinement, refinementText, brief: r.brief }),
    // Native destinations need the run-owner's third-party token; resolve it
    // (and fail cleanly if not connected) before the agent runs.
    resolveExtraContext: async (r) => {
      const kind = r.destination?.kind ?? 'github-issue';
      if (kind !== 'linear' && kind !== 'notion') return { ok: true, extras: {} };
      const { token } = await client.raw.action(api.integrations.getIntegrationTokenForRun, {
        serviceToken,
        runId,
        provider: kind,
      });
      if (!token) {
        return {
          ok: false,
          phase: 'integration_not_connected',
          message: `Connect your ${kind === 'linear' ? 'Linear' : 'Notion'} account on the Integrations page and retry.`,
        };
      }
      return { ok: true, extras: { integrationToken: token } };
    },
    buildTools: ({ repoRoot, writeApi, design, parsedDs, run: r, updateRun, extras }) => {
      const outcome: ProposalToolContext['outcome'] = {};
      const meta = design.meta as { name?: unknown; slug?: unknown; goal?: unknown };
      const nameStr = typeof meta.name === 'string' ? meta.name.trim() : '';
      const slugStr = typeof meta.slug === 'string' ? meta.slug.trim() : '';
      const goalStr = typeof meta.goal === 'string' ? meta.goal.trim() : '';

      // Select the publish target from the run's destination. The github-issue
      // target MUTATES `issueState` on publish, so we hold a reference to read
      // the resulting coords back when recording to the run row.
      const destinationKind = r.destination?.kind ?? 'github-issue';
      const issueState: { number?: number; url?: string } = { number: r.issueNumber, url: r.issueUrl };
      const integrationToken = (extras as { integrationToken?: string } | undefined)?.integrationToken;

      let target: PublishTarget;
      if (destinationKind === 'markdown') {
        target = makeMarkdownTarget();
      } else if (r.destination?.kind === 'linear') {
        // resolveExtraContext guarantees the token; teamId comes from the run.
        target = makeLinearTarget({
          token: integrationToken ?? '',
          teamId: r.destination.teamId,
          priorRef: r.publishResult?.externalId,
        });
      } else if (r.destination?.kind === 'notion') {
        // priorRef/priorUrl carry the existing page across refinements.
        target = makeNotionTarget({
          token: integrationToken ?? '',
          parentId: r.destination.parentId,
          priorRef: r.publishResult?.externalId,
          priorUrl: r.publishResult?.url,
        });
      } else {
        // Proposal runs are never folder-served: repo grounding and a credential
        // are mandatory at create time, so `resolveFolderSource` is absent on
        // this descriptor and `writeApi` is always populated here.
        //
        // One target now serves both GitHub issues and GitLab issues — the
        // destination kinds differ in the UI, but "post a titled Markdown body
        // to the repo's issue tracker" is one operation, and `GitWriteApi` is
        // where the two REST dialects part company.
        target = makeIssueTarget({ writeApi: writeApi!, issueState });
      }

      const toolCtx: ProposalToolContext = {
        repoRoot,
        exportUnit: r.exportUnit,
        design,
        parsedDs,
        projectUrl:
          r.sourceProjectId !== undefined
            ? buildProjectUrl(r.workspaceId, r.sourceProjectId)
            : buildDesignSystemUrl(r.workspaceId, r.designSystemId ?? ''),
        projectName: nameStr || slugStr || undefined,
        projectGoal: goalStr || undefined,
        target,
        outcome,
        attempts: { count: 0 },
        recordPublished: async ({ title, planMarkdown, url, ref }) => {
          await updateRun({
            status: 'publishing_issue',
            currentPhase: 'publishing_issue',
            planTitle: title,
            planMarkdown,
            // github-issue records issueNumber/issueUrl (the "#N" view); native
            // connectors record the generic publishResult (externalId re-used to
            // update the same record on refinement). markdown records neither.
            ...(destinationKind === 'github-issue'
              ? issueState.number !== undefined
                ? { issueNumber: issueState.number, issueUrl: issueState.url }
                : {}
              : url !== undefined || ref !== undefined
                ? { publishResult: { externalId: ref, url } }
                : {}),
          });
        },
      };
      return { tools: makeProposalTools(toolCtx), outcome };
    },
    finalize: async ({ result, outcome, updateRun, fail }) => {
      if (result.cancelled) {
        await updateRun({ status: 'idle', currentPhase: 'cancelled' });
        return;
      }
      if (outcome.published) {
        await updateRun({ status: 'idle', currentPhase: 'published' });
        return;
      }
      if (outcome.fatalError) {
        await fail('publish_forbidden', outcome.fatalError);
        return;
      }
      await fail(
        'no_proposal',
        'The agent finished without publishing a proposal. Try again or add more detail to the project.',
      );
    },
    convex,
  });
}
