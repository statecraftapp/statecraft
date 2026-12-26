// Inbound component-editing runs (`runs` rows with `kind: 'componentImport'`).
// The worker clones the DS repo, locates the component source, and renders variant
// frames into a minted component project (which itself represents the pending edit).
//
// Worker-facing endpoints mirror `traceRuns` / `journeyImports` so the worker reuses
// ProjectMutator and the agent loop unchanged. Outbound half lives in
// `designSystemPreviewRuns.ts` and `exportRuns.ts`.
//
// Lifecycle: queued → building → idle ⇄ (refinement) → done | failed | cancel_requested → idle | failed

import { v } from '../server/runtime/values';
import { componentPackage } from './lib/packageExports';
import { openLocalAgentHandoff } from './localAgentTasks';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { QueryCtx } from './_generated/server';
import type { Doc, Id } from './_generated/dataModel';
import { requireMembership } from './workspaces';
import { peekLiveRunToken, peekRunToken, requireRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { readDesignSystemBody } from './lib/designSystemBodies';
import { connectedFolderSource } from './lib/connectedFolder';
import { localSingleUserEnabled } from './localUser';
import { componentProjectMeta } from './lib/componentNaming';
import { resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  findAvailableProjectSlug,
  insertSeedSnapshotRow,
  slugify,
} from './projects';
import { queuedUserPromptValidator } from './runFields';
import {
  getRunOfKind,
  insertRun,
  isTerminal,
  patchRun,
  requireProjectInRunWorkspace,
  requireRunOfKind,
  type RunPatch,
  VANISHED_RUN_STATUS,
} from './lib/runs';
import {
  makeRunAppendTurn,
  makeRunAuthorizeFolderServe,
  makeRunCancel,
  makeRunDrainQueuedPrompts,
  makeRunGetTurnsFull,
  makeRunListAllForWorkspace,
  makeRunListTurns,
  makeRunYjsReads,
  makeRunYjsWrites,
} from './lib/runEndpointFactories';
import { bundleUrlsForWorker } from './lib/bundlePeers';
import { getLiveProject, liveComponentProject } from './lib/liveProject';

// This module is the facade for `runs` rows with `kind: 'componentImport'`.
// Function names are unchanged; every run id is checked to be this kind.
const KIND = 'componentImport' as const;
const runIdArg = v.id('runs');

// Guard rails on persisted text. `baseSource` is a whole source file, so it gets
// real headroom — but not unbounded: it rides a Backend doc (1 MB cap) alongside
// the rest of the row, and a component file large enough to trip this is one the
// inline step was never going to handle well anyway.
const MAX_BASE_SOURCE_CHARS = 400_000;
const MAX_COMPONENT_NAME_CHARS = 200;
const MAX_SOURCE_PATH_CHARS = 1_000;

// -----------------------------------------------------------------------------
// Shared lookups
// -----------------------------------------------------------------------------

/**
 * Enforces one project per component and backs the Edit-vs-Open branch
 * (preventing duplicate projects on concurrent clicks).
 */
export async function findComponentProject(
  ctx: QueryCtx,
  designSystemId: Id<'designSystems'>,
  componentName: string,
): Promise<Doc<'projects'> | null> {
  return await liveComponentProject(ctx, designSystemId, componentName);
}

/**
 * Gate for inbound component editing: checks that the design system has reachable
 * source (`repoSource`), including folder-imported systems served via the folder
 * relay. Cannot check whether a folder-imported machine is online; the desktop
 * entry point enforces local binding and unreachable daemons fail with
 * `folder_connect_failed`. Kept separate from `assertComponentPreviewable`.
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

  // Remote sources must carry repo coordinates; folder-imported systems read
  // over the folder relay instead.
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
  // Both React and Vue have render-verification harnesses, so no framework gate is needed.
}

/**
 * Preview-build gate: runs `assertComponentInlineable` first (a system that cannot
 * be inlined cannot have pending edits to preview), plus any preview-only checks.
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

export const cancel = makeRunCancel(KIND);

/**
 * User-JWT gated folder-relay grant for folder-imported design systems (called
 * by the daemon via the desktop bridge before dialing the relay). Stores only
 * the secret hash and leaves `mode` at read-only; write grants use a separate
 * mutation on the handoff path.
 */
export const authorizeFolderServe = makeRunAuthorizeFolderServe(KIND, { includeMode: true });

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
    const project = run.projectId ? await getLiveProject(ctx, run.projectId) : null;
    return { ...run, frameCount: project?.statesCount ?? 0 };
  },
});

export const listForWorkspace = makeRunListAllForWorkspace(KIND);
export const listTurns = makeRunListTurns(KIND);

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
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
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
    if (patch.projectId !== undefined) {
      await requireProjectInRunWorkspace(ctx, row, patch.projectId);
      merged.projectId = patch.projectId;
    }
    if (patch.componentSourcePath !== undefined) {
      merged.componentSourcePath = patch.componentSourcePath;
    }
    if (patch.baseSource !== undefined) merged.baseSource = patch.baseSource;
    if (patch.queuedUserPrompts !== undefined) merged.queuedUserPrompts = patch.queuedUserPrompts;
    await patchRun(ctx, runId, KIND, merged);
  },
});

export const appendTurn = makeRunAppendTurn(KIND);
export const getTurnsForRun = makeRunGetTurnsFull(KIND);
export const drainQueuedPrompts = makeRunDrainQueuedPrompts(KIND);

export const getRunStatus = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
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
 * The DS scope the inline agent writes against (same projection as other run
 * families so `parseDs` and render checks behave identically). The component
 * being inlined stays in scope so its DS children remain resolvable as references.
 */
export const getDsForRun = query({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekRunToken(ctx, serviceToken, runId, 'journey:run');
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
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    // `toRepoRef` returns null for folder sources, which are served over the
    // folder relay and need no credential.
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
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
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
      // Deliberately omit `shareSlug`: component projects are uncommitted DS
      // internals, not shareable work. `play.resolveProjectBySlug` also refuses
      // them as a second guard.
      source: 'component-import',
      componentContext: {
        designSystemId: run.designSystemId,
        componentName: run.componentName,
        componentSourcePath: sourcePath!,
      },
    });
    // includes-trash: the row was just made or is being seeded.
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

export const { seedYjsForRun, appendYjsUpdate, flushProjectBody } = makeRunYjsWrites(KIND);
export const { listYjsIdsForRun, getYjsBytesForRun } = makeRunYjsReads(KIND);

// -----------------------------------------------------------------------------
// Internal test helpers (bypass user auth for smoke tests).
// -----------------------------------------------------------------------------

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
 * Mint a component project without an agent run (for `statecraft component edit`,
 * where a local coding agent handles inlining). Produces the exact same
 * `source: 'component-import'` and `componentContext` shape as `mintProjectForRun`
 * via `componentProjectMeta`. `componentSourcePath` is required so handoff's
 * `writeGuard` stays scoped to the component's source file.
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

    // Idempotent: re-adopt an existing component project rather than minting a
    // second one for the same component.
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
    // includes-trash: the row was just made or is being seeded.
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
