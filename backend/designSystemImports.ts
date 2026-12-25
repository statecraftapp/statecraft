import { v } from '../server/runtime/values';
import { internal } from './_generated/api';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import type { MutationCtx, QueryCtx } from './_generated/server';
import type { Id } from './_generated/dataModel';
import { hasMembership, requireMembership } from './workspaces';
import { auth } from './auth';
import { isDsImportAwaitingReview } from './lib/dsImportPublish';
import { peekLiveRunToken, requireRunToken } from './serviceTokens';
import { repoSourceFromUrl } from './lib/repoUrl';
import { throwAppError } from './lib/appErrors';
import { parseOwnerRepo } from './lib/repoPath';
import { gitRepoSourceFields } from './repoSourceFields';
import { assertGitRepoSource, resolveRepoCredential, toRepoRef } from './lib/gitCredential';
import type { RepoCredential, RepoRef } from './lib/repoCredential';
import {
  FOLDER_DISPATCH_WAIT_MS,
  FOLDER_NOT_SERVED_MESSAGE,
  folderServedRecently,
  mintFolderGrant,
  recordLocalFolder,
} from './lib/folderRelay';
import { writeDesignSystemBody } from './lib/designSystemBodies';
import {
  BUNDLE_MAX_ASSET_COUNT,
  bundleByteLimits,
  capMb,
  overCap,
} from './lib/operatorLimits';
import { proposedConfigFields } from './dsImportConfig';
import { setupCommandValidator, stagedBundleValidator } from './runFields';
import {
  appendRunTurn,
  getRunOfKind,
  insertRun,
  lastRunTurnIndex,
  listWorkspaceRuns,
  patchRun,
  requireRunOfKind,
  type RunOf,
} from './lib/runs';
import {
  makeRunAppendQueuedPrompt,
  makeRunAppendTurn,
  makeRunCancel,
  makeRunDrainQueuedPrompts,
  makeRunGetById,
  makeRunGetStatus,
  makeRunGetTurns,
  makeRunListForWorkspace,
  makeRunListTurns,
} from './lib/runEndpointFactories';

// This module is the facade for `runs` rows with `kind: 'dsImport'`. Function
// names are unchanged; every run id is checked to be this kind.
const KIND = 'dsImport' as const;
const runIdArg = v.id('runs');

// Inlined from backend/designSystems.ts to avoid widening that file's public
// surface — both are pure helpers.
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// Find an unused slug in the workspace by appending `-2`, `-3`, etc. when the
// base slug is taken. Mirrors the behaviour in projects.ts / designSystems.ts.
async function findAvailableDsSlug(
  ctx: QueryCtx | MutationCtx,
  workspaceId: Id<'workspaces'>,
  base: string,
): Promise<string> {
  const baseSlug = base || 'design-system';
  let candidate = baseSlug;
  let n = 2;
  for (let i = 0; i < 100; i++) {
    const hit = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', workspaceId).eq('slug', candidate),
      )
      .unique();
    if (!hit) return candidate;
    candidate = `${baseSlug}-${n++}`;
  }
  throwAppError('INTERNAL', { message: `Could not find an available slug for '${base}' in this workspace.` });
}

export type StagedBundleAsset = {
  path: string;
  storageId: Id<'_storage'>;
  contentType: string;
  size: number;
};

export type StagedBundleValue = {
  buildConfigHash: string;
  jsStorageId: Id<'_storage'>;
  cssStorageId?: Id<'_storage'>;
  assets?: StagedBundleAsset[];
  entryPath?: string;
  contentHash?: string;
  jsHash: string;
  cssHash?: string;
  bundleExports: string[];
  packageExports?: Array<{ name: string; package: string }>;
  hasFrame?: boolean;
};

/**
 * Deterministic JSON serialization with sorted object keys so two config
 * snapshots can be compared for semantic equality regardless of key order.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

/**
 * Extract the top-level `scope:` string array from a generated `dsYaml`.
 * Returns `null` if no top-level `scope:` block is found or it uses an
 * unsupported form so the caller safely falls back to the full worker build.
 */
export function extractYamlScopeNames(dsYaml: string): string[] | null {
  const lines = dsYaml.split(/\r?\n/);
  let scopeStart = -1;
  let inlineValue = '';
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^scope:\s*(.*)$/.exec(lines[i]);
    if (match) {
      scopeStart = i;
      inlineValue = match[1].trim();
      break;
    }
  }
  if (scopeStart === -1) return null;
  if (inlineValue === '[]') return [];
  if (inlineValue.length > 0 && !inlineValue.startsWith('#')) {
    // Inline array or unexpected form: let the fallback path handle it.
    return null;
  }

  const names: string[] = [];
  for (let i = scopeStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    // Next top-level key ends the `scope:` block.
    if (!/^\s/.test(line)) break;
    const trimmed = line.trim();
    if (trimmed === '[]') return [];
    const itemMatch = /^-\s+(.+)$/.exec(trimmed);
    if (!itemMatch) return null;
    let raw = itemMatch[1].trim();
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'string') return null;
        names.push(parsed);
      } catch {
        return null;
      }
    } else if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
      names.push(raw.slice(1, -1).replace(/''/g, "'"));
    } else {
      // Strip trailing YAML comment on unquoted scalar.
      const commentIdx = raw.indexOf(' #');
      if (commentIdx !== -1) raw = raw.slice(0, commentIdx).trim();
      if (!raw) return null;
      names.push(raw);
    }
  }
  return names;
}

/**
 * Pure gate deciding whether `publishToWorkspace` can take the <1s fast-path
 * using the worker's `stagedBundle` instead of spawning `processPublishRun`.
 *
 * Returns `{ ok: false, reason }` whenever anything is missing, stale, or
 * outside the normal user-import flow (PR-review children, coding-agent runs,
 * edited config after build, missing scope exports, older worker).
 */
export function canUseStagedBundleForFastPublish(row: {
  prReviewParentId?: unknown;
  codingAgent?: unknown;
  generatedManifest?: { dsYaml: string; statecraftYaml: string };
  stagedBundle?: StagedBundleValue;
  proposedConfig?: unknown;
  lastSuccessfulConfig?: unknown;
  proposedComponents?: Array<{ name: string; included: boolean }>;
  buildAttempts?: Array<{ ok: boolean; configHash?: string }>;
}): { ok: true } | { ok: false; reason: string } {
  if (row.prReviewParentId) return { ok: false, reason: 'pr_review_run' };
  if (row.codingAgent) return { ok: false, reason: 'coding_agent_run' };
  const staged = row.stagedBundle;
  if (!staged) return { ok: false, reason: 'no_staged_bundle' };
  if (!staged.buildConfigHash) return { ok: false, reason: 'missing_build_config_hash' };
  if (!row.generatedManifest) return { ok: false, reason: 'no_manifest' };
  if (staged.bundleExports.length === 0) return { ok: false, reason: 'empty_bundle_exports' };

  // If the run's config was modified after `markReadyForPublish` (e.g. via
  // `setProposedConfig` during a partial refinement) without re-staging,
  // refuse the fast path so the full publish builds the latest config.
  if (row.lastSuccessfulConfig === undefined) {
    return { ok: false, reason: 'missing_last_successful_config' };
  }
  if (canonicalJson(row.proposedConfig ?? {}) !== canonicalJson(row.lastSuccessfulConfig)) {
    return { ok: false, reason: 'config_diverged_from_staged' };
  }

  // If the most recent successful build attempt recorded a configHash, it must
  // match the staged bundle's buildConfigHash.
  const lastOkAttempt = [...(row.buildAttempts ?? [])].reverse().find((a) => a.ok);
  if (lastOkAttempt?.configHash && lastOkAttempt.configHash !== staged.buildConfigHash) {
    return { ok: false, reason: 'build_config_hash_mismatch' };
  }

  const exportSet = new Set(staged.bundleExports);
  const scopeNames = extractYamlScopeNames(row.generatedManifest.dsYaml);
  if (scopeNames === null) return { ok: false, reason: 'unparseable_yaml_scope' };
  for (const name of scopeNames) {
    if (!exportSet.has(name)) {
      return { ok: false, reason: `scope_export_missing:${name}` };
    }
  }
  for (const comp of row.proposedComponents ?? []) {
    if (comp.included && !exportSet.has(comp.name)) {
      return { ok: false, reason: `component_export_missing:${comp.name}` };
    }
  }
  return { ok: true };
}

function collectStagedIds(staged: StagedBundleValue | undefined): Set<Id<'_storage'>> {
  const ids = new Set<Id<'_storage'>>();
  if (!staged) return ids;
  ids.add(staged.jsStorageId);
  if (staged.cssStorageId) ids.add(staged.cssStorageId);
  for (const a of staged.assets ?? []) ids.add(a.storageId);
  return ids;
}

async function deleteStagedBundleBlobs(
  ctx: MutationCtx,
  staged: StagedBundleValue | undefined,
  keepIds?: Set<Id<'_storage'>>,
): Promise<void> {
  if (!staged) return;
  for (const id of collectStagedIds(staged)) {
    if (keepIds?.has(id)) continue;
    try {
      await ctx.storage.delete(id);
    } catch {
      // Ignore already-deleted blobs.
    }
  }
}

async function validateStagedBundleBlobs(
  ctx: MutationCtx,
  staged: StagedBundleValue,
  cleanup?: () => Promise<void>,
): Promise<{
  jsBytes: number;
  cssBytes: number | undefined;
  multi: { assets: StagedBundleAsset[]; totalBytes: number } | null;
}> {
  const fail = async (fn: () => never): Promise<never> => {
    if (cleanup) await cleanup();
    return fn();
  };

  const limits = bundleByteLimits();
  const jsMeta = await ctx.storage.getMetadata(staged.jsStorageId);
  if (!jsMeta || overCap(jsMeta.size, limits.jsMaxBytes)) {
    return fail(() => {
      if (!jsMeta) throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(limits.jsMaxBytes)} MB limit`,
      });
    });
  }

  let cssBytes: number | undefined;
  if (staged.cssStorageId) {
    const cssMeta = await ctx.storage.getMetadata(staged.cssStorageId);
    if (!cssMeta || overCap(cssMeta.size, limits.cssMaxBytes)) {
      return fail(() => {
        if (!cssMeta) throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(limits.cssMaxBytes)} MB limit`,
        });
      });
    }
    cssBytes = cssMeta.size;
  }

  if (staged.assets === undefined) {
    return { jsBytes: jsMeta.size, cssBytes, multi: null };
  }

  if (
    staged.assets.length < 1 ||
    staged.assets.length > BUNDLE_MAX_ASSET_COUNT ||
    !staged.entryPath ||
    !staged.contentHash
  ) {
    return fail(() =>
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        message: `multi-asset bundle requires 1..${BUNDLE_MAX_ASSET_COUNT} assets plus entryPath + contentHash`,
      }),
    );
  }

  const normalizedAssets: StagedBundleAsset[] = [];
  let totalBytes = 0;
  for (const a of staged.assets) {
    const meta = await ctx.storage.getMetadata(a.storageId);
    if (!meta) {
      return fail(() => throwAppError('NOT_FOUND', { resource: 'bundle-asset-upload' }));
    }
    totalBytes += meta.size;
    normalizedAssets.push({
      path: a.path,
      storageId: a.storageId,
      contentType: a.contentType,
      size: meta.size,
    });
  }

  if (overCap(totalBytes, limits.totalMaxBytes)) {
    return fail(() =>
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'total-too-large',
        message: `Bundle too large — exceeds ${capMb(limits.totalMaxBytes)} MB total limit`,
      }),
    );
  }

  const entry = normalizedAssets.find((a) => a.path === staged.entryPath);
  if (!entry || entry.storageId !== staged.jsStorageId) {
    return fail(() =>
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        message: 'multi-asset entry path missing or does not match jsStorageId',
      }),
    );
  }

  return {
    jsBytes: jsMeta.size,
    cssBytes,
    multi: { assets: normalizedAssets, totalBytes },
  };
}

// -----------------------------------------------------------------------------
// Design-System Import — agent-loop flow that mirrors journeyImports.ts.
//
// The agent reads a GitHub repo, figures out the configuration that
// `statecraft live register` would normally prompt for (framework / entry / install /
// tailwind / cssEngine / resolveConditions / frame), curates `scope:` +
// `components:`, then publishes a working DS to the workspace. Server worker
// only — local-repo imports stay on the CLI path.
//
// Scope reuse: these mutations require `journey:run`, the existing
// service-token scope, rather than introducing a parallel `dsImport:run`. The
// same worker process polls both run types, and the scope is a label rather than
// a trust boundary. If the worker is ever forked, splitting the scope is a clean
// refactor: add a new literal in `backend/serviceTokens.ts`, gate these mutations
// on it, and re-mint.
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// User-facing: create / cancel / refine / queue intervention
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    // A repository's full https address, as typed. Parsed into `repoSource`.
    // Give this or `repoSource`.
    repoUrl: v.optional(v.object({ url: v.string(), branch: v.optional(v.string()) })),
    repoSource: v.optional(v.object({
      // - 'github' → shallow-cloned on the Fly worker.
      // - 'folder' → issue #223: the user's daemon serves files over the relay,
      //   the worker materializes them into a temp tree; no GitHub grant. Only a
      //   display `label` is kept, and the local path never reaches us.
      // - 'git'    → issue #207: any HTTPS host, reached with a stored
      //   credential (gitConnections). Carries `host`/`repoPath` instead of
      //   `repo`, because a GitLab path may be nested.
      kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
      label: v.optional(v.string()),
      ...gitRepoSourceFields,
    })),
    // Pre-pick the framework to skip detection. Optional — the agent detects
    // from package.json + file extensions when absent.
    frameworkHint: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, { repoUrl, ...rest }) => {
    const member = await requireMembership(ctx, rest.workspaceId, 'editor');
    const repoSource = repoUrl
      ? repoSourceFromUrl(repoUrl, 'connect', 'design-system-import')
      : rest.repoSource;
    if (!repoSource) {
      return throwAppError('VALIDATION', {
        resource: 'design-system-import',
        hint: 'repo-required',
        message: 'Give the repository’s address.',
      });
    }
    const args = { ...rest, repoSource };

    // Repo-source shape validation. Folder runs (issue #223) carry no repo and
    // no GitHub install: the user's daemon serves files over the relay, and the
    // real path stays on their machine (only an optional display `label`). The
    // union has no `path` field, so a client bug can't send one (Backend rejects
    // undeclared keys). github runs validate owner/name shape only and do not
    // require a GitHub App install (public repos clone anonymously in the
    // worker; a private repo with no install fails later with a friendly
    // message; see repoIngest/github.ts classifyCloneError).
    if (args.repoSource.kind === 'folder') {
      if (args.repoSource.repo) {
        throwAppError('VALIDATION', {
          resource: 'design-system-import',
          hint: 'folder-repo-forbidden',
        });
      }
    } else if (args.repoSource.kind === 'git') {
      // Issue #207: any HTTPS host with a stored credential. See the identical
      // arm in `journeyImports.create` for why the credential is required here
      // while a GitHub install isn't.
      const checked = await assertGitRepoSource(ctx, member.userId, args.repoSource, 'design-system-import');
      // An address carries no connection; record the one that will be used.
      // The checked path too, so a path typed as `group/name.git` is
      // not cloned as `group/name.git.git`.
      args.repoSource = {
        ...args.repoSource,
        repoPath: checked.repoPath,
        connectionId: checked.connectionId,
      };
    } else {
      if (!args.repoSource.repo) {
        throwAppError('VALIDATION', {
          resource: 'design-system-import',
          hint: 'github-repo-required',
        });
      }
      const parsedRepo = parseOwnerRepo(args.repoSource.repo);
      if (!parsedRepo) {
        throwAppError('VALIDATION', {
          resource: 'design-system-import',
          hint: 'github-repo-shape',
          message: `repoSource.repo must be in "owner/name" form (got: ${args.repoSource.repo}).`,
        });
      }
    }

    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: member.userId,
      status: 'queued',
      repoSource: args.repoSource,
      frameworkHint: args.frameworkHint,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});

// User-JWT gated. Called by the daemon (through the desktop bridge) right before
// it dials the relay to serve a folder-import DS run, both at analyze time and
// again at publish time (the run is `idle`/non-terminal then, so a fresh grant
// is allowed). Verifies the caller owns this run, mints a fresh rendezvous
// secret, stores only its hash, and hands back the plaintext plus relay
// endpoint exactly once. Shared logic in backend/lib/folderRelay.ts (parallels
// journeyImports.authorizeFolderServe).
export const authorizeFolderServe = mutation({
  // `localPath`: Local mode only. See `journeyImports.authorizeFolderServe`.
  args: { runId: runIdArg, localPath: v.optional(v.string()) },
  handler: async (ctx, { runId, localPath }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Any workspace member could read the run, but only its owner may serve
    // files from their own machine for it — bind the serve grant to userId.
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system-import' });
    }
    // `allowFailed` because this mutation serves both resumable paths on this
    // table, `refineRun` and `publishToWorkspace`, and both accept a `failed`
    // run. Without it a folder run that fails once could never be refined or
    // published again.
    const now = Date.now();
    const grant =
      localPath === undefined
        ? await mintFolderGrant(row, 'design-system-import', { allowFailed: true })
        : null;
    if (grant) {
      await patchRun(ctx, runId, KIND, {
        folderRendezvous: { secretHash: grant.secretHash, expiresAt: grant.expiresAt },
        updatedAt: now,
      });
    } else {
      const fields = recordLocalFolder(row, 'design-system-import', localPath!, {
        allowFailed: true,
      });
      await patchRun(ctx, runId, KIND, { ...fields, updatedAt: now });
    }
    // A publish or refinement that arrived before this serve started is
    // waiting for it. Dispatch it now, provided the run is still where the
    // request left it and the request has not expired.
    const pending = row.pendingFolderDispatch;
    if (
      pending &&
      now - pending.requestedAt <= FOLDER_DISPATCH_WAIT_MS &&
      (row.status === 'idle' || row.status === 'failed')
    ) {
      if (pending.kind === 'publish') await dispatchPublish(ctx, runId);
      else await dispatchRefinement(ctx, runId);
    }
    if (!grant) return { runId, direct: true as const };
    return {
      runId,
      secret: grant.secret,
      relayUrl: grant.relayUrl,
      expiresAt: grant.expiresAt,
    };
  },
});

export const cancel = makeRunCancel(KIND);

// Phase-3-ish refinement: after a run lands in `idle` the user can type a
// follow-up instruction; we append it as a turn and flip status to `queued`
// so the next worker poll re-claims. The worker detects refinement at claim
// time via existing `proposedConfig` / `proposedComponents` and runs the
// agent with a refinement prompt that includes the current state.
export const submitRefinement = mutation({
  args: {
    runId: runIdArg,
    text: v.string(),
  },
  handler: async (ctx, { runId, text }) => {
    const trimmed = text.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'design-system-import', hint: 'refinement-empty' });
    if (trimmed.length > 4_000) {
      throwAppError('VALIDATION', { resource: 'design-system-import', hint: 'refinement-too-long' });
    }
    const row = await requireRunOfKind(ctx, runId, KIND);
    await requireMembership(ctx, row.workspaceId, 'editor');
    // Allow refinement from idle (post-finalize review) OR failed
    // (try_build cap / finalize cap / worker error). Failed-state
    // refinement is the user's escape hatch: rephrase the request and
    // re-run instead of starting a fresh import. Done/publishing/active
    // states all reject — wait for them to land in a refinable state.
    if (row.status !== 'idle' && row.status !== 'failed') {
      throwAppError('CONFLICT', {
        resource: 'design-system-import',
        hint: 'refine-not-idle-or-failed',
        message: `Run is in ${row.status} — wait for the current build to finish.`,
      });
    }
    const existingTurnsNext = (await lastRunTurnIndex(ctx, runId)) + 1;
    await appendRunTurn(ctx, runId, {
      turnIndex: existingTurnsNext,
      role: 'user',
      content: trimmed,
      kind: 'message',
    });
    // The user's coding agent picks the request up from `wait_for_user`
    // (`agentRuns.ts`); there is no worker or folder serve to wait for.
    if (row.codingAgent) {
      await patchRun(ctx, runId, KIND, {
        status: 'analyzing',
        currentPhase: 'refinement_queued',
        lastError: undefined,
        classifiedHint: undefined,
        lastErrorCommand: undefined,
        updatedAt: Date.now(),
      });
      return;
    }
    // Clear lastError / classifiedHint on retry from failed so the UI
    // doesn't keep showing the old error banner during the re-run. The
    // agent's refinement prompt still gets the prior context via the
    // transcript turns.
    if (!folderServedRecently(row, Date.now())) {
      await deferUntilFolderServed(ctx, runId, 'refine');
      return;
    }
    await dispatchRefinement(ctx, runId);
  },
});

// Re-queue a run for the agent. Split out of `submitRefinement` so a
// refinement deferred by `deferUntilFolderServed` can be dispatched later by
// `authorizeFolderServe`.
async function dispatchRefinement(ctx: MutationCtx, runId: Id<'runs'>) {
  await patchRun(ctx, runId, KIND, {
    status: 'queued',
    currentPhase: 'refinement_queued',
    lastError: undefined,
    classifiedHint: undefined,
    lastErrorCommand: undefined,
    pendingFolderDispatch: undefined,
    updatedAt: Date.now(),
  });
}

// Flip a run to `publishing` and dispatch the publish worker. Split out of
// `publishToWorkspace` for the same reason as `dispatchRefinement`.
async function dispatchPublish(ctx: MutationCtx, runId: Id<'runs'>) {
  const now = Date.now();
  await patchRun(ctx, runId, KIND, {
    status: 'publishing',
    currentPhase: 'publishing',
    // Clear any prior error so a retry-after-failure doesn't surface
    // stale text. `publishingClaimedAtMs` is intentionally NOT cleared
    // here — it's the worker's job to clear it on terminal transitions
    // so a retry while a previous worker is still mid-publish doesn't
    // double-claim. (publishingClaimedAtMs is always undefined on the
    // happy path here because the previous terminal cleared it.)
    lastError: undefined,
    classifiedHint: undefined,
    lastErrorCommand: undefined,
    pendingFolderDispatch: undefined,
    updatedAt: now,
  });
}

// A folder run's worker reads the folder from the user's machine, so it must
// not be dispatched until something is serving it. Record the request instead;
// `authorizeFolderServe` dispatches it when a serve starts, and
// `_expireFolderDispatch` fails the run if none does. Either order works, which
// matters because the tray and CLI start serving in the background and call
// publish straight after, so the two mutations can land in either order.
async function deferUntilFolderServed(
  ctx: MutationCtx,
  runId: Id<'runs'>,
  kind: 'publish' | 'refine',
) {
  const requestedAt = Date.now();
  await patchRun(ctx, runId, KIND, {
    pendingFolderDispatch: { kind, requestedAt },
    lastError: undefined,
    classifiedHint: undefined,
    lastErrorCommand: undefined,
    updatedAt: requestedAt,
  });
  await ctx.scheduler.runAfter(FOLDER_DISPATCH_WAIT_MS, internal.designSystemImports._expireFolderDispatch, {
    runId,
    requestedAt,
  });
}

export const _expireFolderDispatch = internalMutation({
  args: { runId: runIdArg, requestedAt: v.number() },
  handler: async (ctx, { runId, requestedAt }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    // Dispatched, superseded by a later request, or gone: nothing to do.
    if (!row || row.pendingFolderDispatch?.requestedAt !== requestedAt) return;
    await patchRun(ctx, runId, KIND, {
      status: 'failed',
      currentPhase: 'folder_not_served',
      lastError: FOLDER_NOT_SERVED_MESSAGE,
      classifiedHint: 'folder_not_served',
      pendingFolderDispatch: undefined,
      updatedAt: Date.now(),
    });
    await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
  },
});

export const appendQueuedPrompt = makeRunAppendQueuedPrompt(KIND);

// Phase 4: the "user confirms publish" event. The worker's finalize step now
// only stages the manifest on the row (status → `idle`) and waits. The user
// reviews the proposed config + components and clicks "Publish to workspace"
// to actually mint the designSystems row.
//
// Validation is not re-run server-side: the worker's Phase 2.5 validator
// already ran against the cached manifest before it landed on the row, and
// adding a third copy of the schema (after worker + src/adapters) is more
// surface than the defense-in-depth is worth. If the cached manifest is
// somehow stale or hand-edited, the editor's load-time validator will surface
// the issue at first canvas mount.
//
// When the user clicks "Publish to workspace", this mutation flips the run to
// `publishing` and the worker picks it up via the `publish` claim in
// `workerClaims.ts`. The worker then runs a real `statecraft publish`
// (install, build, upload, and attach the bundle via
// `publishLiveManifestViaToken`); the DS row only exists once
// the bundle has uploaded successfully. An earlier version of this mutation
// created the `designSystems` row inline with just the YAML field set and no
// bundle, which left every imported DS rendering `ReferenceError:
// <ComponentName> is not defined` on the canvas because the resolver
// couldn't find a bundle URL to load; the worker-side real publish closes
// the loop.
export const publishToWorkspace = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    const member = await requireMembership(ctx, row.workspaceId, 'editor');

    // Idempotent on retry — if the user double-clicks Publish, the second
    // call returns the already-minted id (when the worker has finished)
    // or a no-op pending status if the worker is still publishing.
    if (row.finalDesignSystemId) {
      return { designSystemId: row.finalDesignSystemId, status: 'done' as const };
    }
    if (row.status === 'publishing') {
      return { status: 'publishing' as const };
    }
    if (row.status !== 'idle' && row.status !== 'failed') {
      throwAppError('CONFLICT', {
        resource: 'design-system-import',
        hint: 'publish-not-idle-or-failed',
        message: `Run is in ${row.status} — wait for the agent to finish.`,
      });
    }
    if (!row.generatedManifest) {
      throwAppError('PRECONDITION', {
        resource: 'design-system-import',
        hint: 'no-manifest-staged',
        message: 'The agent must finalize its proposed config before you can publish.',
      });
    }

    // The user's coding agent publishes from its own computer once
    // `wait_for_user` sees `publishing` (`agentRuns.ts`).
    if (row.codingAgent) {
      await patchRun(ctx, runId, KIND, {
        status: 'publishing',
        currentPhase: 'publish_approved',
        lastError: undefined,
        classifiedHint: undefined,
        lastErrorCommand: undefined,
        updatedAt: Date.now(),
      });
      return { status: 'publishing' as const };
    }

    // Fast-path (<1s publish): when the worker already staged a clean
    // publish-ready bundle from the last green `try_build` and it matches the
    // current config + `scope:`, attach its storage IDs straight onto the new
    // `designSystems` row and mark the run `done` atomically. This eliminates
    // the second full install+build AND bypasses `folderServedRecently` /
    // `deferUntilFolderServed` so folder-relay imports publish even after the
    // user's laptop has disconnected.
    const fastCheck = canUseStagedBundleForFastPublish(row);
    if (fastCheck.ok && row.stagedBundle) {
      const staged = row.stagedBundle;
      let validated: Awaited<ReturnType<typeof validateStagedBundleBlobs>> | null = null;
      try {
        validated = await validateStagedBundleBlobs(ctx, staged);
      } catch {
        // Any missing or out-of-cap staged blob falls through cleanly to the
        // full worker publish path rather than failing the user's click.
        validated = null;
      }
      if (validated) {
        const proposed = row.proposedConfig ?? {};
        const dsFramework = proposed.framework ?? row.frameworkHint ?? 'react';
        const dsName = (proposed.name ?? `Imported ${dsFramework} DS`).trim();
        if (!dsName) {
          throwAppError('VALIDATION', {
            resource: 'design-system-import',
            hint: 'name-required-to-publish',
          });
        }
        const baseSlug = slugify(proposed.slug ?? dsName);
        const slug = await findAvailableDsSlug(ctx, row.workspaceId, baseSlug);
        const now = Date.now();
        const { jsBytes, cssBytes, multi } = validated;

        const dsId = await ctx.db.insert('designSystems', {
          workspaceId: row.workspaceId,
          name: dsName,
          slug,
          framework: dsFramework,
          createdBy: row.userId,
          updatedAt: now,
          repoSource: row.repoSource,
          manifestSource: 'ci',
          bundleStorageId: staged.jsStorageId,
          bundleCssStorageId: staged.cssStorageId,
          bundleBytes: multi ? multi.totalBytes - (cssBytes ?? 0) : jsBytes,
          bundleCssBytes: cssBytes,
          bundleAssets: multi ? multi.assets : undefined,
          bundleEntryPath: multi ? staged.entryPath : undefined,
          bundleContentHash: multi ? staged.contentHash : undefined,
          bundleExports: staged.bundleExports,
          ...(staged.packageExports !== undefined
            ? { packageExports: staged.packageExports }
            : {}),
          ...(staged.hasFrame !== undefined ? { hasFrame: staged.hasFrame } : {}),
          publishedBundle: {
            jsHash: staged.jsHash,
            cssHash: staged.cssHash,
            cssBytes,
            publishedAt: now,
            publishedBy: member.userId,
            publisherKind: 'ci',
          },
        });
        await writeDesignSystemBody(ctx, dsId, {
          yaml: row.generatedManifest.dsYaml,
          manifestYaml: row.generatedManifest.statecraftYaml,
          generatedStatecraftYaml: row.generatedManifest.statecraftYaml,
        });
        // Ownership of the staged blobs has transferred atomically to
        // `designSystems`, so clear `stagedBundle` on the run row.
        await patchRun(ctx, runId, KIND, {
          finalDesignSystemId: dsId,
          status: 'done',
          currentPhase: 'published',
          lastError: undefined,
          classifiedHint: undefined,
          lastErrorCommand: undefined,
          pendingFolderDispatch: undefined,
          publishingClaimedAtMs: undefined,
          stagedBundle: undefined,
          updatedAt: now,
        });
        return { designSystemId: dsId, status: 'done' as const };
      }
    }

    if (!folderServedRecently(row, Date.now())) {
      await deferUntilFolderServed(ctx, runId, 'publish');
      return { status: 'awaiting_folder_serve' as const };
    }
    await dispatchPublish(ctx, runId);
    return { status: 'publishing' as const };
  },
});

// Pre-creates the `designSystems` placeholder row for the upcoming real
// publish. `statecraft publish` (the CLI) expects the row to already
// exist — it rotates the bundle onto an existing row rather than
// creating one. Idempotent on the slug: if the row already exists from
// a prior attempt of this same run, returns the existing id.
//
// Stamps `manifestSource: 'ci'` so the editor flips read-only — the
// authoritative YAML lives on the run's `generatedManifest` until the
// publish lands, after which the row's own `yaml` field is the source
// of truth (same convention as the human CI publish flow).
export const prepareImportDesignSystemRow = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.status !== 'publishing') {
      throwAppError('CONFLICT', {
        resource: 'design-system-import',
        hint: 'prepare-wrong-status',
        message: `Run is in ${row.status} (must be publishing).`,
      });
    }
    if (!row.generatedManifest) {
      throwAppError('PRECONDITION', { resource: 'design-system-import', hint: 'no-manifest-staged' });
    }
    if (row.finalDesignSystemId) {
      // Idempotent fast-path: row already minted (e.g. publish retry).
      // The row's yaml + generatedStatecraftYaml are still refreshed from the
      // run's latest generatedManifest so a worker-side renderer fix
      // (e.g. a missing source.live block) lands on retry without the
      // user having to delete the row and start a fresh import. The row's
      // bundle storage ids stay untouched; those are owned by
      // publishLiveManifestViaToken, not this mutation.
      const existing = await ctx.db.get(row.finalDesignSystemId);
      if (existing && 'slug' in existing) {
        await ctx.db.patch(row.finalDesignSystemId, {
          // Republishing into an existing row must persist repo identity too,
          // not just the insert path below. Without this, a row created before
          // `repoSource` existed, or by any other route (`designSystems.create`,
          // a CI publish bootstrap), could be re-imported from GitHub any number
          // of times and still end up with no source on record, which silently
          // disqualifies it from component editing.
          //
          // The run always carries a `repoSource` (a required column), and it is
          // the repo this publish just read, so a re-import from a different repo
          // moves the row with it.
          repoSource: row.repoSource,
          updatedAt: Date.now(),
        });
        await writeDesignSystemBody(ctx, row.finalDesignSystemId, {
          yaml: row.generatedManifest.dsYaml,
          generatedStatecraftYaml: row.generatedManifest.statecraftYaml,
        });
        return {
          designSystemId: row.finalDesignSystemId,
          slug: existing.slug,
        };
      }
    }

    const proposed = row.proposedConfig ?? {};
    // PR-review-spawned rows: framework is dictated by the parent's canonical
    // DS (a PR can't switch frameworks mid-flight), and the proposed name is
    // ignored — we tag the row with a stable "PR #N" name and a unique slug so
    // the canonical row isn't disturbed. For ordinary user-driven imports,
    // fall back to the existing proposed-config / frameworkHint path.
    let prReviewParent:
      | { framework: 'react' | 'vue'; canonicalSlug: string; canonicalName: string }
      | undefined;
    if (row.prReviewParentId) {
      const parent = await getRunOfKind(ctx, row.prReviewParentId, 'prReview');
      if (!parent) throwAppError('NOT_FOUND', { resource: 'pr-review-parent' });
      const canonical = await ctx.db.get(parent.designSystemId);
      if (!canonical) {
        throwAppError('NOT_FOUND', { resource: 'design-system', hint: 'canonical-missing' });
      }
      prReviewParent = {
        framework: canonical.framework ?? 'react',
        canonicalSlug: canonical.slug,
        canonicalName: canonical.name,
      };
    }
    const dsFramework =
      prReviewParent?.framework ?? proposed.framework ?? row.frameworkHint ?? 'react';
    const dsName = prReviewParent
      ? `${prReviewParent.canonicalName} (PR preview)`
      : (proposed.name ?? `Imported ${dsFramework} DS`).trim();
    if (!dsName) throwAppError('VALIDATION', { resource: 'design-system-import', hint: 'name-required-to-publish' });
    const baseSlug = prReviewParent
      ? `${prReviewParent.canonicalSlug}-pr-${row.prReviewParentId!.slice(-8)}`
      : slugify(proposed.slug ?? dsName);
    const slug = await findAvailableDsSlug(ctx, row.workspaceId, baseSlug);

    const now = Date.now();
    const dsId = await ctx.db.insert('designSystems', {
      workspaceId: row.workspaceId,
      name: dsName,
      slug,
      framework: dsFramework,
      createdBy: row.userId,
      updatedAt: now,
      // Persist repo identity onto the row (issue #164, decision 8). This is
      // the one moment it's known for free — the import run carries it. Both
      // component-editing halves need it later: the handoff opens a PR against
      // this repo, and the preview build clones it. `kind: 'folder'` rows carry
      // no recoverable path by design, so those degrade to a non-PR destination.
      repoSource: row.repoSource,
      // CI-managed marker so the editor's YAML editor flips read-only
      // (the authoritative source is `statecraft.yaml` in the repo,
      // checked into source control after import). Matches the human
      // CI-publish flow.
      manifestSource: 'ci',
      // Ephemeral marker for PR-review-scoped rows. Hides this row from the
      // editor's DS picker / sync daemon / gallery, and lets
      // `cleanupEphemeralDs` find it for deletion when the parent terminates.
      prReviewRunId: row.prReviewParentId ?? undefined,
      // Sweep discriminator: only PR-review-parented imports are ephemeral.
      isEphemeral: row.prReviewParentId ? true : undefined,
    });
    await writeDesignSystemBody(ctx, dsId, {
      yaml: row.generatedManifest.dsYaml,
      generatedStatecraftYaml: row.generatedManifest.statecraftYaml,
    });
    // Stamp the new row on the run so a retry of this same publish
    // operation hits the idempotent fast-path above instead of minting
    // a second row with a `-2` slug suffix.
    await patchRun(ctx, runId, KIND, {
      finalDesignSystemId: dsId,
      updatedAt: now,
    });
    return { designSystemId: dsId, slug };
  },
});

// Mints a short-lived workspaceApiTokens row scoped `bundle:publish` for
// the run's workspace, returns the plaintext bearer. The worker passes
// the plaintext to `statecraft publish --token`. TTL is 45 min: long
// enough for dub-sized monorepos to install, build, and upload, short
// enough that a leak is bounded.
//
// Service-token gated: the worker must hold a `journey:run` service
// token and be calling against a run currently in `publishing` state,
// rejected otherwise so a compromised worker can't pump out user-
// scoped publish tokens at will.
export const mintPublishTokenForRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.status !== 'publishing') {
      throwAppError('CONFLICT', {
        resource: 'design-system-import',
        hint: 'mint-token-wrong-status',
        message: `Run is in ${row.status} (must be publishing).`,
      });
    }
    if (!row.finalDesignSystemId) {
      throwAppError('PRECONDITION', { resource: 'design-system-import', hint: 'design-system-not-prepared' });
    }

    // Inline the token-minting logic from workspaceApiTokens:create
    // because that mutation requires user-auth (requireMembership), and
    // the worker is service-token-auth'd. Same shape, same scope, same
    // tokenHash format — just a different gate.
    const TOKEN_PREFIX = 'sck_';
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    const plaintext =
      TOKEN_PREFIX +
      btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const buf = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(plaintext),
    );
    const view = new Uint8Array(buf);
    let tokenHash = '';
    for (const b of view) tokenHash += b.toString(16).padStart(2, '0');

    const now = Date.now();
    const tokenId = await ctx.db.insert('workspaceApiTokens', {
      workspaceId: row.workspaceId,
      createdBy: row.userId,
      // Sentinel name so the workspace settings UI can label it clearly. It
      // appears in the user's token list even though they did not create it,
      // which is intended.
      name: `[auto] DS-import publish — run ${runId.slice(-8)}`,
      tokenHash,
      scopes: ['bundle:publish'],
      createdAt: now,
      expiresAt: now + 45 * 60 * 1000,
      // The build runs the repository's code with this token in its
      // environment, so it can publish to this one design system only.
      boundDesignSystemId: row.finalDesignSystemId,
    });
    return { token: plaintext, tokenId };
  },
});

// Worker calls this when the real `statecraft publish` exits with a
// successful payload. The `statecraft` CLI invokes
// `publishLiveManifestViaToken` which creates (or rotates) the
// `designSystems` row + attaches the bundle storage ids, so by the time
// the worker reaches here the DS row already exists. We just need to
// flip the run to `done` + record the linkage + clean up the publish
// token.
export const completePublishRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    designSystemId: v.id('designSystems'),
    tokenIdToRevoke: v.optional(v.id('workspaceApiTokens')),
  },
  handler: async (
    ctx,
    { serviceToken, runId, designSystemId, tokenIdToRevoke },
  ) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Confirm the DS row exists and belongs to this run's workspace before
    // claiming success. A mismatched id here would be a worker bug or a
    // malicious publish rather than a user error.
    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if ('workspaceId' in ds && ds.workspaceId !== row.workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', {
        resource: 'design-system',
        message: 'Design system row does not belong to this run\'s workspace.',
      });
    }
    const priorStaged = row.stagedBundle;
    const now = Date.now();
    await patchRun(ctx, runId, KIND, {
      finalDesignSystemId: designSystemId,
      status: 'done',
      currentPhase: 'published',
      publishingClaimedAtMs: undefined,
      stagedBundle: undefined,
      updatedAt: now,
    });
    if (priorStaged) {
      const keepIds = new Set<Id<'_storage'>>();
      if ('bundleStorageId' in ds && ds.bundleStorageId) keepIds.add(ds.bundleStorageId);
      if ('bundleCssStorageId' in ds && ds.bundleCssStorageId) keepIds.add(ds.bundleCssStorageId);
      if ('bundleAssets' in ds && ds.bundleAssets) {
        for (const a of ds.bundleAssets) keepIds.add(a.storageId);
      }
      await deleteStagedBundleBlobs(ctx, priorStaged, keepIds);
    }
    if (tokenIdToRevoke) {
      const tok = await ctx.db.get(tokenIdToRevoke);
      if (tok && 'revokedAt' in tok && tok.revokedAt === undefined) {
        await ctx.db.patch(tokenIdToRevoke, { revokedAt: now });
      }
    }
    // PR-review path: hand the freshly-built ephemeral DS off to the parent
    // run, which is blocked polling for `dsBuildStatus === 'done'`. We
    // pre-flip the parent to `rendering` here so the worker's next poll sees
    // the override + advanced status atomically; the worker is responsible
    // for actually spawning the journey-import children.
    if (row.prReviewParentId) {
      const parent = await getRunOfKind(ctx, row.prReviewParentId, 'prReview');
      if (parent && parent.status === 'building_ds') {
        await patchRun(ctx, row.prReviewParentId, 'prReview', {
          dsBuildStatus: 'done',
          dsRowOverrideId: designSystemId,
          status: 'rendering',
          currentPhase: 'ds_build_complete',
          updatedAt: now,
        });
      }
    }
    return { ok: true as const };
  },
});

// Worker calls this when the real publish fails. Records the classified
// error so the UI can render a "Try again" affordance, clears the
// claim-lock so retry can succeed, and revokes the publish token.
export const failPublishRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    lastError: v.string(),
    classifiedHint: v.optional(v.string()),
    // A command the failed build offers the user to run, such as the
    // folder's install command.
    setupCommand: v.optional(setupCommandValidator),
    tokenIdToRevoke: v.optional(v.id('workspaceApiTokens')),
    // The attempt this worker claimed. Optional so a worker from before this
    // field existed still gets through.
    attemptId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { serviceToken, runId, lastError, classifiedHint, setupCommand, tokenIdToRevoke, attemptId },
  ) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    // A worker from an earlier publish attempt must not fail the current one.
    // Its minted token is still revoked, since nothing else will.
    if (attemptId !== undefined && row.attemptId !== attemptId) {
      if (tokenIdToRevoke) {
        const tok = await ctx.db.get(tokenIdToRevoke);
        if (tok && 'revokedAt' in tok && tok.revokedAt === undefined) {
          await ctx.db.patch(tokenIdToRevoke, { revokedAt: now });
        }
      }
      return;
    }
    await patchRun(ctx, runId, KIND, {
      status: 'failed',
      currentPhase: 'publish_failed',
      lastError,
      classifiedHint,
      lastErrorCommand: setupCommand,
      publishingClaimedAtMs: undefined,
      updatedAt: now,
    });
    await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
    if (tokenIdToRevoke) {
      const tok = await ctx.db.get(tokenIdToRevoke);
      if (tok && 'revokedAt' in tok && tok.revokedAt === undefined) {
        await ctx.db.patch(tokenIdToRevoke, { revokedAt: now });
      }
    }
    // PR-review path: surface the failure to the parent. This does not
    // transition the parent to `failed` here; that's the worker's job (it's
    // currently polling) so the worker can also schedule its cleanup and
    // finalize the sticky-comment write in one place. Patch `dsBuildStatus`
    // and the bubble-up error; the parent picks it up on its next poll.
    if (row.prReviewParentId) {
      const parent = await getRunOfKind(ctx, row.prReviewParentId, 'prReview');
      if (parent && parent.status === 'building_ds') {
        await patchRun(ctx, row.prReviewParentId, 'prReview', {
          dsBuildStatus: 'failed',
          lastError: `Design system build failed: ${lastError}`,
          updatedAt: now,
        });
      }
    }
    return { ok: true as const };
  },
});

// -----------------------------------------------------------------------------
// Queries — frontend read-side
// -----------------------------------------------------------------------------

export const getById = makeRunGetById(KIND);
export const listForWorkspace = makeRunListForWorkspace(KIND);

/**
 * The import first use should drop you back into, if any.
 *
 * First use keeps its step in the query string (`?run=<id>`), which survives a
 * reload but not a fresh launch of the app: reopening lands on `/`, and the
 * gate sends you to a bare `/start`. Without this you would be asked to import
 * your components while your import was still running.
 *
 * "Resumable" is narrower than "not finished". A run that failed, was cancelled,
 * or whose render check vetoed the bundle must not be resumed onto: first use's
 * Building screen offers no way back to the sources, so a dead run would trap
 * you on a screen whose only exit is the full run page. The notification and the
 * email cover those outcomes. A published run (`done`) cannot reach here,
 * because the workspace then has a design system and the gate never fires.
 *
 * Scoped to the caller's own runs: a teammate's import is not what this person
 * just started, and resuming onto it would be confusing.
 *
 * Degrades to `null` for a non-member rather than throwing. This is a
 * reactively-subscribed query, and a mid-session membership change would
 * otherwise blank the app through the root error boundary (see
 * `membershipRole`).
 */
export const resumableForFirstUse = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId || !(await hasMembership(ctx, workspaceId))) return null;
    const rows = await listWorkspaceRuns(ctx, workspaceId, KIND, 25);

    const row = rows.find((r) => {
      if (r.userId !== userId) return false;
      // PR-review DS builds are infrastructure, not somebody's onboarding.
      if (r.prReviewParentId !== undefined) return false;
      if (r.status === 'failed' || r.status === 'done') return false;
      if (r.status === 'idle') return isDsImportAwaitingReview(r);
      return true;
    });

    return row ? { runId: row._id } : null;
  },
});

export const listTurns = makeRunListTurns(KIND);

// -----------------------------------------------------------------------------
// Worker-facing mutations (service-token gated, scope: journey:run).
// Pattern is identical to journeyImports.ts.
// -----------------------------------------------------------------------------

export const update = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    patch: v.object({
      status: v.optional(
        v.union(
          v.literal('analyzing'),
          v.literal('building'),
          v.literal('idle'),
          v.literal('publishing'),
          v.literal('done'),
          v.literal('failed'),
        ),
      ),
      currentPhase: v.optional(v.string()),
      lastError: v.optional(v.string()),
      classifiedHint: v.optional(v.string()),
      lastErrorCommand: v.optional(setupCommandValidator),
      queuedUserPrompts: v.optional(
        v.array(
          v.object({
            id: v.string(),
            text: v.string(),
            ts: v.number(),
            consumedAt: v.optional(v.number()),
          }),
        ),
      ),
    }),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (patch.status !== undefined) {
      const terminal = row.status === 'done' || row.status === 'failed';
      if (terminal) {
        throwAppError('CONFLICT', {
          resource: 'design-system-import',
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
          resource: 'design-system-import',
          hint: 'cancel-state-transition',
          message: `From cancel_requested, only idle/failed/done are allowed (got ${patch.status}).`,
        });
      }
    }
    const merged: Partial<RunOf<typeof KIND>> = { updatedAt: Date.now() };
    if (patch.status !== undefined) merged.status = patch.status;
    if (patch.currentPhase !== undefined) merged.currentPhase = patch.currentPhase;
    if (patch.lastError !== undefined) merged.lastError = patch.lastError;
    if (patch.classifiedHint !== undefined) merged.classifiedHint = patch.classifiedHint;
    if (patch.lastErrorCommand !== undefined) merged.lastErrorCommand = patch.lastErrorCommand;
    if (patch.queuedUserPrompts !== undefined) {
      merged.queuedUserPrompts = patch.queuedUserPrompts;
    }
    await patchRun(ctx, runId, KIND, merged);
    // The worker's own `fail()` and its `idle` landings both come through here,
    // which makes this the highest-traffic terminal writer on the table. The
    // landing is not classified here: `reconcile` reads the row and decides,
    // including the three-way `idle` split (awaiting-publish / render-check-
    // failed / cancelled). Scheduling on any status write it could care about
    // is cheap; scheduling on every write would not be.
    if (merged.status === 'failed' || merged.status === 'idle') {
      await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
    }
  },
});

// Partial-merge of `proposedConfig`. The worker passes only the fields it has
// new information for; previously-set fields stay put. Lets the agent build
// up the config incrementally without round-tripping the full object.
export const setProposedConfig = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    // Same field set as the `proposedConfig` schema column — shared from
    // ./dsImportConfig so the two can't drift (a missing field here meant
    // monorepo imports' `aliases` / `workspaceBuildCommand` were rejected).
    patch: v.object(proposedConfigFields),
  },
  handler: async (ctx, { serviceToken, runId, patch }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const merged = { ...(row.proposedConfig ?? {}), ...patch };
    await patchRun(ctx, runId, KIND, {
      proposedConfig: merged,
      updatedAt: Date.now(),
    });
  },
});

// Full replacement of `proposedComponents`. The agent emits the entire list
// each time it curates so we don't have to reconcile partial updates.
export const setProposedComponents = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    components: v.array(
      v.object({
        name: v.string(),
        description: v.string(),
        // Longer Markdown usage prose (mirrors the `proposedComponents`
        // schema column in schema.ts).
        usage: v.optional(v.string()),
        included: v.boolean(),
        snippet: v.optional(v.string()),
        category: v.optional(v.string()),
        props: v.optional(
          v.array(
            v.object({
              name: v.string(),
              type: v.union(
                v.literal('string'),
                v.literal('number'),
                v.literal('boolean'),
                v.literal('expression'),
                v.literal('color'),
              ),
              label: v.optional(v.string()),
              defaultValue: v.optional(
                v.union(v.string(), v.number(), v.boolean()),
              ),
              description: v.optional(v.string()),
              options: v.optional(
                v.array(
                  v.object({
                    label: v.string(),
                    value: v.union(v.string(), v.number(), v.boolean()),
                  }),
                ),
              ),
              group: v.optional(
                v.union(
                  v.literal('layout'),
                  v.literal('typography'),
                  v.literal('appearance'),
                  v.literal('content'),
                  v.literal('state'),
                ),
              ),
            }),
          ),
        ),
      }),
    ),
  },
  handler: async (ctx, { serviceToken, runId, components }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    await requireRunOfKind(ctx, runId, KIND);
    await patchRun(ctx, runId, KIND, {
      proposedComponents: components,
      updatedAt: Date.now(),
    });
  },
});

// Worker appends one build-attempt entry. In Phase 1 the worker stubs this
// (synthesises an `ok: true` row); Phase 3 wires the real bundler.
export const recordBuildAttempt = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    attempt: v.object({
      attemptId: v.string(),
      startedAtMs: v.number(),
      completedAtMs: v.optional(v.number()),
      phase: v.union(
        v.literal('install'),
        v.literal('build'),
        v.literal('publish'),
        v.literal('done'),
      ),
      ok: v.boolean(),
      classifiedError: v.optional(v.string()),
      hint: v.optional(v.string()),
      configHash: v.optional(v.string()),
    }),
    // When the attempt succeeded, the worker also captures the config it
    // built against so `finalize` knows what to commit.
    setLastSuccessfulConfig: v.optional(v.boolean()),
  },
  handler: async (ctx, { serviceToken, runId, attempt, setLastSuccessfulConfig }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const existing = row.buildAttempts ?? [];
    const next = existing.concat(attempt);
    const merged: Partial<RunOf<typeof KIND>> = {
      buildAttempts: next,
      updatedAt: Date.now(),
    };
    if (setLastSuccessfulConfig) {
      merged.lastSuccessfulConfig = row.proposedConfig ?? {};
    }
    await patchRun(ctx, runId, KIND, merged);
  },
});

// Worker calls this after the last successful try_build's headless render
// check (mount each included component against the built bundle inside the
// frame wrapper). Full replacement — the worker sends one entry per included
// component, so the row always reflects the latest render check. Written to
// its own column rather than onto `proposedComponents` so it survives the
// agent's full-replacement component edits (the render check runs on a
// different cadence than the agent's catalog edits). Surfaced as per-component
// badges in the idle-review UI.
export const recordComponentRenderStatus = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    statuses: v.array(
      v.object({
        name: v.string(),
        status: v.union(
          v.literal('ok'),
          v.literal('error'),
          v.literal('skipped'),
        ),
        message: v.optional(v.string()),
      }),
    ),
  },
  handler: async (ctx, { serviceToken, runId, statuses }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    await requireRunOfKind(ctx, runId, KIND);
    await patchRun(ctx, runId, KIND, {
      componentRenderStatus: statuses,
      updatedAt: Date.now(),
    });
  },
});

// Phase 4: worker calls this when the agent's `finalize` tool fires. Stages
// the rendered + validated manifest on the run row and lands the run in
// `idle` so the user can review the proposed config + components before
// confirming the publish via `publishToWorkspace`.
//
// The worker decides "the agent is done iterating"; the user decides "yes,
// actually commit this as a DS in my workspace." That gate matters because
// the agent is currently the only judge of correctness. Without a user
// review step, the user only finds out the DS is wrong after it's already
// in their workspace gallery.
//
// Idempotent: if the worker re-claims after a refinement and the agent
// finalize fires again, this overwrites the previous staged manifest with
// the new one. `findDesignSystemId` is left untouched so a later publish
// still creates exactly one DS row.
// Worker calls this right before `markReadyForPublish` to mint presigned upload
// URLs for the clean publish-ready bundle from the last green `try_build`.
// Reuses the same bundle byte limits and max asset count as `designSystems.ts`.
export const generateStagedBundleUploadUrls = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    count: v.number(),
  },
  handler: async (ctx, { serviceToken, runId, count }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.finalDesignSystemId || row.status === 'done') {
      throwAppError('CONFLICT', {
        resource: 'design-system-import',
        hint: 'already-published',
        message: 'This import run has already been published.',
      });
    }
    if (!Number.isInteger(count) || count < 1 || count > BUNDLE_MAX_ASSET_COUNT) {
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        message: `bundle asset count must be between 1 and ${BUNDLE_MAX_ASSET_COUNT}`,
      });
    }
    const urls: string[] = [];
    for (let i = 0; i < count; i += 1) {
      urls.push(await ctx.storage.generateUploadUrl());
    }
    return {
      urls,
      limits: {
        ...bundleByteLimits(),
        maxAssetCount: BUNDLE_MAX_ASSET_COUNT,
      },
    };
  },
});

export const markReadyForPublish = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    // Generated YAML + manifest the agent assembled. Surfaced to the UI's
    // "Download config files" CTA and consumed by `publishToWorkspace` when
    // the user confirms. Server doesn't re-render or re-validate — the
    // worker's Phase 2.5 validator already gated this manifest.
    generatedManifest: v.object({
      statecraftYaml: v.string(),
      dsYaml: v.string(),
    }),
    // Optional clean publish-ready bundle from the last green `try_build`.
    // When present, `publishToWorkspace` can attach it in <1s without running
    // a second full build.
    stagedBundle: v.optional(stagedBundleValidator),
  },
  handler: async (ctx, { serviceToken, runId, generatedManifest, stagedBundle }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    // If the user already published this run, refuse to stage a new
    // manifest — the run is terminal and a refinement would have been
    // rejected at submitRefinement anyway. Drop any freshly uploaded blobs so
    // they don't sit around until the storage sweep.
    if (row.finalDesignSystemId) {
      if (stagedBundle) await deleteStagedBundleBlobs(ctx, stagedBundle);
      return { alreadyPublished: true as const, designSystemId: row.finalDesignSystemId };
    }

    let normalizedStaged: StagedBundleValue | undefined;
    if (stagedBundle) {
      const validated = await validateStagedBundleBlobs(ctx, stagedBundle, () =>
        deleteStagedBundleBlobs(ctx, stagedBundle),
      );
      normalizedStaged = {
        ...stagedBundle,
        assets: validated.multi ? validated.multi.assets : undefined,
        entryPath: validated.multi ? stagedBundle.entryPath : undefined,
        contentHash: validated.multi ? stagedBundle.contentHash : undefined,
      };
    }

    const priorStaged = row.stagedBundle;
    const now = Date.now();
    await patchRun(ctx, runId, KIND, {
      generatedManifest,
      // Always overwrite (or clear when absent) so a refinement that didn't
      // stage a new bundle cannot accidentally publish a stale pre-refinement
      // bundle.
      stagedBundle: normalizedStaged,
      lastSuccessfulConfig: row.proposedConfig ?? {},
      status: 'idle',
      currentPhase: 'awaiting_publish_confirmation',
      updatedAt: now,
    });
    // Patch-before-delete: remove any prior staged blobs after the row points
    // to the new generation so a mid-flight failure can't leave dangling refs.
    if (priorStaged) {
      await deleteStagedBundleBlobs(ctx, priorStaged, collectStagedIds(normalizedStaged));
    }
    // The moment the run stops being worker-owned and starts waiting on a
    // person. Scheduled rather than awaited inline so a mail failure can't roll
    // back the row this notification is about.
    await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
    return { alreadyPublished: false as const };
  },
});

export const appendTurn = makeRunAppendTurn(KIND);
export const drainQueuedPrompts = makeRunDrainQueuedPrompts(KIND);
export const getRunStatus = makeRunGetStatus(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);

// Worker-facing action that resolves the DS-import run's read credential.
// Mirrors `journeyImports.getRepoCredentialForRun` — see that file for the
// return-shape contract and for why the import family stays install-wide.
export const getRepoCredentialForRun = action({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
  },
  handler: async (ctx, { serviceToken, runId }): Promise<RepoCredential | null> => {
    const resolved: {
      userId: Id<'users'>;
      repoRef: RepoRef | null;
    } = await ctx.runQuery(internal.designSystemImports._resolveRunForRepoCredential, {
      serviceToken,
      runId,
    });
    // Read-only (issue #210 Finding 4): DS-import only clones.
    return resolveRepoCredential(ctx, resolved.userId, resolved.repoRef, {
      permissions: { contents: 'read', metadata: 'read' },
      scopeToRepo: false,
    });
  },
});

export const _resolveRunForRepoCredential = internalQuery({
  args: { serviceToken: v.string(), runId: runIdArg },
  handler: async (ctx, { serviceToken, runId }) => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await requireRunOfKind(ctx, runId, KIND);
    return { userId: run.userId, repoRef: toRepoRef(run.repoSource) };
  },
});

// -----------------------------------------------------------------------------
// Dev-only: smoke-test helpers. Bypass user-auth like the journey-import dev
// helpers. Remove (or gate behind admin auth) once the frontend flow is solid.
// -----------------------------------------------------------------------------

export const _devGetStatus = internalQuery({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await getRunOfKind(ctx, runId, KIND);
    if (!row) return null;
    return {
      status: row.status,
      finalDesignSystemId: row.finalDesignSystemId ?? null,
      currentPhase: row.currentPhase ?? null,
      lastError: row.lastError ?? null,
      attemptId: row.attemptId ?? null,
      updatedAt: row.updatedAt,
    };
  },
});

// Admin escape hatch for runs stuck in non-terminal states because the
// worker that was processing them died (OOM, kernel kill, etc.) before
// reaching a terminal write. Force-flips the row to `failed`. Run via:
//   npx backend run --prod designSystemImports:_devForceFailRun \
//     '{"runId":"<id>","reason":"worker OOMed during smoke"}'
// Internal-only — no public-facing equivalent because a stuck row is
// always either a worker bug or a deployment-incident artifact, not a
// normal user-recoverable state.
export const _devForceFailRun = internalMutation({
  args: {
    runId: runIdArg,
    reason: v.string(),
  },
  handler: async (ctx, { runId, reason }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    if (row.status === 'done' || row.status === 'failed') {
      return { alreadyTerminal: true as const, status: row.status };
    }
    await patchRun(ctx, runId, KIND, {
      status: 'failed',
      currentPhase: 'force_failed',
      lastError: reason,
      updatedAt: Date.now(),
    });
    return { alreadyTerminal: false as const };
  },
});

export const _devCreateRun = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    repoSource: v.object({
      kind: v.literal('github'),
      repo: v.string(),
      ref: v.optional(v.string()),
    }),
    frameworkHint: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const runId = await insertRun<typeof KIND>(ctx, {
      kind: KIND,
      workspaceId: args.workspaceId,
      userId: args.userId,
      status: 'queued',
      repoSource: args.repoSource,
      frameworkHint: args.frameworkHint,
      queuedUserPrompts: [],
      createdAt: now,
      updatedAt: now,
    });
    return { runId };
  },
});
