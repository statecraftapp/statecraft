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

// Inlined from backend/designSystems.ts to avoid widening its public surface.
function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// Find an unused slug in the workspace by appending `-2`, `-3`, etc. when taken.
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

// Design-system import agent runs (mirrors `journeyImports.ts`). Server worker
// only; local-repo imports use the CLI. Reuses the `journey:run` service-token
// scope since the same worker process polls both run types.

// -----------------------------------------------------------------------------
// User-facing: create / cancel / refine / queue intervention
// -----------------------------------------------------------------------------

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    // Full HTTPS repository URL, parsed into `repoSource`. Provide this or `repoSource`.
    repoUrl: v.optional(v.object({ url: v.string(), branch: v.optional(v.string()) })),
    repoSource: v.optional(v.object({
      // 'github': shallow-cloned on the worker.
      // 'folder': daemon serves files over the folder relay; only display `label` is stored.
      // 'git': HTTPS host with a stored `gitConnections` credential (`host`/`repoPath`).
      kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
      repo: v.optional(v.string()),
      ref: v.optional(v.string()),
      label: v.optional(v.string()),
      ...gitRepoSourceFields,
    })),
    // Optional framework hint; detected from package.json and file extensions when absent.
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

    if (args.repoSource.kind === 'folder') {
      if (args.repoSource.repo) {
        throwAppError('VALIDATION', {
          resource: 'design-system-import',
          hint: 'folder-repo-forbidden',
        });
      }
    } else if (args.repoSource.kind === 'git') {
      const checked = await assertGitRepoSource(ctx, member.userId, args.repoSource, 'design-system-import');
      // Persist normalized repoPath (strips `.git`) and resolved connectionId.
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

// User-JWT gated. Called by the daemon before dialing the relay for a folder-import
// DS run (at analyze or publish time). Verifies run ownership, stores the secret
// hash, and returns the plaintext secret and relay URL once.
export const authorizeFolderServe = mutation({
  // `localPath`: Local mode only. See `journeyImports.authorizeFolderServe`.
  args: { runId: runIdArg, localPath: v.optional(v.string()) },
  handler: async (ctx, { runId, localPath }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Bind serve grants to the run owner so other workspace members cannot serve files for it.
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.userId !== member.userId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system-import' });
    }
    // `allowFailed: true` so failed folder runs can still be refined or published.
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
    // Dispatch any publish/refinement that arrived before this serve started.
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

// Appends a follow-up user instruction and re-queues an `idle` or `failed` run.
// The worker detects refinement via existing `proposedConfig` / `proposedComponents`.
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
    // Coding-agent runs resume via `wait_for_user` (`agentRuns.ts`) without a worker or folder serve.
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
    if (!folderServedRecently(row, Date.now())) {
      await deferUntilFolderServed(ctx, runId, 'refine');
      return;
    }
    await dispatchRefinement(ctx, runId);
  },
});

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

async function dispatchPublish(ctx: MutationCtx, runId: Id<'runs'>) {
  const now = Date.now();
  await patchRun(ctx, runId, KIND, {
    status: 'publishing',
    currentPhase: 'publishing',
    // Leave `publishingClaimedAtMs` intact; only the worker clears it on terminal
    // transitions so concurrent retries cannot double-claim.
    lastError: undefined,
    classifiedHint: undefined,
    lastErrorCommand: undefined,
    pendingFolderDispatch: undefined,
    updatedAt: now,
  });
}

// Hold publish/refinement dispatch for folder runs until `authorizeFolderServe`
// confirms the folder is being served (or `_expireFolderDispatch` times out).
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

// User-confirmed publish: attaches `stagedBundle` directly when eligible, or
// moves the run to `publishing` for the worker to run `statecraft publish`.
export const publishToWorkspace = mutation({
  args: { runId: runIdArg },
  handler: async (ctx, { runId }) => {
    const row = await requireRunOfKind(ctx, runId, KIND);
    const member = await requireMembership(ctx, row.workspaceId, 'editor');

    // Idempotent on double-click / retry.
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

    // Fast path: attach the pre-built `stagedBundle` directly and mark `done`,
    // skipping a second build and bypassing `folderServedRecently`.
    const fastCheck = canUseStagedBundleForFastPublish(row);
    if (fastCheck.ok && row.stagedBundle) {
      const staged = row.stagedBundle;
      let validated: Awaited<ReturnType<typeof validateStagedBundleBlobs>> | null = null;
      try {
        validated = await validateStagedBundleBlobs(ctx, staged);
      } catch {
        // Fall through to the full worker publish path if staged blobs are invalid.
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
        // Blob ownership transferred to `designSystems`; clear `stagedBundle`.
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

// Pre-creates the `designSystems` placeholder row expected by `statecraft publish`
// (which rotates bundles onto an existing row). Idempotent on retry; stamps
// `manifestSource: 'ci'` so the web editor stays read-only.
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
      // Idempotent retry: refresh YAML and `repoSource` from the run without
      // touching bundle storage IDs (owned by `publishLiveManifestViaToken`).
      const existing = await ctx.db.get(row.finalDesignSystemId);
      if (existing && 'slug' in existing) {
        await ctx.db.patch(row.finalDesignSystemId, {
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
    // PR-review children inherit framework from the parent's canonical DS and
    // get a unique preview slug so the canonical row is untouched.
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
      repoSource: row.repoSource,
      manifestSource: 'ci',
      prReviewRunId: row.prReviewParentId ?? undefined,
      isEphemeral: row.prReviewParentId ? true : undefined,
    });
    await writeDesignSystemBody(ctx, dsId, {
      yaml: row.generatedManifest.dsYaml,
      generatedStatecraftYaml: row.generatedManifest.statecraftYaml,
    });
    // Record on the run so a retry hits the idempotent path above.
    await patchRun(ctx, runId, KIND, {
      finalDesignSystemId: dsId,
      updatedAt: now,
    });
    return { designSystemId: dsId, slug };
  },
});

// Mints a 45-minute `bundle:publish` token bound to `finalDesignSystemId` for
// `statecraft publish --token`. Requires `journey:run` service token and a run
// in `publishing` status.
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

    // Inlined from `workspaceApiTokens:create` (which requires user auth).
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
      name: `[auto] DS-import publish — run ${runId.slice(-8)}`,
      tokenHash,
      scopes: ['bundle:publish'],
      createdAt: now,
      expiresAt: now + 45 * 60 * 1000,
      // Bound to this single DS row because the build runs untrusted repo code with this token.
      boundDesignSystemId: row.finalDesignSystemId,
    });
    return { token: plaintext, tokenId };
  },
});

// Marks the run `done` after `statecraft publish` finishes, cleans up unused
// staged blobs, revokes the publish token, and advances any parent PR-review run.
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
    // Advance parent PR-review run atomically; the worker spawns journey-import children on next poll.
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

// Records a publish failure, clears the claim lock for retries, and revokes the publish token.
export const failPublishRun = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    lastError: v.string(),
    classifiedHint: v.optional(v.string()),
    setupCommand: v.optional(setupCommandValidator),
    tokenIdToRevoke: v.optional(v.id('workspaceApiTokens')),
    // Optional for back-compat with workers predating attemptId.
    attemptId: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { serviceToken, runId, lastError, classifiedHint, setupCommand, tokenIdToRevoke, attemptId },
  ) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    const now = Date.now();
    // Stale attempt: still revoke its token, but do not fail the current attempt.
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
    // Bubble failure to parent PR-review run without transitioning its status;
    // the polling worker handles cleanup and the PR comment in one place.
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
 * Returns the caller's active or awaiting-review DS import run so onboarding
 * resumes across app launches. Excludes terminal runs, PR-review DS builds,
 * and other members' runs. Returns `null` for non-members.
 */
export const resumableForFirstUse = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId || !(await hasMembership(ctx, workspaceId))) return null;
    const rows = await listWorkspaceRuns(ctx, workspaceId, KIND, 25);

    const row = rows.find((r) => {
      if (r.userId !== userId) return false;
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
    // `reconcile` classifies the landing (including awaiting-publish vs
    // render-check-failed vs cancelled on `idle`). Only schedule on status transitions it handles.
    if (merged.status === 'failed' || merged.status === 'idle') {
      await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
    }
  },
});

// Partial-merge of `proposedConfig`; omitted fields keep their existing values.
export const setProposedConfig = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    // Shared with the `proposedConfig` schema column in `./dsImportConfig`.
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

// Full replacement of `proposedComponents`.
export const setProposedComponents = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    components: v.array(
      v.object({
        name: v.string(),
        description: v.string(),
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
    // Captures `proposedConfig` as `lastSuccessfulConfig` when the attempt succeeded.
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

// Full replacement of headless render-check results per included component.
// Stored separately from `proposedComponents` so full-replacement component
// edits do not wipe render statuses.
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

// Stages the finalized manifest (and optional pre-built bundle) on the run row
// and moves it to `idle` for user confirmation via `publishToWorkspace`.
export const markReadyForPublish = mutation({
  args: {
    serviceToken: v.string(),
    runId: runIdArg,
    // Generated YAML + manifest already validated by the worker.
    generatedManifest: v.object({
      statecraftYaml: v.string(),
      dsYaml: v.string(),
    }),
    // Optional bundle from the last green `try_build` for fast-path publishing.
    stagedBundle: v.optional(stagedBundleValidator),
  },
  handler: async (ctx, { serviceToken, runId, generatedManifest, stagedBundle }) => {
    await requireRunToken(ctx, serviceToken, runId, 'journey:run');
    const row = await requireRunOfKind(ctx, runId, KIND);
    // Already published (terminal): drop freshly uploaded blobs instead of staging.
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
      // Always overwrite or clear so a refinement without a new bundle cannot
      // publish a stale pre-refinement bundle.
      stagedBundle: normalizedStaged,
      lastSuccessfulConfig: row.proposedConfig ?? {},
      status: 'idle',
      currentPhase: 'awaiting_publish_confirmation',
      updatedAt: now,
    });
    // Patch before deleting prior blobs so a mid-flight failure leaves no dangling refs.
    if (priorStaged) {
      await deleteStagedBundleBlobs(ctx, priorStaged, collectStagedIds(normalizedStaged));
    }
    // Scheduled out-of-band so a notification failure cannot roll back the row update.
    await ctx.scheduler.runAfter(0, internal.dsImportNotify.reconcile, { runId });
    return { alreadyPublished: false as const };
  },
});

export const appendTurn = makeRunAppendTurn(KIND);
export const drainQueuedPrompts = makeRunDrainQueuedPrompts(KIND);
export const getRunStatus = makeRunGetStatus(KIND);
export const getTurnsForRun = makeRunGetTurns(KIND);

// Resolves the read credential for a DS-import run (same contract as
// `journeyImports.getRepoCredentialForRun`).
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
    // Read-only: DS-import only clones.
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

// Internal escape hatch for runs stuck in non-terminal states after a worker
// crash. Force-flips the row to `failed`; not callable from browser clients.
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
