// Component editing (issue #164), the inbound half.
//
// A component-import run (a `runs` row with `kind: 'componentImport'`) asks for one design-system component to be opened
// for editing: the worker clones the DS's repo, locates the component's real
// source, and re-expresses it as variant frames on a fresh canvas, one frame per
// meaningful variant. The project it mints is the component's pending edit
// (decision 2), which is what makes "preview it everywhere" and "revert to live"
// expressible; there is no detached copy to reconcile.
//
// The worker-facing surface (update / appendTurn / mint / seed / append / flush
// / listYjsIds / getYjsBytes / drainQueuedPrompts / getRunStatus / getTurns)
// deliberately mirrors `traceRuns` and `journeyImports` argument for argument,
// so the worker reuses ProjectMutator and the agent loop unchanged, pointed here
// via a run-surface adapter.
//
// Lifecycle:  queued → building → idle ⇄ (refinement) → done
//                          │
//                          ├─ failed
//                          └─ cancel_requested → idle | failed
//
// See .claude/docs/design-systems.md + agent-security.md; the outbound half
// (preview + PR) lives in `designSystemPreviewRuns.ts` and `exportRuns.ts`.

import { v } from '../server/runtime/values';
import { componentPackage } from './lib/packageExports';
import { openLocalAgentHandoff } from './localAgentTasks';
import { cancelRunRow } from './runFailure';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { requireServiceToken, normalizeBearer, peekServiceToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { readYjsIdsForProject, readYjsBytesForProject } from './lib/yjsRunReads';
import { drainPrompts } from './lib/outboundRun';
import { mintFolderGrant, recordLocalFolder } from './lib/folderRelay';
import { connectedFolderSource } from './lib/connectedFolder';
import { localSingleUserEnabled } from './localUser';
import { componentProjectMeta } from './lib/componentNaming';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  slugify,
  summarizeBody,
} from './projects';
import { appendYjsRow, hasYjsRows } from './lib/yjsLog';
import { queuedUserPromptValidator } from './runFields';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  isTerminal,
  listRunTurns,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import { bundleUrlsForWorker } from './lib/bundlePeers';

// This module is the facade for `runs` rows with `kind: 'componentImport'`.
// Function names are unchanged; every run id is checked to be this kind.
const KIND = 'componentImport' as const;
const runIdArg = v.id('runs');

// Guard rails on persisted text. `baseSource` is a whole source file, so it gets
// real headroom — but not unbounded: it rides a Convex doc (1 MB cap) alongside
// the rest of the row, and a component file large enough to trip this is one the
// inline step was never going to handle well anyway.
const MAX_BASE_SOURCE_CHARS = 400_000;
const MAX_COMPONENT_NAME_CHARS = 200;
const MAX_SOURCE_PATH_CHARS = 1_000;

// -----------------------------------------------------------------------------
// Shared lookups
// -----------------------------------------------------------------------------

/**
 * The one-component-one-project rule (decision 4). Nothing else stops two
 * people, or one impatient double-click, minting two projects for the same
 * component and leaving the Components list to pick a winner.
 *
 * Also the read behind the entry point's Edit-vs-Open branch: a row that already
 * has a project says **Open**, which doubles as the signal that a colleague is
 * in there.
 */
export async function findComponentProject(
  ctx: QueryCtx,
  designSystemId: Id<'designSystems'>,
  componentName: string,
): Promise<Doc<'projects'> | null> {
  return await ctx.db
    .query('projects')
    .withIndex('by_component', (q) =>
      q
        .eq('componentContext.designSystemId', designSystemId)
        .eq('componentContext.componentName', componentName),
    )
    .first();
}

/**
 * Decision 7 — component editing needs source we can reach. (7a also required a
 * framework whose verification loop was complete; both React and Vue clear that
 * bar since issue #245, so nothing is left to check on that axis.)
 *
 * Gates on `repoSource` rather than the YAML's load kind. The question is
 * whether we can reach the source rather than how it renders, and `repoSource`
 * is the only field that answers it.
 *
 * This is the inline half's gate. Since issue #244 it includes folder-imported
 * systems, whose source is served from the user's own machine over the #223
 * relay, so it deliberately does not require `repoSource.repo`. The preview
 * build has its own gate (`assertComponentPreviewable`) because the two halves
 * unlock at different times, and one predicate would have forced them to ship
 * together.
 *
 * This cannot check whether the machine holding a folder-imported system is the
 * one making the request, or is even online; Convex has no way to know. The
 * entry point enforces that instead (desktop app plus a resolvable
 * `folder-sources.json` binding), and a folder run that cannot reach its daemon
 * fails with `folder_connect_failed`.
 */
export function assertComponentInlineable(ds: Doc<'designSystems'>): void {
  if (ds.builtinKey) {
    throwAppError('PRECONDITION', {
      resource: 'component-import',
      hint: 'builtin-not-editable',
      message: `"${ds.name}" is a built-in design system — its components live in Statecraft, not in a repo you can open a pull request against.`,
    });
  }
  if (!ds.repoSource) {
    throwAppError('PRECONDITION', {
      resource: 'component-import',
      hint: 'no-repo-source',
      message: `"${ds.name}" has no repo on record, so there's nothing to read the component's source from. Re-import it from its repository to enable component editing.`,
    });
  }

  // A remotely-hosted system must actually carry its repo. Folder-imported
  // systems (issue #223) legitimately have none — they read their source over
  // the #223 relay instead (issue #244) — so this check is scoped to the arms
  // that clone.
  const remoteRepoMissing =
    (ds.repoSource.kind === 'github' && !ds.repoSource.repo) ||
    (ds.repoSource.kind === 'git' && (!ds.repoSource.host || !ds.repoSource.repoPath));
  if (remoteRepoMissing) {
    throwAppError('PRECONDITION', {
      resource: 'component-import',
      hint: 'no-repo-source',
      message: `"${ds.name}" has no repository on record, so there's nothing to read the component's source from. Re-import it to enable component editing.`,
    });
  }
  // There is deliberately no framework clause here. Decision 7a gated Vue
  // behind the render harness, not as a framework limitation but a feedback
  // one, since the harness that catches "passes validation, throws when
  // rendered" was React-only and noop'd Vue, and on the inline side that
  // harness is the verification. Issue #245 gave it a real Vue path
  // (`services/journey-worker/src/vueRender.ts`), so the gate came out with
  // no other change to this design; the preview/PR half already worked for
  // Vue, since the repo's own typecheck and lint run either way.
}

/**
 * The PREVIEW half's gate: everything inline needs, plus whatever the build
 * itself requires. Split from `assertComponentInlineable` for issue #244, where
 * folder support lands one half at a time — a folder system can be inlined
 * before its preview build exists, and refusing both together would have made
 * that impossible to ship incrementally.
 *
 * Keep the two in this order (inline first): a system that can't be inlined can
 * never have pending edits to preview, so reporting the inline reason is always
 * the more useful message.
 */
export function assertComponentPreviewable(ds: Doc<'designSystems'>): void {
  assertComponentInlineable(ds);
}

/**
 * Refuse a component the build found the bundle re-exports from an installed
 * npm package, such as `Button` from `@usememos/ui`. Its source is not in the
 * repository, so a run could only fail at "Find the component".
 */
export function assertComponentInRepository(ds: Doc<'designSystems'>, componentName: string): void {
  const fromPackage = componentPackage(ds.packageExports, componentName);
  if (fromPackage) {
    throwAppError('PRECONDITION', {
      resource: 'component-import',
      hint: 'component-from-package',
      message: `${componentName} comes from the npm package ${fromPackage}. Its source is not in this repository, so Statecraft cannot edit it.`,
    });
  }
}

// -----------------------------------------------------------------------------
// User-facing: create / cancel / refine + reads
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    componentName: v.string(),
    // The name of the user's coding agent, when it carries out the model
    // part in place of an Anthropic key. See `localAgentTasks.ts`.
    codingAgent: v.optional(v.string()),
    // The label of the folder this machine has connected for the design
    // system, when the editor found one. A coding-agent run in Local mode
    // reads that folder. The design system's stored source is not changed.
    connectedFolderLabel: v.optional(v.string()),
  },
  handler: async (ctx, { workspaceId, designSystemId, componentName, codingAgent, connectedFolderLabel }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');

    const name = componentName.trim();
    if (!name || name.length > MAX_COMPONENT_NAME_CHARS) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'component-name',
        message: 'A component name is required.',
      });
    }

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', {
        resource: 'design-system',
        hint: 'cross-workspace',
      });
    }
    assertComponentInlineable(ds!);
    assertComponentInRepository(ds!, name);

    // Edit-vs-Open, enforced server-side rather than trusted from the UI: a
    // double-click races two `create` calls past any client-side check.
    const existing = await findComponentProject(ctx, designSystemId, name);
    if (existing) {
      return { alreadyEditing: true as const, projectId: existing._id, runId: null, readsFolder: false };
    }

    const folder = connectedFolderSource(ds!.repoSource, connectedFolderLabel, {
      localMode: localSingleUserEnabled(),
      codingAgent: Boolean(codingAgent),
    });
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId,
      userId: member.userId,
      status: 'queued',
      designSystemId,
      componentName: name,
      framework: ds!.framework ?? 'react',
      // Snapshotted rather than read live at build time, so a re-import of the
      // system mid-flight can't redirect an in-flight clone.
      repoSource: folder ?? ds!.repoSource!,
      ...(folder && ds!.repoSource
        ? { prBase: { repo: ds!.repoSource.repo, ref: ds!.repoSource.ref } }
        : {}),
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    if (codingAgent) {
      await openLocalAgentHandoff(ctx, { runId, userId: member.userId, workspaceId, agentName: codingAgent });
    }
    // `readsFolder`: the run reads a folder on this machine, so the editor
    // asks the daemon to record it before the worker claims the run.
    return { alreadyEditing: false as const, projectId: null, runId, readsFolder: folder !== null };
  },
});

export const cancel = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    // A held row gets `cancel_requested` and the worker stops at its next
    // boundary. A row no worker holds is ended here. See `cancelRunRow`.
    await cancelRunRow(ctx, row);
  },
});

/**
 * Folder-imported design systems (issue #244). User-JWT gated; called by the
 * daemon through the desktop bridge right before it dials the relay.
 *
 * Identical in shape to the two import tables' version — verify the caller owns
 * the run, mint a rendezvous secret, store only its hash, hand back the
 * plaintext exactly once. `mode` is left at the default `read`: the inline half
 * only ever reads the component's source. The write grant is a separate mutation
 * on the handoff path, so no amount of reuse can turn an inline serve socket
 * into a writing one.
 */
export const authorizeFolderServe = mutation({
  // `localPath`: Local mode only. See `journeyImports.authorizeFolderServe`.
  args: { runId: runIdArg, localPath: v.optional(v.string()) },
  handler: async (ctx, { runId, localPath }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Any workspace member can read the run, but only its owner may serve files
    // from their own machine for it — bind the serve grant to userId.
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'component-import' });
    }
    if (localPath !== undefined) {
      const fields = recordLocalFolder(row, 'component-import', localPath);
      await patchRun(ctx, runId, KIND, { ...fields, updatedAt: Date.now() });
      return { runId, direct: true as const };
    }
    const grant = await mintFolderGrant(row, 'component-import');
    await patchRun(ctx, runId, KIND, {
      folderRendezvous: {
        secretHash: grant.secretHash,
        expiresAt: grant.expiresAt,
        mode: grant.mode,
      },
      updatedAt: Date.now(),
    });
    return {
      runId,
      secret: grant.secret,
      relayUrl: grant.relayUrl,
      expiresAt: grant.expiresAt,
    };
  },
});

export const submitRefinement = mutation({
  args: { runId: runIdArg, text: v.string() },
  handler: async (ctx, { runId, text }) => {
    const run = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, run.workspaceId, 'editor');
    const body = text.trim();
    if (!body) return;
    const now = Date.now();
    await patchRun(ctx, runId, KIND, {
      queuedUserPrompts: [
        ...run.queuedUserPrompts,
        { id: `p_${now}_${Math.random().toString(36).slice(2, 8)}`, text: body, ts: now },
      ],
      updatedAt: now,
    });
  },
});

export const getById = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return null;
    const member = await requireMembership(ctx, run.workspaceId);
    if (!member) return null;
    // How many frames the component's project has, so a run that failed
    // can say whether it built anything.
    const project = run.projectId ? await ctx.db.get(run.projectId) : null;
    return { ...run, frameCount: project?.statesCount ?? 0 };
  },
});

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId);
    return listWorkspaceRuns(ctx, workspaceId, KIND, 200);
  },
});

export const listTurns = query({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return [];
    await requireMembership(ctx, run.workspaceId);
    return listRunTurns(ctx, runId);
  },
});

// -----------------------------------------------------------------------------
// Worker-facing. Every function here is service-token gated, not user-auth
// gated, since the worker has no user session.
// -----------------------------------------------------------------------------

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('building'),
          v.literal('idle'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      projectId: v.optional(v.id('projects')),
      componentSourcePath: v.optional(v.string()),
      baseSource: v.optional(v.string()),
      queuedUserPrompts: v.optional(v.array(queuedUserPromptValidator)),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);

    // Same transition guard the outbound families use. A cancel that lands
    // mid-run flips the row to `cancel_requested`; the next bare phase update
    // trips the second branch, which the worker classifies via
    // `isCancelStateError` (hint `cancel-state-transition`) to finalize a
    // clean cancelled state, so do not reword that hint.
    if (patch.status !== undefined) {
      if (isTerminal(row.status)) {
        throwAppError('CONFLICT', {
          resource: 'component-import',
          hint: 'terminal-state',
          message: `Cannot transition out of terminal state ${row.status}.`,
        });
      }
      if (
        row.status === 'cancel_requested' &&
        patch.status !== 'idle' &&
        patch.status !== 'failed' &&
        patch.status !== 'done'
      ) {
        throwAppError('CONFLICT', {
          resource: 'component-import',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }

    if (patch.baseSource !== undefined && patch.baseSource.length > MAX_BASE_SOURCE_CHARS) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'base-source-too-large',
        message: `The component's source is ${patch.baseSource.length} chars, over the ${MAX_BASE_SOURCE_CHARS} cap.`,
      });
    }
    if (
      patch.componentSourcePath !== undefined &&
      patch.componentSourcePath.length > MAX_SOURCE_PATH_CHARS
    ) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'source-path-too-long',
      });
    }

    const merged: RunPatch<typeof KIND> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.projectId !== undefined) merged.projectId = patch.projectId;
    if (patch.componentSourcePath !== undefined) {
      merged.componentSourcePath = patch.componentSourcePath;
    }
    if (patch.baseSource !== undefined) merged.baseSource = patch.baseSource;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const appendTurn = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    turnIndex: v.number(),
    role: v.union(
      v.literal('user'),
      v.literal('assistant'),
      v.literal('system'),
      v.literal('tool'),
    ),
    content: v.string(),
    kind: v.union(
      v.literal('message'),
      v.literal('tool_use'),
      v.literal('tool_result'),
      v.literal('phase'),
    ),
  },
  handler: async (ctx, { serviceToken, runId, turnIndex, role, content, kind }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    await requireRunOfKind(ctx, runId, KIND);
    await appendRunTurn(ctx, runId, { turnIndex, role, content, kind });
  },
});

export const getTurnsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireComponentScope(ctx, serviceToken);
    if (!(await getRunOfKind(ctx, runId, KIND))) return [];
    return listRunTurns(ctx, runId);
  },
});

export const drainQueuedPrompts = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    const { next, drained } = drainPrompts(run.queuedUserPrompts, Date.now());
    if (drained.length > 0) {
      await patchRun(ctx, runId, KIND, { queuedUserPrompts: next, updatedAt: Date.now() });
    }
    // Wrapped in `{ drained }` to match journeyImports/traceRuns exactly. The
    // shared agent loop reads this shape; a bare array silently drains nothing.
    return { drained };
  },
});

export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireComponentScope(ctx, serviceToken);
    const run = await getRunOfKind(ctx, runId, KIND);
    if (!run) return { ...VANISHED_RUN_STATUS, attemptId: undefined, projectId: null };
    // `queuedCount` is required: the shared agent loop polls it to notice a
    // refinement the user queued mid-run. Without it the loop reads `undefined`,
    // concludes nothing is waiting, and silently drops the refinement. That is
    // why this mirrors traceRuns rather than inventing its own shape.
    return {
      status: run.status,
      queuedCount: run.queuedUserPrompts.filter((p) => p.consumedAt === undefined).length,
      attemptId: run.attemptId,
      projectId: run.projectId ?? null,
    };
  },
});

/**
 * The DS scope the inline agent writes against. Deliberately the same
 * projection the other run families get, so the worker's `parseDs` and
 * render check behave identically. The component being inlined is scoped
 * out nowhere here, because its design-system children must stay resolvable
 * as references (decision 2).
 */
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireComponentScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    const ds = await ctx.db.get(run.designSystemId);
    // Throw rather than return null: the shared loop's client types this as
    // non-nullable (a run always has a design system), and a null here would
    // surface as an opaque property access far from the cause.
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { bundleJsUrl, bundleCssUrl } = await bundleUrlsForWorker(ctx.storage, ds);
    const dsBody = await readDesignSystemBody(ctx, ds);
    return {
      name: ds.name,
      slug: ds.slug,
      yaml: dsBody.yaml,
      framework: ds.framework ?? 'react',
      bundleExports: ds.bundleExports ?? [],
      hasFrame: ds.hasFrame ?? false,
      bundleJsUrl,
      bundleCssUrl,
      manifestPath: ds.manifestPath ?? null,
    };
  },
});

/**
 * Least-privilege GitHub token for cloning the design system's repo.
 *
 * `contents: 'read'` and nothing else — this half never writes to the repo. The
 * PR is the outbound agent's job, and handing a prompt-injectable inline loop
 * write capability it has no use for is exactly the kind of ambient authority
 * agent-security.md exists to prevent.
 */
export const getRepoCredentialForRun = action({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: { userId: Id<'users'>; repoRef: RepoRef | null } = await ctx.runQuery(
      internal.componentImports._resolveRunForRepoCredential,
      { serviceToken, runId },
    );
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read' },
      scopeToRepo: true,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireComponentScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    // `toRepoRef` returns null for the folder arm, which is correct: a folder
    // design system is served over the #223 relay and needs no credential.
    return { userId: run.userId, repoRef: toRepoRef(run.repoSource) };
  },
});

// -- Project + yjs materialization (mirrors journeyImports / traceRuns) --------

export const mintProjectForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    name: v.string(),
    goal: v.string(),
    description: v.string(),
    // Optional, and normally absent. The shared `ProjectMutator.init` is generic
    // across every run family and passes only name, goal and description, so
    // requiring this here would make the mutator unusable for component runs.
    // The worker persists the located path onto the run row before minting, so
    // it is read from there instead. The argument stays for direct callers (dev
    // helpers, future tooling) and wins when supplied.
    componentSourcePath: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { serviceToken, runId, name, goal, description, componentSourcePath },
  ) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (run.projectId) return { projectId: run.projectId };

    const ds = await ctx.db.get(run.designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const dsFramework = ds!.framework ?? 'react';
    if (dsFramework !== run.framework) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'framework-mismatch',
        message: `Framework mismatch when minting project: DS is ${dsFramework}, run is ${run.framework}.`,
      });
    }

    // Re-check uniqueness at mint time, not just at create time. Two runs can
    // race past `create`'s check if they were queued before either minted, and
    // the loser must adopt the winner's project rather than mint a second one.
    const existing = await findComponentProject(ctx, run.designSystemId, run.componentName);
    if (existing) {
      await patchRun(ctx, runId, KIND, { projectId: existing._id, updatedAt: Date.now() });
      return { projectId: existing._id };
    }

    // Prefer the explicit arg; otherwise the path the worker recorded on the
    // run when it located the component.
    const sourcePath = componentSourcePath ?? run.componentSourcePath;
    if (!sourcePath) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'no-component-source-path',
        message:
          'Cannot mint a component project before its source file has been located.',
      });
    }

    const slug = await findAvailableProjectSlug(ctx, run.workspaceId, slugify(name));
    const projectId = await ctx.db.insert('projects', {
      workspaceId: run.workspaceId,
      slug,
      name,
      goal,
      description,
      designSystemId: run.designSystemId,
      version: 1,
      statesCount: 0,
      transitionsCount: 0,
      createdBy: run.userId,
      updatedAt: Date.now(),
      framework: run.framework,
      // Deliberately no `shareSlug` (issue #164, decision 3). Every other
      // agent-minted project gets one unconditionally; a component project is a
      // design system's uncommitted internals, not finished work someone chose
      // to share. `play.resolveProjectBySlug` also refuses these rows, because
      // the two failure modes differ: this prevents the slug existing, that
      // prevents it resolving if some future path mints one.
      source: 'component-import',
      componentContext: {
        designSystemId: run.designSystemId,
        componentName: run.componentName,
        componentSourcePath: sourcePath!,
      },
    });
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `agent:${runId}`);
    await patchRun(ctx, runId, KIND, {
      projectId,
      componentSourcePath: sourcePath!,
      updatedAt: Date.now(),
    });
    return { projectId };
  },
});

export const seedYjsForRun = mutation({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) {
      throwAppError('PRECONDITION', { resource: 'component-import', hint: 'no-project-yet' });
    }
    const project = await ctx.db.get(run.projectId!);
    if (!project) throwAppError('NOT_FOUND', { resource: 'project' });
    if (await hasYjsRows(ctx, project!._id)) return { seeded: false };
    await insertSeedSnapshotRow(ctx, project!, '', `agent:${runId}`);
    return { seeded: true };
  },
});

export const appendYjsUpdate = mutation({
  args: { serviceToken: v.string(), runId: runIdArg, bytes: v.bytes() },
  handler: async (ctx, { serviceToken, runId, bytes }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) {
      throwAppError('PRECONDITION', { resource: 'component-import', hint: 'no-project-yet' });
    }
    await appendYjsRow(ctx, {
      projectId: run.projectId!,
      clientId: `agent:${runId}`,
      bytes,
      kind: 'update',
    });
  },
});

export const flushProjectBody = mutation({
  args: { serviceToken: v.string(), runId: runIdArg, body: v.string() },
  handler: async (ctx, { serviceToken, runId, body }) => {
    await requireServiceToken(ctx, normalizeBearer(serviceToken), 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return { flushed: false };
    await ctx.db.patch(run.projectId!, { ...summarizeBody(body), updatedAt: Date.now() });
    return { flushed: true };
  },
});

export const listYjsIdsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireComponentScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsIdsForProject(ctx, run.projectId!);
  },
});

export const getYjsBytesForRun = query({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    ids: v.array(v.id('yjsUpdates')),
  },
  handler: async (ctx, { serviceToken, runId, ids }) => {
    await requireComponentScope(ctx, serviceToken);
    const run = await requireRunOfKind(ctx, runId, KIND);
    if (!run.projectId) return [];
    return readYjsBytesForProject(ctx, run.projectId!, ids);
  },
});

// Shared read-side service-token guard (queries can't mutate lastUsedAt).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function requireComponentScope(ctx: any, serviceToken: string) {
  const resolved = await peekServiceToken(ctx, normalizeBearer(serviceToken));
  if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'unknown' });
  if (!resolved.scopes.includes('journey:run')) {
    throwAppError('TOKEN_INVALID', { hint: 'missing-scope:journey:run' });
  }
}

// -----------------------------------------------------------------------------
// Dev helpers (bypass user auth for `npx convex run` smoke tests).
// -----------------------------------------------------------------------------

// Exercises the `by_component` index directly. Worth a smoke test because it is
// the one index in this feature over a nested, optional field. The uniqueness
// rule rests on it, and an index that silently fails to match would show up as
// duplicate component projects rather than as an error.
/**
 * The component context of an existing edit with `sourcePath` as its stored
 * path, when the caller asked to replace it and the path differs. `null`
 * when nothing changes.
 */
export function replacedSourcePath<C extends { componentSourcePath: string }>(
  context: C | undefined,
  sourcePath: string,
  replace: boolean,
): C | null {
  if (!context || !replace || context.componentSourcePath === sourcePath) return null;
  return { ...context, componentSourcePath: sourcePath };
}

/**
 * Mint a component project without an agent run, the CLI's half of decision 5.
 *
 * `statecraft component edit` is mechanical: it locates the component's source
 * in a checkout the user already has and lays down the folder, leaving the
 * inlining to whatever coding agent is already in their terminal. So this
 * creates no run.
 *
 * The two mint paths must not differ on the object they produce, hence
 * `componentProjectMeta` and the same `source: 'component-import'` and
 * `componentContext` shape as `mintProjectForRun`.
 *
 * `componentSourcePath` is required rather than optional. It seeds the
 * `writeGuard` scope (risk 7): a component project without one either fails to
 * hand off or hands off unscoped. The CLI resolves it against the local checkout
 * before calling.
 */
export const createLocalEdit = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    componentName: v.string(),
    componentSourcePath: v.string(),
    /**
     * Set by `statecraft component edit --source`: the user named the file,
     * so an existing edit for the component takes this path too. Without it
     * an existing edit keeps its stored path.
     */
    replaceSourcePath: v.optional(v.boolean()),
  },
  handler: async (
    ctx,
    { workspaceId, designSystemId, componentName, componentSourcePath, replaceSourcePath },
  ) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');

    const name = componentName.trim();
    if (!name || name.length > MAX_COMPONENT_NAME_CHARS) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'component-name',
        message: 'A component name is required.',
      });
    }
    const sourcePath = componentSourcePath.trim();
    if (!sourcePath || sourcePath.length > MAX_SOURCE_PATH_CHARS) {
      throwAppError('VALIDATION', {
        resource: 'component-import',
        hint: 'no-component-source-path',
        message: 'A repo-relative component source path is required.',
      });
    }

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', {
        resource: 'design-system',
        hint: 'cross-workspace',
      });
    }
    // Same gate as the in-app path. A CLI caller isn't a reason to relax it:
    // the github/builtin clauses are about whether the result can ever be
    // handed off at all.
    assertComponentInlineable(ds!);
    assertComponentInRepository(ds!, name);

    // Edit becomes Open here too (decision 4). Idempotent by design — re-running
    // the verb after the folder was deleted should re-adopt the project rather
    // than mint a second one for the same component.
    const existing = await findComponentProject(ctx, designSystemId, name);
    if (existing) {
      const context = replacedSourcePath(existing.componentContext, sourcePath, replaceSourcePath === true);
      if (context) await ctx.db.patch(existing._id, { componentContext: context, updatedAt: Date.now() });
      return {
        alreadyEditing: true as const,
        projectId: existing._id,
        slug: existing.slug,
        sourcePathChanged: context !== null,
      };
    }

    const meta = componentProjectMeta({
      componentName: name,
      designSystemName: ds!.name,
      sourcePath,
      origin: 'cli',
    });
    const slug = await findAvailableProjectSlug(ctx, workspaceId, slugify(meta.name));
    const projectId = await ctx.db.insert('projects', {
      workspaceId,
      slug,
      name: meta.name,
      goal: meta.goal,
      description: meta.description,
      designSystemId,
      version: 1,
      statesCount: 0,
      transitionsCount: 0,
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework: ds!.framework ?? 'react',
      // No `shareSlug` — see `mintProjectForRun` for why.
      source: 'component-import',
      componentContext: {
        designSystemId,
        componentName: name,
        componentSourcePath: sourcePath,
      },
    });
    const seedRow = await ctx.db.get(projectId);
    if (seedRow) await insertSeedSnapshotRow(ctx, seedRow, '', `cli:${member.userId}`);
    return { alreadyEditing: false as const, projectId, slug, sourcePathChanged: false };
  },
});

export const _devFindComponentProject = internalQuery({
  args: { designSystemId: v.id('designSystems'), componentName: v.string() },
  handler: async (ctx, { designSystemId, componentName }) => {
    const found = await findComponentProject(ctx, designSystemId, componentName);
    return found ? { projectId: found._id, name: found.name, slug: found.slug } : null;
  },
});

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    designSystemId: v.id('designSystems'),
    componentName: v.string(),
  },
  handler: async (ctx, { workspaceId, userId, designSystemId, componentName }) => {
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const now = Date.now();
    return await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId,
      userId,
      status: 'queued',
      designSystemId,
      componentName,
      framework: ds!.framework ?? 'react',
      repoSource: ds!.repoSource ?? { kind: 'folder' as const },
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
  },
});
