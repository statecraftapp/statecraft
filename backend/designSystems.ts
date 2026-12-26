import { v } from '../server/runtime/values';
import { bundlePeerUrls } from './lib/bundlePeers';
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server';
import {
  hasMembership,
  membershipRole,
  requireMembership,
  requireMembershipForUser,
} from './workspaces';
import { peekBearerToken, requirePublishToken } from './workspaceApiTokens';
import { deleteProjectCascade } from './projects';
import { deleteMemberBuildFailures } from './lib/memberBuildFailures';
import { throwAppError } from './lib/appErrors';
import { cleanBuildError, cleanStatus, sharedBuildFailure } from './lib/buildFailure';
import { internal } from './_generated/api';
import { parseOwnerRepo } from './lib/outboundRun';
import { checkGitRepoSource } from './lib/gitCredential';
import { gitRepoSourceFields } from './repoSourceFields';
import { deleteShotsFor } from './designSystemShots';
import {
  deleteDesignSystemBody,
  readDesignSystemBodies,
  readDesignSystemBody,
  writeDesignSystemBody,
} from './lib/designSystemBodies';
import { deletePreviewRowsFor } from './lib/pendingEdits';
import { findBySlug, slugify } from './lib/designSystemNaming';
import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { auth } from './auth';
import {
  DEV_SERVER_SHAPE,
  cleanDevServer,
  devServerNoticeFor,
  isRunningDevServer,
  orderDevServers,
} from './lib/devServerAccess';
import { queueRepoUpdate, repoUpdatesEnabled } from './lib/repoUpdate';
import { repoSourceFromUrl } from './lib/repoUrl';
import { checkoutRelativePath } from './lib/prReviewChildSource';
import {
  BUNDLE_MAX_ASSET_COUNT,
  bundleByteLimits,
  capMb,
  isLocalMode,
  overCap,
} from './lib/operatorLimits';
import { isLive } from './lib/liveProject';
import { NOT_LIVE_SOURCE, SENT_MANIFEST_NOT_LIVE, yamlIsLiveSource } from './lib/liveSource';

// Inverse of `slugify` for the cosmetic "display name" we stamp on a
// CI-bootstrapped row when the manifest omits a top-level `name:`. Engineers
// can rename the DS in the editor at any time; this just keeps the picker
// from showing a literal "acme-ui" until they do.
function humaniseSlug(slug: string): string {
  const out = slug
    .split('-')
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
  return out || slug;
}

// Bundle blob caps come from `bundleByteLimits()`. A team server's operator
// sets them, with defaults of 30 MB of JS, 16 MB of CSS and 40 MB for all the
// files of a code-split bundle together. Local mode has no byte caps. The
// daemon reads the same caps through `bundleLimits` below before it uploads.
//
// The file-count cap, `BUNDLE_MAX_ASSET_COUNT`, is fixed in every mode. It
// stops a build minting thousands of upload URLs and storage blobs, and keeps
// the asset list (about 140 bytes per file) under Backend's 1 MB document limit.

/**
 * The bundle caps this server applies, so the daemon can refuse an oversized
 * bundle before it uploads it. Public and unauthenticated: CI publishes with a
 * workspace token, and the caps are not secret. A `null` byte cap is no cap.
 * `localMode` tells the daemon to leave network advice out of its errors.
 */
export const bundleLimits = query({
  args: {},
  handler: async () => ({
    ...bundleByteLimits(),
    maxAssetCount: BUNDLE_MAX_ASSET_COUNT,
    localMode: isLocalMode(),
  }),
});

// Optional multi-asset publish args, shared by `publishLiveBundle` (desktop)
// and `publishLiveManifestViaToken` (CI). Absent on single-file publishes,
// which keep rotating just `bundleStorageId` (+ optional CSS).
/** The exports that come from an installed npm package (`schema.ts`). */
const packageExportsArg = v.optional(v.array(v.object({ name: v.string(), package: v.string() })));

const multiAssetPublishArgs = {
  bundleAssets: v.optional(
    v.array(
      v.object({
        path: v.string(),
        storageId: v.id('_storage'),
        contentType: v.string(),
        size: v.number(),
      }),
    ),
  ),
  bundleEntryPath: v.optional(v.string()),
  bundleContentHash: v.optional(v.string()),
};

type BundleAssetInput = {
  path: string;
  storageId: Id<'_storage'>;
  contentType: string;
  size: number;
};

/**
 * Validate a multi-asset (code-split / Web Worker) bundle upload, shared by the
 * desktop + CI publish mutations. Confirms every asset blob exists (deriving
 * size from storage metadata so a client can't under-report usage), enforces
 * the total-size cap, and checks the entry blob matches `bundleStorageId`.
 * Returns the rebuilt manifest + total bytes, or `null` for the single-file
 * path (`bundleAssets` absent). Runs inside the caller's `cleanupNew()` error
 * boundary so any failure drops the freshly uploaded blobs.
 */
async function validateMultiAssetUpload(
  ctx: MutationCtx,
  params: {
    bundleStorageId: Id<'_storage'>;
    bundleAssets?: BundleAssetInput[];
    bundleEntryPath?: string;
    bundleContentHash?: string;
  },
): Promise<{ assets: BundleAssetInput[]; totalBytes: number } | null> {
  const { bundleStorageId, bundleAssets, bundleEntryPath, bundleContentHash } =
    params;
  if (bundleAssets === undefined) return null;
  if (
    bundleAssets.length < 1 ||
    bundleAssets.length > BUNDLE_MAX_ASSET_COUNT ||
    !bundleEntryPath ||
    !bundleContentHash
  ) {
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      message: `multi-asset bundle requires 1..${BUNDLE_MAX_ASSET_COUNT} assets plus bundleEntryPath + bundleContentHash`,
    });
  }
  const assets: BundleAssetInput[] = [];
  let totalBytes = 0;
  for (const a of bundleAssets) {
    const meta = await ctx.storage.getMetadata(a.storageId);
    if (!meta) {
      throwAppError('NOT_FOUND', { resource: 'bundle-asset-upload' });
    }
    totalBytes += meta.size;
    assets.push({
      path: a.path,
      storageId: a.storageId,
      contentType: a.contentType,
      size: meta.size,
    });
  }
  const totalCap = bundleByteLimits().totalMaxBytes;
  if (overCap(totalBytes, totalCap)) {
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      hint: 'total-too-large',
      message: `Bundle too large — exceeds ${capMb(totalCap)} MB total limit`,
    });
  }
  const entry = assets.find((a) => a.path === bundleEntryPath);
  if (!entry || entry.storageId !== bundleStorageId) {
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      message: 'multi-asset entry path missing or does not match bundleStorageId',
    });
  }
  return { assets, totalBytes };
}

type PublishActor =
  | { kind: 'desktop'; userId: Id<'users'>; workspaceId: Id<'workspaces'>; secrets: readonly string[] }
  | { kind: 'ci'; userId: Id<'users'>; workspaceId: Id<'workspaces'>; tokenId: Id<'workspaceApiTokens'>; secrets: readonly string[] };

type WorkspaceAuth =
  | { kind: 'desktop'; workspaceId: Id<'workspaces'> }
  | { kind: 'ci'; token: string };

type DesignSystemAuth =
  | { kind: 'desktop' }
  | { kind: 'ci'; token: string };

async function resolveWorkspaceActor(
  ctx: MutationCtx,
  authInput: WorkspaceAuth,
): Promise<PublishActor> {
  if (authInput.kind === 'ci') {
    const resolved = await requirePublishToken(ctx, authInput.token);
    await requireMembershipForUser(ctx, resolved.workspaceId, resolved.userId, 'editor');
    return {
      kind: 'ci',
      userId: resolved.userId,
      workspaceId: resolved.workspaceId,
      tokenId: resolved.tokenId,
      secrets: [authInput.token],
    };
  }
  const member = await requireMembership(ctx, authInput.workspaceId, 'editor');
  return {
    kind: 'desktop',
    userId: member.userId,
    workspaceId: authInput.workspaceId,
    secrets: [],
  };
}

async function resolveDesignSystemActor(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  authInput: DesignSystemAuth,
  opts: { allowMissing: true },
): Promise<{ row: Doc<'designSystems'>; actor: PublishActor } | null>;
async function resolveDesignSystemActor(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  authInput: DesignSystemAuth,
  opts?: { allowMissing?: false },
): Promise<{ row: Doc<'designSystems'>; actor: PublishActor }>;
async function resolveDesignSystemActor(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  authInput: DesignSystemAuth,
  opts?: { allowMissing?: boolean },
): Promise<{ row: Doc<'designSystems'>; actor: PublishActor } | null> {
  if (authInput.kind === 'ci') {
    const resolved = await requirePublishToken(ctx, authInput.token, designSystemId);
    const row = await ctx.db.get(designSystemId);
    if (!row) {
      if (opts?.allowMissing) return null;
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }
    if (row.workspaceId !== resolved.workspaceId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }
    await requireMembershipForUser(ctx, row.workspaceId, resolved.userId, 'editor');
    return {
      row,
      actor: {
        kind: 'ci',
        userId: resolved.userId,
        workspaceId: resolved.workspaceId,
        tokenId: resolved.tokenId,
        secrets: [authInput.token],
      },
    };
  }

  const row = await ctx.db.get(designSystemId);
  if (!row) {
    if (opts?.allowMissing) return null;
    throwAppError('NOT_FOUND', { resource: 'design-system' });
  }
  const member = await requireMembership(ctx, row.workspaceId, 'editor');
  return {
    row,
    actor: {
      kind: 'desktop',
      userId: member.userId,
      workspaceId: row.workspaceId,
      secrets: [],
    },
  };
}

async function deleteStorageBlobs(
  ctx: MutationCtx,
  ids: Iterable<Id<'_storage'> | undefined>,
): Promise<void> {
  const seen = new Set<Id<'_storage'>>();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    try {
      await ctx.storage.delete(id);
    } catch {
      // Already gone, ignore.
    }
  }
}

async function validateBundleBlobs(
  ctx: MutationCtx,
  bundleStorageId: Id<'_storage'>,
  bundleCssStorageId: Id<'_storage'> | undefined,
): Promise<{ jsBytes: number; cssBytes: number | undefined }> {
  const limits = bundleByteLimits();
  const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
  if (!jsMeta) {
    throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
  }
  if (overCap(jsMeta.size, limits.jsMaxBytes)) {
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      hint: 'js-too-large',
      message: `Bundle too large — exceeds ${capMb(limits.jsMaxBytes)} MB limit`,
    });
  }
  let cssBytes: number | undefined;
  if (bundleCssStorageId) {
    const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
    if (!cssMeta) {
      throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
    }
    if (overCap(cssMeta.size, limits.cssMaxBytes)) {
      throwAppError('VALIDATION', {
        resource: 'bundle-css-upload',
        hint: 'css-too-large',
        message: `Bundle CSS too large — exceeds ${capMb(limits.cssMaxBytes)} MB limit`,
      });
    }
    cssBytes = cssMeta.size;
  }
  return { jsBytes: jsMeta.size, cssBytes };
}

// Both bundle blobs carry the JSDoc-style placeholder strings in the YAML the
// importer produces (`bundle:<placeholder>` / `bundle-css:<placeholder>`). The
// server rewrites them to the real storage ids after validating the uploads,
// so a hostile client can't forge the association between a yaml and blobs
// that belong to someone else's workspace.
const BUNDLE_JS_PLACEHOLDER = 'bundle:<placeholder>';
const BUNDLE_CSS_PLACEHOLDER = 'bundle-css:<placeholder>';

/**
 * Strip any `- bundle-css:<placeholder>` list item from the YAML. Called
 * when the bundle pipeline produced no CSS (pure CSS-in-JS designs,
 * styled-components / Emotion with no stylesheet imports in view). The
 * YAML builder emits the placeholder optimistically because it can't
 * know in advance whether Vite will emit a `bundle.css`; this cleanup
 * runs server-side so orphan placeholders never reach the resolver.
 */
function stripCssPlaceholder(yaml: string): string {
  return yaml
    .split('\n')
    .filter((line) => !line.trim().endsWith(BUNDLE_CSS_PLACEHOLDER))
    .join('\n');
}

/**
 * Everything about a design system apart from its YAML bodies. Shared by
 * `listSlimForWorkspace` (which returns exactly this) and `listForWorkspace`
 * (which adds the bodies on top for the daemon).
 */
function slimRow(
  r: Doc<'designSystems'>,
  viewerFailure: Doc<'memberBuildFailures'> | null,
  now: number,
  personalDevServers: Array<Doc<'personalDevServers'>['devServer']> = [],
  hostingOn = true,
) {
  const runningPersonal = personalDevServers.filter(isRunningDevServer);
  const personalDevServerStartedAtMs =
    runningPersonal.length > 0
      ? Math.max(...runningPersonal.map((d) => d.startedAtMs))
      : undefined;
  return {
    _id: r._id,
    _creationTime: r._creationTime,
    workspaceId: r.workspaceId,
    name: r.name,
    slug: r.slug,
    updatedAt: r.updatedAt,
    // These change when a running dev server starts or stops, so the editor
    // re-sends the design system to the canvas. The first is the team
    // server's, the second the caller's own desktop app's.
    devServerStartedAtMs:
      hostingOn && isRunningDevServer(r.devServer) ? r.devServer!.startedAtMs : undefined,
    personalDevServerStartedAtMs,
    // Startup failure or live warnings from the dev server, for the settings page.
    devServerNotice: devServerNoticeFor(personalDevServers, r.devServer, hostingOn),
    // Shown on the settings page next to "Update from repo".
    repoUpdate: r.repoUpdate,
    repoSourceFromManifest: r.repoSourceFromManifest ?? false,
    builtinKey: r.builtinKey,
    // Provenance for the new-project DS picker: distinguishes installed
    // gallery clones from user imports of the same name.
    installedFromBuiltinKey: r.installedFromBuiltinKey,
    status: r.status && cleanStatus(r.status),
    // The failed build the YAML and design system pages show to the caller,
    // or null. Only the title and time: the detail is on the "On this Mac"
    // row of the computer that ran the build. See `sharedBuildFailure`.
    buildFailure: sharedBuildFailure(r, viewerFailure, now),
    framework: r.framework ?? 'react',
    // Editor reads these to decide whether to flip read-only and render
    // the "Managed in <repo>/statecraft.yaml" banner.
    publishedBundle: r.publishedBundle,
    manifestSource: r.manifestSource,
    bundleExports: r.bundleExports,
    packageExports: r.packageExports,
    // PR-review preview marker, set when this row is an ephemeral DS
    // minted by `_mintEphemeralPublishTokenFromHttp` and claimed by a
    // prReviewRuns row. Picker UIs hide rows where this is set; the
    // editor's adapter resolution uses them to render preview projects.
    prReviewRunId: r.prReviewRunId,
    // Component-editing preview marker for the editor's Live ⇄ Preview toggle.
    previewOfDesignSystemId: r.previewOfDesignSystemId,
    // Components covered by this preview bundle (so comments can record them without a second query).
    previewCoveredComponents: r.previewCoveredComponents,
    // Repo coordinates (kept as the full object so folder labels show in confirmations; never carries a path).
    repoSource: r.repoSource,
  };
}

/** The caller's own failed builds, by design system. */
async function memberFailuresFor(ctx: QueryCtx, userId: Id<'users'> | null) {
  const out = new Map<Id<'designSystems'>, Doc<'memberBuildFailures'>>();
  if (!userId) return out;
  const rows = await ctx.db
    .query('memberBuildFailures')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .collect();
  for (const f of rows) out.set(f.designSystemId, f);
  return out;
}

/**
 * `row` with its `status` and `lastBuild` text cleaned. Text is cleaned when
 * it is written. This also cleans rows written before that, until
 * `_cleanStoredBuildText` has run on the deployment. The list queries clean
 * `status` the same way.
 */
function withCleanBuildText<T extends Pick<Doc<'designSystems'>, 'status' | 'lastBuild'>>(row: T): T {
  return {
    ...row,
    ...(row.status ? { status: cleanStatus(row.status) } : {}),
    ...(row.lastBuild?.error
      ? { lastBuild: { ...row.lastBuild, error: cleanBuildError(row.lastBuild.error) } }
      : {}),
  };
}

// Both list queries include PR-review ephemerals so `DesignSystemContext` can
// resolve preview projects (picker UIs filter ephemerals client-side).
// - `listForWorkspace` joins YAML bodies from `designSystemBodies` (required by
//   shipped daemon/CLI binaries whose `DesignSystemRow.yaml` has no serde default).
// - `listSlimForWorkspace` omits bodies for the editor's reactive subscription;
//   surfaces needing YAML fetch only the required IDs via `getBodiesByIds`.

export const listSlimForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    // Degrade to empty rather than throwing for non-members, so a mid-session
    // membership change doesn't surface as Bugsink noise. The route gate
    // already renders <NoWorkspaceAccess />. See `hasMembership`.
    if (!(await hasMembership(ctx, workspaceId))) return [];
    const rows = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    const userId = await auth.getUserId(ctx);
    const personal = userId
      ? await ctx.db
          .query('personalDevServers')
          .withIndex('by_user', (q) => q.eq('userId', userId))
          .collect()
      : [];
    const personalByDs = new Map<Id<'designSystems'>, Array<Doc<'personalDevServers'>['devServer']>>();
    for (const p of personal) {
      const list = personalByDs.get(p.designSystemId) ?? [];
      list.push(p.devServer);
      personalByDs.set(p.designSystemId, list);
    }
    const failures = await memberFailuresFor(ctx, userId);
    const hostingOn = repoUpdatesEnabled();
    const now = Date.now();
    return rows.map((r) =>
      slimRow(r, failures.get(r._id) ?? null, now, personalByDs.get(r._id) ?? [], hostingOn),
    );
  },
});

export const listForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    if (!(await hasMembership(ctx, workspaceId))) return [];
    const rows = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
      .collect();
    const bodies = await readDesignSystemBodies(ctx, rows);
    const userId = await auth.getUserId(ctx);
    const personal = userId
      ? await ctx.db
          .query('personalDevServers')
          .withIndex('by_user', (q) => q.eq('userId', userId))
          .collect()
      : [];
    const personalByDs = new Map<Id<'designSystems'>, Array<Doc<'personalDevServers'>['devServer']>>();
    for (const p of personal) {
      const list = personalByDs.get(p.designSystemId) ?? [];
      list.push(p.devServer);
      personalByDs.set(p.designSystemId, list);
    }
    const failures = await memberFailuresFor(ctx, userId);
    const hostingOn = repoUpdatesEnabled();
    const now = Date.now();
    return rows.map((r) => ({
      ...slimRow(r, failures.get(r._id) ?? null, now, personalByDs.get(r._id) ?? [], hostingOn),
      yaml: bodies.get(r._id)!.yaml,
      // Full unstripped statecraft.yaml. The YAML view renders this for
      // CI/desktop-managed rows so users see (and can copy) the same shape
      // their repo has. Absent until the next publish for legacy rows; the
      // editor falls back to `yaml`.
      manifestYaml: bodies.get(r._id)!.manifestYaml,
      // Present only on agent-imported rows. Editor reads it to surface a
      // "Download config files (.zip)" button.
      generatedStatecraftYaml: bodies.get(r._id)!.generatedStatecraftYaml,
    }));
  },
});

/**
 * Lightweight meta listing for the sync daemon: returns just the
 * identity + updatedAt of each row in the workspace, without the full
 * `yaml` body. The daemon polls this cheaply, diffs `updatedAt` against
 * its local state, and then calls `getYamlByIds` only for rows that
 * changed. This keeps idle polls near-zero bandwidth instead
 * of re-downloading every yaml body every tick.
 */
export const listMetaForWorkspace = query({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId);
    const rows = (
      await ctx.db
        .query('designSystems')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
        .collect()
    ).filter((r) => r.prReviewRunId === undefined);
    return rows.map((r) => ({
      _id: r._id,
      slug: r.slug,
      updatedAt: r.updatedAt,
      builtinKey: r.builtinKey,
      status: r.status && cleanStatus(r.status),
      publishedBundle: r.publishedBundle,
      framework: r.framework ?? 'react',
      manifestSource: r.manifestSource,
    }));
  },
});

/**
 * A design system as the sync daemon reads it from `getYamlByIds`.
 * `packageExports` is here because a live build compares its own record of
 * npm components with it. Without it, every build would differ and publish
 * again.
 */
export function daemonRow(row: Doc<'designSystems'>, yaml: string) {
  return {
    _id: row._id,
    workspaceId: row.workspaceId,
    name: row.name,
    slug: row.slug,
    yaml,
    updatedAt: row.updatedAt,
    builtinKey: row.builtinKey,
    status: row.status && cleanStatus(row.status),
    publishedBundle: row.publishedBundle,
    framework: row.framework ?? 'react',
    // Sync engine writes these alongside <slug>.yaml so coding agents
    // authoring `scope:` have a copy-from list of bundle exports.
    bundleExports: row.bundleExports,
    packageExports: row.packageExports,
    manifestSource: row.manifestSource,
  };
}

/**
 * Batched body fetch for the sync daemon: returns full rows for a set
 * of design-system ids, with per-workspace membership enforcement. Paired
 * with `listMetaForWorkspace` to move from "full list every poll" to
 * "full list once, then only deltas".
 */
export const getYamlByIds = query({
  args: { ids: v.array(v.id('designSystems')) },
  handler: async (ctx, { ids }) => {
    const results = [];
    const checkedWorkspaces = new Set<string>();
    for (const id of ids) {
      const row = await ctx.db.get(id);
      if (!row) continue;
      // Ephemeral PR-review DS rows are invisible to the sync daemon. They
      // exist only inside one PR-review run's render path and must not land
      // in the user's `_design-systems/` folder.
      if (row.prReviewRunId !== undefined) continue;
      if (!checkedWorkspaces.has(row.workspaceId)) {
        await requireMembership(ctx, row.workspaceId);
        checkedWorkspaces.add(row.workspaceId);
      }
      results.push(daemonRow(row, (await readDesignSystemBody(ctx, row)).yaml));
    }
    return results;
  },
});

/**
 * Batched YAML body fetch for the editor (companion to `listSlimForWorkspace`),
 * enforcing membership per distinct workspace. Kept separate from the daemon's
 * `getYamlByIds` (which omits `manifestYaml` and skips ephemerals per the
 * shipped-binary contract).
 */
export const getBodiesByIds = query({
  args: { ids: v.array(v.id('designSystems')) },
  handler: async (ctx, { ids }) => {
    const checkedWorkspaces = new Set<string>();
    const results = [];
    for (const id of ids) {
      const row = await ctx.db.get(id);
      if (!row) continue;
      if (!checkedWorkspaces.has(row.workspaceId)) {
        await requireMembership(ctx, row.workspaceId);
        checkedWorkspaces.add(row.workspaceId);
      }
      const body = await readDesignSystemBody(ctx, row);
      results.push({
        _id: row._id,
        yaml: body.yaml,
        manifestYaml: body.manifestYaml,
        generatedStatecraftYaml: body.generatedStatecraftYaml,
      });
    }
    return results;
  },
});

export const get = query({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return null;
    await requireMembership(ctx, row.workspaceId);
    return withCleanBuildText(row);
  },
});

export const getBySlug = query({
  args: { workspaceId: v.id('workspaces'), slug: v.string() },
  handler: async (ctx, { workspaceId, slug }) => {
    await requireMembership(ctx, workspaceId);
    const row = await findBySlug(ctx, workspaceId, slug);
    return row ? withCleanBuildText(row) : row;
  },
});

/**
 * Attach or update `repoSource` on an existing design system so component
 * editing can locate its source. Does not re-read the catalog. `kind: 'folder'`
 * stores a display label only (the local path lives in `folder-sources.json`
 * via the daemon's `bind_design_system_folder`).
 */
export const connectRepoSource = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    source: v.union(
      v.object({ kind: v.literal('github'), repo: v.string(), ref: v.optional(v.string()) }),
      // Any connected non-GitHub HTTPS host (GitLab, Gitea, etc.).
      v.object({
        kind: v.literal('git'),
        host: v.string(),
        repoPath: v.string(),
        connectionId: v.optional(v.id('gitConnections')),
        ref: v.optional(v.string()),
      }),
      v.object({ kind: v.literal('folder'), label: v.string() }),
      // A repository's full https address, as typed. Parsed into the
      // `github` or `git` form above.
      v.object({ kind: v.literal('url'), url: v.string(), ref: v.optional(v.string()) }),
    ),
  },
  handler: async (ctx, { workspaceId, designSystemId, source: given }) => {
    const source =
      given.kind === 'url'
        ? (() => {
            const parsed = repoSourceFromUrl({ url: given.url, branch: given.ref }, 'connect');
            return parsed.kind === 'github'
              ? { kind: 'github' as const, repo: parsed.repo!, ref: parsed.ref }
              : { kind: 'git' as const, host: parsed.host!, repoPath: parsed.repoPath!, ref: parsed.ref };
          })()
        : given;
    const member = await requireMembership(ctx, workspaceId, 'editor');

    const ds = await ctx.db.get(designSystemId);
    if (!ds) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds!.workspaceId !== workspaceId) {
      throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    // A built-in's components live in Statecraft rather than in any repo, so
    // connecting one could only produce a handoff that edits files nobody owns.
    if (ds!.builtinKey) {
      throwAppError('PRECONDITION', {
        resource: 'design-system',
        hint: 'builtin-not-connectable',
        message: `"${ds!.name}" is a built-in design system — its components live in Statecraft, not in a repo.`,
      });
    }

    if (ds!.repoSourceFromManifest) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'repo-set-in-manifest',
        message: 'The repository is set in statecraft.yaml. To change it, edit that file and publish.',
      });
    }

    if (source.kind === 'github') {
      const spec = source.repo.trim();
      const parsed = parseOwnerRepo(spec);
      if (!parsed) {
        throwAppError('VALIDATION', {
          resource: 'design-system',
          hint: 'bad-repo-spec',
          message: 'Enter the repository as owner/name — for example statecraftapp/statecraft.',
        });
      }
      // No GitHub App or token needed: a public repository is fetched without
      // one. A private one fails the update that connecting starts, and the
      // settings page shows why. Sending work back asks for access when needed.
      await ctx.db.patch(designSystemId, {
        repoSource: { kind: 'github', repo: spec, ref: source.ref?.trim() || undefined },
        updatedAt: Date.now(),
      });
      // The team server fetches the repo, publishes it and starts its dev
      // server, so frames use the repo's own code from the start.
      await queueRepoUpdate(ctx, designSystemId, member.userId);
      return { kind: 'github' as const, repo: spec };
    }

    if (source.kind === 'git') {
      // A stored credential is used when there is one. Without one the
      // repository is fetched anonymously, as on the github arm.
      const resolved = await checkGitRepoSource(ctx, member.userId, source, 'design-system');
      await ctx.db.patch(designSystemId, {
        repoSource: {
          kind: 'git',
          host: resolved.host,
          repoPath: resolved.repoPath,
          gitProvider: resolved.gitProvider,
          connectionId: resolved.connectionId,
          ref: source.ref?.trim() || undefined,
        },
        updatedAt: Date.now(),
      });
      await queueRepoUpdate(ctx, designSystemId, member.userId);
      return { kind: 'git' as const, host: resolved.host, repoPath: resolved.repoPath };
    }

    const label = source.label.trim();
    if (!label) {
      throwAppError('VALIDATION', { resource: 'design-system', hint: 'folder-label-empty' });
    }
    await ctx.db.patch(designSystemId, {
      repoSource: { kind: 'folder', label: label.slice(0, 120) },
      repoUpdate: undefined,
      devServer: undefined,
      updatedAt: Date.now(),
    });
    return { kind: 'folder' as const, label };
  },
});

/**
 * Remove a design system's repository or folder. The team server then stops
 * its dev server and deletes its copy (see `planHosting`), and frames go back
 * to the published bundle. A repository set in statecraft.yaml is removed
 * there instead, because the next publish would set it again.
 */
export const removeRepoSource = mutation({
  args: { workspaceId: v.id('workspaces'), designSystemId: v.id('designSystems') },
  handler: async (ctx, { workspaceId, designSystemId }) => {
    await requireMembership(ctx, workspaceId, 'editor');
    const ds = await ctx.db.get(designSystemId);
    if (!ds) return throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (ds.workspaceId !== workspaceId) {
      return throwAppError('FORBIDDEN_MEMBERSHIP', { resource: 'design-system' });
    }
    if (ds.repoSourceFromManifest) {
      return throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'repo-set-in-manifest',
        message: 'The repository is set in statecraft.yaml. Delete the repo: block from that file and publish, then remove it here.',
      });
    }
    await ctx.db.patch(designSystemId, {
      repoSource: undefined,
      repoUpdate: undefined,
      devServer: undefined,
      updatedAt: Date.now(),
    });
  },
});

export const create = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    name: v.string(),
    yaml: v.string(),
    // Repo coordinates (passed by the daemon on live registrations).
    // `kind: 'folder'` stores a display label only; the local path stays in
    // `folder-sources.json`.
    repoSource: v.optional(
      v.object({
        kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
        repo: v.optional(v.string()),
        ref: v.optional(v.string()),
        ...gitRepoSourceFields,
        label: v.optional(v.string()),
      }),
    ),
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    // Optional explicit slug (honored by `init-live --slug` so local registry
    // and Backend row stay in sync); re-slugified server-side.
    slug: v.optional(v.string()),
  },
  handler: async (ctx, { workspaceId, name, yaml, framework, slug: providedSlug, repoSource }) => {
    const member = await requireMembership(ctx, workspaceId, 'editor');
    const trimmed = name.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-empty' });
    const slug = slugify(providedSlug?.trim() || trimmed);
    if (!slug) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-no-alphanum' });
    const collision = await findBySlug(ctx, workspaceId, slug);
    if (collision) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'name-collision',
        message: `A design system named "${collision.name}" already exists in this workspace`,
      });
    }
    const _id = await ctx.db.insert('designSystems', {
      workspaceId,
      name: trimmed,
      slug,
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework: framework ?? 'react',
      repoSource,
    });
    await writeDesignSystemBody(ctx, _id, { yaml });
    return { _id, slug };
  },
});

export const update = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    name: v.optional(v.string()),
    yaml: v.optional(v.string()),
  },
  handler: async (ctx, { designSystemId, name, yaml }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    await requireMembership(ctx, row.workspaceId, 'editor');
    const patch: { name?: string; slug?: string; yaml?: string; updatedAt: number } = {
      updatedAt: Date.now(),
    };
    if (name !== undefined) {
      const trimmed = name.trim();
      if (!trimmed) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-empty' });
      if (trimmed !== row.name) {
        if (row.builtinKey) {
          throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-rename' });
        }
        const newSlug = slugify(trimmed);
        if (!newSlug) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-no-alphanum' });
        if (newSlug !== row.slug) {
          const collision = await findBySlug(ctx, row.workspaceId, newSlug);
          if (collision && collision._id !== row._id) {
            throwAppError('CONFLICT', {
              resource: 'design-system',
              hint: 'name-collision',
              message: `A design system named "${collision.name}" already exists in this workspace`,
            });
          }
          patch.slug = newSlug;
        }
        patch.name = trimmed;
      }
    }
    if (yaml !== undefined) {
      // Manifest-managed rows (`'ci'` or `'desktop'`) reject web YAML edits
      // since `statecraft.yaml` is authoritative. Use "Duplicate this design
      // system" to fork into a web-managed copy.
      if (row.manifestSource === 'ci' || row.manifestSource === 'desktop') {
        const via =
          row.manifestSource === 'ci'
            ? 'CI (`statecraft design-system publish`)'
            : 'the desktop daemon';
        throwAppError('CONFLICT', {
          resource: 'design-system',
          hint: 'manifest-managed',
          message: `This design system is managed by ${via} — its build config and scope live in statecraft.yaml.`,
        });
      }
      patch.yaml = yaml;
    }
    await ctx.db.patch(designSystemId, patch);
    if (patch.yaml !== undefined) {
      await writeDesignSystemBody(ctx, designSystemId, { yaml: patch.yaml });
    }
  },
});

/**
 * A validation status, as `updateStatus` and the server health check write it.
 * `source` names the writer.
 */
export const designSystemStatusValidator = v.object({
  ok: v.boolean(),
  phase: v.union(
    v.literal('yaml'),
    v.literal('resolver'),
    v.literal('peers'),
    v.literal('none'),
  ),
  errors: v.array(
    v.object({
      path: v.string(),
      message: v.string(),
      hintTitle: v.optional(v.string()),
      hintSuggestion: v.optional(v.string()),
      // See the matching field in `schema.ts`.
      command: v.optional(
        v.object({
          command: v.string(),
          cwd: v.string(),
          reason: v.string(),
          source: v.union(
            v.literal('installCommand'),
            v.literal('packageManager'),
            v.literal('nodeVersionManager'),
            v.literal('corepack'),
          ),
        }),
      ),
    }),
  ),
  // Non-fatal findings; independent of `ok` (`ok: true` may still carry warnings).
  warnings: v.optional(
    v.array(v.object({ code: v.string(), message: v.string() })),
  ),
  checkedAt: v.number(),
  source: v.union(
    v.literal('frontend'),
    v.literal('cli-import'),
    v.literal('daemon-watcher'),
    v.literal('daemon-health'),
    v.literal('server-health'),
  ),
  writerVersion: v.optional(v.string()),
});

/**
 * Publish DS validation status (surfaced in `_design-systems/_status.md`).
 * Intentionally bypasses `assertWorkspaceWritable` so read-only workspaces
 * still report regressions. `checkedAt` guards against stale out-of-order
 * writes. Silently no-ops for viewers (since the shared workspace layout calls
 * this fire-and-forget on every route).
 */
export const updateStatus = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    status: designSystemStatusValidator,
  },
  handler: async (ctx, { designSystemId, status }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    const role = await membershipRole(ctx, row.workspaceId);
    if (role !== 'owner' && role !== 'editor') return;
    if (row.status && row.status.checkedAt > status.checkedAt) return;
    // Every member reads the status, so home folders and credentials are
    // removed before it is stored.
    await ctx.db.patch(designSystemId, { status: cleanStatus(status) });
  },
});

/**
 * Build-state transitions for `statecraft live status --wait` / `import --wait`
 * / `live build --wait`:
 * - `starting`: mints a fresh `attemptId`, clears prior error.
 * - `phase`: updates `build` → `publish` preserving `attemptId` (no-ops if no build is in flight).
 * - `ok` / `failed`: terminal state; preserves `attemptId` (or mints one if `starting` was missed)
 *   without touching `publishedBundle`.
 * - `cancelled`: ends the attempt as failed so `--wait` returns without recording a member failure.
 *
 * Strips home paths/credentials/tokens before storing, updates the caller's
 * `memberBuildFailures` row, and bypasses `assertWorkspaceWritable` (editor-gated).
 */
const BUILD_STATE_UPDATE_SHAPE = v.union(
  v.object({
    kind: v.literal('starting'),
    startedAtMs: v.number(),
    phase: v.union(v.literal('build'), v.literal('publish')),
    publisherKind: v.optional(
      v.union(v.literal('desktop'), v.literal('ci')),
    ),
  }),
  v.object({
    kind: v.literal('phase'),
    phase: v.union(v.literal('build'), v.literal('publish')),
  }),
  v.object({
    kind: v.literal('ok'),
    completedAtMs: v.number(),
  }),
  v.object({
    kind: v.literal('cancelled'),
    completedAtMs: v.number(),
  }),
  v.object({
    kind: v.literal('failed'),
    completedAtMs: v.number(),
    error: v.object({
      title: v.string(),
      detail: v.string(),
      suggestion: v.optional(v.string()),
      logPath: v.optional(v.string()),
    }),
  }),
);

type LastBuildRow = NonNullable<Doc<'designSystems'>['lastBuild']>;
type BuildStateUpdate =
  | {
      kind: 'starting';
      startedAtMs: number;
      phase: 'build' | 'publish';
      publisherKind?: 'desktop' | 'ci';
    }
  | { kind: 'phase'; phase: 'build' | 'publish' }
  | { kind: 'ok'; completedAtMs: number }
  | { kind: 'cancelled'; completedAtMs: number }
  | {
      kind: 'failed';
      completedAtMs: number;
      error: {
        title: string;
        detail: string;
        suggestion?: string;
        logPath?: string;
      };
    };

/** What the build stopped before it finished reports. */
const CANCELLED_ERROR = {
  title: 'The build stopped before it finished',
  detail: 'Statecraft quit while the build was running. It builds again the next time it starts.',
};

/**
 * The next `lastBuild`, or `null` to leave it as it is.
 *
 * @param writer The caller.
 * @param secrets Values to remove from the error text, such as the caller's
 *   token.
 */
export function applyBuildStateUpdate(
  prev: LastBuildRow | undefined,
  update: BuildStateUpdate,
  writer: { userId: Id<'users'> },
  secrets: readonly string[] = [],
): LastBuildRow | null {
  switch (update.kind) {
    case 'starting':
      return {
        attemptId: crypto.randomUUID(),
        startedAtMs: update.startedAtMs,
        phase: update.phase,
        status: 'building',
        publisherKind: update.publisherKind,
        userId: writer.userId,
      };
    case 'phase': {
      // Out-of-order: a stale `phase` arriving after `ok`/`failed` would
      // resurrect the build. Drop it.
      if (!prev || prev.status !== 'building') return null;
      return { ...prev, phase: update.phase };
    }
    case 'ok':
      // No prior `starting` (daemon restart, lost message): synthesise
      // enough state so the row is still queryable rather than refusing.
      // `error` is not carried over, since terminal-ok clears any prior
      // failure.
      return {
        attemptId: prev?.attemptId ?? crypto.randomUUID(),
        startedAtMs: prev?.startedAtMs ?? update.completedAtMs,
        phase: prev?.phase ?? 'publish',
        status: 'ok',
        completedAtMs: update.completedAtMs,
        publisherKind: prev?.publisherKind,
        userId: writer.userId,
      };
    case 'cancelled':
    case 'failed':
      return {
        attemptId: prev?.attemptId ?? crypto.randomUUID(),
        startedAtMs: prev?.startedAtMs ?? update.completedAtMs,
        phase: prev?.phase ?? 'build',
        status: 'failed',
        completedAtMs: update.completedAtMs,
        error: update.kind === 'failed' ? cleanBuildError(update.error, secrets) : CANCELLED_ERROR,
        publisherKind: prev?.publisherKind,
        userId: writer.userId,
      };
  }
}

/**
 * Keep the caller's own row in `memberBuildFailures` in step with `update`:
 *
 * - `failed` stores the failure, with the row's current publish as
 *   `basePublishedAt` (0 when nothing is published)
 * - `starting` marks a stored failure as being rebuilt, by the server's clock
 * - `cancelled` clears that mark, so the stored failure shows as it was
 * - `ok` removes the stored failure
 *
 * @param stage `publish` when the attempt had reached the upload.
 */
export async function applyMemberBuildFailure(
  ctx: MutationCtx,
  row: Doc<'designSystems'>,
  userId: Id<'users'>,
  update: BuildStateUpdate,
  stage: 'build' | 'publish',
  secrets: readonly string[] = [],
): Promise<void> {
  const existing = await ctx.db
    .query('memberBuildFailures')
    .withIndex('by_design_system_user', (q) => q.eq('designSystemId', row._id).eq('userId', userId))
    .first();
  switch (update.kind) {
    case 'failed': {
      const failure = {
        designSystemId: row._id,
        userId,
        title: cleanBuildError(update.error, secrets).title,
        stage,
        failedAtMs: update.completedAtMs,
        basePublishedAt: row.publishedBundle?.publishedAt ?? 0,
        rebuildStartedAtMs: undefined,
      };
      if (existing) await ctx.db.patch(existing._id, failure);
      else await ctx.db.insert('memberBuildFailures', failure);
      return;
    }
    case 'starting':
      if (existing) await ctx.db.patch(existing._id, { rebuildStartedAtMs: Date.now() });
      return;
    case 'cancelled':
      if (existing) await ctx.db.patch(existing._id, { rebuildStartedAtMs: undefined });
      return;
    case 'ok':
      if (existing) await ctx.db.delete(existing._id);
      return;
    case 'phase':
      return;
  }
}

/** Record `update` from `userId`: the shared `lastBuild` and the member's own failure. */
async function recordBuildUpdate(
  ctx: MutationCtx,
  row: Doc<'designSystems'>,
  userId: Id<'users'>,
  update: BuildStateUpdate,
  secrets: readonly string[] = [],
) {
  // Another member's attempt may be in `lastBuild`. Its phase says nothing about this member's build.
  const own = row.lastBuild?.userId === userId;
  const stage = own && row.lastBuild?.status === 'building' && row.lastBuild.phase === 'publish' ? 'publish' : 'build';
  await applyMemberBuildFailure(ctx, row, userId, update, stage, secrets);
  const next = applyBuildStateUpdate(row.lastBuild, update, { userId }, secrets);
  if (next !== null) await ctx.db.patch(row._id, { lastBuild: next });
}

async function recordBuildStateCore(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  update: BuildStateUpdate,
  authInput: DesignSystemAuth,
) {
  const target = await resolveDesignSystemActor(ctx, designSystemId, authInput, { allowMissing: true });
  if (!target) return;
  await recordBuildUpdate(ctx, target.row, target.actor.userId, update, target.actor.secrets);
}

export const recordBuildState = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    update: BUILD_STATE_UPDATE_SHAPE,
  },
  handler: async (ctx, { designSystemId, update }) => {
    await recordBuildStateCore(ctx, designSystemId, update, { kind: 'desktop' });
  },
});

/**
 * The dev servers the caller's canvas should try, in order: their own desktop
 * app's, then the team server's. The canvas uses the first it can reach, and
 * the published bundle if it reaches none.
 */
async function devServersFor(ctx: QueryCtx, row: Doc<'designSystems'>, userId: Id<'users'>) {
  // Every computer's record, newest first. The canvas uses the first one it
  // can reach, so another computer's record is skipped.
  const personal = await ctx.db
    .query('personalDevServers')
    .withIndex('by_design_system_user', (q) => q.eq('designSystemId', row._id).eq('userId', userId))
    .collect();
  return orderDevServers(
    personal.map((p) => p.devServer),
    row.devServer,
    repoUpdatesEnabled(),
  );
}

export async function deletePersonalDevServers(ctx: MutationCtx, designSystemId: Id<'designSystems'>) {
  const rows = await ctx.db
    .query('personalDevServers')
    .withIndex('by_design_system_user', (q) => q.eq('designSystemId', designSystemId))
    .collect();
  for (const r of rows) await ctx.db.delete(r._id);
}

/**
 * Record, or clear with `null`, the dev server the caller's desktop app runs
 * for this design system. Only the caller's own canvas uses it. It never
 * changes the team server's dev server. See `personalDevServers` in the schema.
 */
export const setDevServer = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    devServer: v.union(DEV_SERVER_SHAPE, v.null()),
    // Which computer the server runs on. Each computer has its own record.
    machineId: v.optional(v.string()),
  },
  handler: async (ctx, { designSystemId, devServer, machineId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    const { userId } = await requireMembership(ctx, row.workspaceId, 'editor');
    const existing = await ctx.db
      .query('personalDevServers')
      .withIndex('by_design_system_user', (q) =>
        q.eq('designSystemId', designSystemId).eq('userId', userId).eq('machineId', machineId),
      )
      .first();
    if (!devServer) {
      if (existing) await ctx.db.delete(existing._id);
      return;
    }
    const { basePath: _basePath, ...personal } = cleanDevServer(devServer);
    if (existing) await ctx.db.patch(existing._id, { devServer: personal });
    else await ctx.db.insert('personalDevServers', { designSystemId, userId, machineId, devServer: personal });
  },
});

/**
 * Token-authed sibling of `recordBuildState`. Plumbed now so the CI publish
 * path can wire it later without a schema migration. v1 of `statecraft
 * publish` doesn't call this, so CI-published rows have no `lastBuild` until
 * the CLI is upgraded to emit it (and the row's `lastBuild.publisherKind`
 * stays `'desktop'` from the prior daemon publish, if any).
 */
export const recordBuildStateViaToken = mutation({
  args: {
    token: v.string(),
    designSystemId: v.id('designSystems'),
    update: BUILD_STATE_UPDATE_SHAPE,
  },
  handler: async (ctx, { token, designSystemId, update }) => {
    await recordBuildStateCore(ctx, designSystemId, update, { kind: 'ci', token });
  },
});

/**
 * Slim polling target for `statecraft live status --wait`. Returns only the
 * fields the wait loop actually reads (`_id`, `lastBuild`, the
 * publishedAt/publisherKind slice of `publishedBundle`) so each poll moves
 * ~200 bytes instead of the full row + YAML body. Returns null when the
 * (workspace, slug) pair doesn't resolve; caller treats as exit code 3.
 */
export const getMetaBySlug = query({
  args: { workspaceId: v.id('workspaces'), slug: v.string() },
  handler: async (ctx, { workspaceId, slug }) => {
    await requireMembership(ctx, workspaceId);
    const row = await findBySlug(ctx, workspaceId, slug);
    if (!row) return null;
    return {
      _id: row._id,
      slug: row.slug,
      lastBuild: withCleanBuildText(row).lastBuild ?? null,
      publishedAt: row.publishedBundle?.publishedAt ?? null,
      publisherKind: row.publishedBundle?.publisherKind ?? null,
      // Non-fatal findings from the last check, such as a stopped rebuild
      // loop, for `statecraft design-system status`.
      warnings: (row.status && cleanStatus(row.status).warnings) ?? [],
    };
  },
});

/**
 * Cleans text stored before the server cleaned it on write: removes home
 * folders and URL credentials from every design system's `status` and
 * `lastBuild`. Works through the table one page at a time, and schedules the
 * next page until it reaches the end, so no single run reads too much. Safe
 * to run again: rows that are already clean are not written.
 *
 * The local stack and team server invoke this automatically on startup
 * (`scripts/local/stack.mjs`).
 */
export const _cleanStoredBuildText = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, { cursor, pageSize }) => {
    const page = await ctx.db
      .query('designSystems')
      .paginate({ cursor: cursor ?? null, numItems: pageSize ?? 50 });
    let cleaned = 0;
    for (const row of page.page) {
      const clean = withCleanBuildText(row);
      const patch: Partial<Doc<'designSystems'>> = {};
      if (JSON.stringify(clean.status) !== JSON.stringify(row.status)) patch.status = clean.status;
      if (JSON.stringify(clean.lastBuild) !== JSON.stringify(row.lastBuild)) patch.lastBuild = clean.lastBuild;
      if (Object.keys(patch).length > 0) {
        await ctx.db.patch(row._id, patch);
        cleaned++;
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.designSystems._cleanStoredBuildText, {
        cursor: page.continueCursor,
        pageSize,
      });
    }
    return { scanned: page.page.length, cleaned, isDone: page.isDone };
  },
});

export const remove = mutation({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    await requireMembership(ctx, row.workspaceId, 'editor');
    if (row.builtinKey) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-delete' });
    }

    // includes-trash: Trash still uses these.
    const projects = await ctx.db
      .query('projects')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', row.workspaceId))
      .collect();
    // Exclude component projects from the "in use" check: they are pending edits
    // to this DS and cascade-delete below.
    const referencing = projects.filter(
      (p) => p.designSystemId === designSystemId && p.source !== 'component-import',
    );
    if (referencing.length > 0) {
      const names = referencing
        .slice(0, 3)
        .map((p) => (isLive(p) ? `"${p.name}"` : `"${p.name}" (in Trash)`))
        .join(', ');
      const suffix = referencing.length > 3 ? ` and ${referencing.length - 3} more` : '';
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'in-use',
        message: `Still used by ${referencing.length} project${referencing.length === 1 ? '' : 's'}: ${names}${suffix}.`,
      });
    }

    // Cascade-delete the system's component projects so their yjs logs,
    // snapshots, presence, and images do not leak.
    const componentProjects = projects.filter(
      (p) => p.designSystemId === designSystemId && p.source === 'component-import',
    );
    for (const p of componentProjects) {
      await deleteProjectCascade(ctx, p._id);
    }

    // Cascade-delete component-editing preview rows so they are not stranded.
    await deletePreviewRowsFor(ctx, designSystemId);

    // Cached palette screenshots are blobs only this row's shots can reach.
    await deleteShotsFor(ctx, designSystemId);

    await deleteDesignSystemBody(ctx, designSystemId);
    await deletePersonalDevServers(ctx, designSystemId);
    await deleteMemberBuildFailures(ctx, designSystemId);
    await ctx.db.delete(designSystemId);

    await deleteStorageBlobs(ctx, [row.bundleStorageId, row.bundleCssStorageId]);
  },
});

/**
 * Resolve the bundle blob URLs for a design system. Called by the frontend
 * resolver when it encounters `source.url: "bundle:<id>"`. The URL itself
 * is a signed Backend Storage URL that expires, so we fetch it per-load
 * rather than persisting a stale link in the YAML.
 *
 * Both fields are optional because tokens-only designs have no bundle, and
 * the CSS blob is optional even for component designs (a design can ship
 * JS-only if all styling comes from Tailwind/globalCss emitted at render
 * time).
 */
export const getBundleUrls = query({
  args: { designSystemId: v.id('designSystems') },
  handler: async (ctx, { designSystemId }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const { userId } = await requireMembership(ctx, row!.workspaceId);
    const devServers = await devServersFor(ctx, row!, userId);
    // Multi-asset (code-split / Web Worker) bundle: the entry references the
    // worker + split chunks by relative URL, so it can't be served from an
    // opaque signed storage URL (siblings wouldn't resolve). Return the
    // path-addressable `/api/ds-assets/<id>/<hash>/<path>` entry URL instead;
    // `import.meta.url` inside the bundle then resolves siblings against the
    // same base. Built server-side so the client never learns the dev/prod
    // base divergence and the `{ js, css }` contract is unchanged.
    if (row.bundleContentHash && row.bundleEntryPath) {
      const base = (
        process.env.DS_ASSET_BASE_URL ??
        process.env.BACKEND_SITE_URL ??
        ''
      ).replace(/\/+$/, '');
      const assetUrl = (p: string) =>
        `${base}/api/ds-assets/${designSystemId}/${row.bundleContentHash}/${p}`;
      const hasCss = (row.bundleAssets ?? []).some((a) => a.path === 'bundle.css');
      return {
        js: assetUrl(row.bundleEntryPath),
        css: hasCss ? assetUrl('bundle.css') : null,
        peers: bundlePeerUrls(row.bundleAssets ?? [], assetUrl),
        devServers,
      };
    }
    const js = row.bundleStorageId
      ? await ctx.storage.getUrl(row.bundleStorageId)
      : null;
    const css = row.bundleCssStorageId
      ? await ctx.storage.getUrl(row.bundleCssStorageId)
      : null;
    return {
      js,
      css,
      peers: {} as Record<string, string>,
      devServers,
    };
  },
});

/**
 * Resolve one asset of a multi-asset bundle for the `/api/ds-assets/` HTTP
 * route. Internal-only: the route is the sole caller. The `contentHash` is the
 * capability, so access is gated on it matching the row's current
 * `bundleContentHash`, the same threat model as a signed storage URL (an
 * attacker can't enumerate other design systems' content and can never reach a
 * storage blob that isn't listed in this row's manifest). The storage id is
 * never returned to the client; the route streams the blob server-side.
 */
export const lookupBundleAsset = internalQuery({
  args: {
    designSystemId: v.id('designSystems'),
    contentHash: v.string(),
    path: v.string(),
  },
  handler: async (ctx, { designSystemId, contentHash, path }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row || row.bundleContentHash !== contentHash) return null;
    const asset = (row.bundleAssets ?? []).find((a) => a.path === path);
    if (!asset) return null;
    return { storageId: asset.storageId, contentType: asset.contentType };
  },
});

async function generateBundleUploadUrlsCore(ctx: MutationCtx, authInput: WorkspaceAuth) {
  await resolveWorkspaceActor(ctx, authInput);
  const js = await ctx.storage.generateUploadUrl();
  const css = await ctx.storage.generateUploadUrl();
  return { js, css };
}

async function generateBundleAssetUploadUrlsCore(
  ctx: MutationCtx,
  count: number,
  authInput: WorkspaceAuth,
) {
  await resolveWorkspaceActor(ctx, authInput);
  if (!Number.isInteger(count) || count < 1 || count > BUNDLE_MAX_ASSET_COUNT) {
    throwAppError('VALIDATION', {
      message: `bundle asset count must be between 1 and ${BUNDLE_MAX_ASSET_COUNT}`,
    });
  }
  const urls: string[] = [];
  for (let i = 0; i < count; i++) {
    urls.push(await ctx.storage.generateUploadUrl());
  }
  return urls;
}

/**
 * Produce two presigned upload URLs, one for the JS bundle, one for the
 * optional CSS. The client (the live-source daemon / CLI publish) PUTs the
 * blobs directly to Backend Storage, then hands the returned `_storage` ids
 * to `updateBundle` / `publishLiveBundle`. Gated on editor membership so a
 * viewer cannot fill storage by generating unlimited URLs.
 */
export const generateBundleUploadUrls = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) =>
    generateBundleUploadUrlsCore(ctx, { kind: 'desktop', workspaceId }),
});

/**
 * Mint `count` presigned upload URLs for a multi-asset (code-split / Web
 * Worker) bundle, one per emitted file. Sibling of `generateBundleUploadUrls`
 * for the code-split path; returns a plain `string[]` the daemon zips with its
 * dist/ tree. Same membership gate; `count` is bounded so a pathological build
 * cannot mint thousands of URLs.
 */
export const generateBundleAssetUploadUrls = mutation({
  args: { workspaceId: v.id('workspaces'), count: v.number() },
  handler: async (ctx, { workspaceId, count }) =>
    generateBundleAssetUploadUrlsCore(ctx, count, { kind: 'desktop', workspaceId }),
});

/**
 * Replace an existing design system's bundle blobs in-place. Used by the
 * re-import action. Prior blobs are deleted patch-before-delete so a
 * mid-flight failure can't orphan both generations. Blob validation
 * (size + content type) mirrors `publishLiveBundle`.
 */
export const updateBundle = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    bundleStorageId: v.id('_storage'),
    bundleCssStorageId: v.optional(v.id('_storage')),
    // Optional yaml refresh when the re-import regenerated the catalog too.
    // If present we rewrite the bundle placeholders to the real storage ids.
    yaml: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { designSystemId, bundleStorageId, bundleCssStorageId, yaml },
  ) => {
    const cleanupNew = () => deleteStorageBlobs(ctx, [bundleStorageId, bundleCssStorageId]);

    let row: Doc<'designSystems'>;
    let jsBytes: number;
    let cssBytes: number | undefined;
    try {
      ({ row } = await resolveDesignSystemActor(ctx, designSystemId, { kind: 'desktop' }));
      if (row.builtinKey) {
        throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-reimport' });
      }
      ({ jsBytes, cssBytes } = await validateBundleBlobs(ctx, bundleStorageId, bundleCssStorageId));
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;

    const patch: {
      bundleStorageId: Id<'_storage'>;
      bundleCssStorageId?: Id<'_storage'>;
      bundleBytes: number;
      bundleCssBytes?: number;
      yaml?: string;
      updatedAt: number;
    } = {
      bundleStorageId,
      bundleCssStorageId,
      bundleBytes: jsBytes,
      bundleCssBytes: cssBytes,
      updatedAt: Date.now(),
    };
    if (yaml !== undefined) {
      let rewritten = yaml.replace(
        BUNDLE_JS_PLACEHOLDER,
        `bundle:${bundleStorageId}`,
      );
      if (bundleCssStorageId) {
        rewritten = rewritten.replace(
          BUNDLE_CSS_PLACEHOLDER,
          `bundle-css:${bundleCssStorageId}`,
        );
      } else {
        rewritten = stripCssPlaceholder(rewritten);
      }
      patch.yaml = rewritten;
    }
    await ctx.db.patch(designSystemId, patch);
    if (patch.yaml !== undefined) {
      await writeDesignSystemBody(ctx, designSystemId, { yaml: patch.yaml });
    }

    // Patch-before-delete: the new blobs are live before the old ones
    // disappear, so a concurrent render can never see a broken reference.
    await deleteStorageBlobs(ctx, [priorJs, priorCss]);
  },
});

const legacyBundlePublishArgs = {
  designSystemId: v.id('designSystems'),
  bundleStorageId: v.id('_storage'),
  bundleCssStorageId: v.optional(v.id('_storage')),
  jsHash: v.string(),
  cssHash: v.optional(v.string()),
  // Snapshot of the bundle's named exports. Pure metadata, surfaced
  // in `_design-systems/<slug>.exports.txt` and the editor's
  // available-exports hint. Optional so older clients that haven't
  // upgraded to send it keep working; new clients always send it.
  bundleExports: v.optional(v.array(v.string())),
};

type PublishBundleParams = {
  designSystemId: Id<'designSystems'>;
  bundleStorageId: Id<'_storage'>;
  bundleCssStorageId?: Id<'_storage'>;
  jsHash: string;
  cssHash?: string;
  bundleExports?: string[];
  packageExports?: Array<{ name: string; package: string }>;
  yaml?: string;
  manifestYaml?: string;
  hasFrame?: boolean;
  bundleAssets?: BundleAssetInput[];
  bundleEntryPath?: string;
  bundleContentHash?: string;
};

async function publishBundleCore(
  ctx: MutationCtx,
  params: PublishBundleParams,
  authInput: DesignSystemAuth,
  opts: {
    builtinHint: string;
    rejectCiManaged: boolean;
    incomingYamlHint?: 'manifest-source-flip' | 'manifest-source-required';
    supportsMultiAsset: boolean;
  },
): Promise<void> {
  const {
    designSystemId,
    bundleStorageId,
    bundleCssStorageId,
    jsHash,
    cssHash,
    bundleExports,
    packageExports,
    yaml,
    manifestYaml,
    hasFrame,
    bundleAssets,
    bundleEntryPath,
    bundleContentHash,
  } = params;

  const cleanupNew = () =>
    deleteStorageBlobs(ctx, [
      bundleStorageId,
      bundleCssStorageId,
      ...(bundleAssets ?? []).map((a) => a.storageId),
    ]);

  let row: Doc<'designSystems'>;
  let actor: PublishActor;
  let jsBytes: number;
  let cssBytes: number | undefined;
  let multi: { assets: BundleAssetInput[]; totalBytes: number } | null = null;

  try {
    ({ row, actor } = await resolveDesignSystemActor(ctx, designSystemId, authInput));

    if (row.builtinKey) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: opts.builtinHint });
    }

    if (opts.incomingYamlHint === 'manifest-source-required' && yaml !== undefined && !yamlIsLiveSource(yaml)) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-required',
        message: SENT_MANIFEST_NOT_LIVE,
      });
    }

    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: NOT_LIVE_SOURCE,
      });
    }

    if (opts.incomingYamlHint === 'manifest-source-flip' && yaml !== undefined && !yamlIsLiveSource(yaml)) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-flip',
        message: SENT_MANIFEST_NOT_LIVE,
      });
    }

    // CI-managed rows reject the legacy token mutations: once the engineer has
    // ejected to a repo manifest and switched their CI to
    // `publishLiveManifestViaToken`, an older binary running in parallel would
    // otherwise rotate the bundle without rewriting the YAML and the row's
    // manifest would diverge from the repo.
    if (opts.rejectCiManaged && row.manifestSource === 'ci') {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'v2-managed',
        message: 'This design system is managed by statecraft publish v2 (manifest in the repo). Upgrade your CI binary.',
      });
    }

    ({ jsBytes, cssBytes } = await validateBundleBlobs(ctx, bundleStorageId, bundleCssStorageId));

    if (opts.supportsMultiAsset) {
      multi = await validateMultiAssetUpload(ctx, {
        bundleStorageId,
        bundleAssets,
        bundleEntryPath,
        bundleContentHash,
      });
    }
  } catch (err) {
    await cleanupNew();
    throw err;
  }

  const priorJs = row.bundleStorageId;
  const priorCss = row.bundleCssStorageId;
  const priorAssetIds = opts.supportsMultiAsset ? (row.bundleAssets ?? []).map((a) => a.storageId) : [];
  const now = Date.now();

  await ctx.db.patch(designSystemId, {
    bundleStorageId,
    bundleCssStorageId,
    // For a multi-asset bundle `bundleBytes` carries the non-CSS total (entry
    // + worker + chunks) and `bundleCssBytes` the CSS, so the two sum to the
    // true on-disk size. `bundleAssets`/`bundleEntryPath`/`bundleContentHash`
    // are set for multi-asset and cleared (undefined) for single-file so a DS
    // that drops its worker reverts to one-file cleanly.
    bundleBytes: multi ? multi.totalBytes - (cssBytes ?? 0) : jsBytes,
    bundleCssBytes: cssBytes,
    ...(opts.supportsMultiAsset
      ? {
          bundleAssets: multi ? multi.assets : undefined,
          bundleEntryPath: multi ? bundleEntryPath : undefined,
          bundleContentHash: multi ? bundleContentHash : undefined,
        }
      : {}),
    bundleExports: bundleExports ?? row.bundleExports,
    ...(packageExports !== undefined ? { packageExports } : {}),
    // Mirror the stripped manifest onto the row and flip to manifest-managed
    // when the caller sends it. Absent → older daemon → leave untouched.
    ...(yaml !== undefined ? { manifestSource: actor.kind } : {}),
    ...(hasFrame !== undefined ? { hasFrame } : {}),
    publishedBundle: {
      jsHash,
      cssHash,
      cssBytes,
      publishedAt: now,
      publishedBy: actor.userId,
      publisherKind: actor.kind,
      ...(actor.kind === 'ci' ? { publisherTokenId: actor.tokenId } : {}),
    },
    updatedAt: now,
  });

  // `yaml` is absent when an older daemon publishes. Mirror the row's
  // conditional exactly, or a legacy publish would blank the stored body.
  if (yaml !== undefined || manifestYaml !== undefined) {
    await writeDesignSystemBody(ctx, designSystemId, { yaml, manifestYaml });
  }

  // Patch-before-delete: the new blobs are live before the old ones
  // disappear, so a concurrent render can never see a broken reference.
  await deleteStorageBlobs(ctx, [priorJs, priorCss, ...priorAssetIds]);
}

async function updateManifestCore(
  ctx: MutationCtx,
  params: {
    designSystemId: Id<'designSystems'>;
    yaml: string;
    manifestYaml?: string;
    bundleExports?: string[];
    packageExports?: Array<{ name: string; package: string }>;
    hasFrame?: boolean;
    manifestPath?: string;
  },
  authInput: DesignSystemAuth,
  opts: {
    builtinHint: string;
    skipIfUnchanged: boolean;
  },
): Promise<void> {
  const manifestPath = cleanManifestPath(params.manifestPath);
  const { row, actor } = await resolveDesignSystemActor(ctx, params.designSystemId, authInput);

  if (row.builtinKey) {
    throwAppError('CONFLICT', { resource: 'design-system', hint: opts.builtinHint });
  }
  if (!yamlIsLiveSource(params.yaml)) {
    throwAppError('VALIDATION', {
      resource: 'design-system',
      hint: 'manifest-source-required',
      message: SENT_MANIFEST_NOT_LIVE,
    });
  }
  const storedBody = await readDesignSystemBody(ctx, row);
  if (!yamlIsLiveSource(storedBody.yaml)) {
    throwAppError('CONFLICT', {
      resource: 'design-system',
      hint: 'wrong-source-kind',
      message: NOT_LIVE_SOURCE,
    });
  }

  if (opts.skipIfUnchanged) {
    // Idempotence guard: nothing to do when the row already matches what we'd
    // write, avoiding `updatedAt` churn on repeated no-op rebuilds.
    const exportsUnchanged =
      params.bundleExports === undefined ||
      JSON.stringify(params.bundleExports) === JSON.stringify(row.bundleExports ?? []);
    const frameUnchanged =
      params.hasFrame === undefined || params.hasFrame === (row.hasFrame ?? false);
    const manifestPathUnchanged =
      manifestPath === undefined || manifestPath === row.manifestPath;
    const manifestYamlUnchanged =
      params.manifestYaml === undefined || params.manifestYaml === storedBody.manifestYaml;
    if (
      storedBody.yaml === params.yaml &&
      row.manifestSource === actor.kind &&
      exportsUnchanged &&
      frameUnchanged &&
      manifestYamlUnchanged &&
      manifestPathUnchanged
    ) {
      return;
    }
  }

  await ctx.db.patch(params.designSystemId, {
    manifestSource: actor.kind,
    ...(params.bundleExports !== undefined ? { bundleExports: params.bundleExports } : {}),
    ...(params.packageExports !== undefined ? { packageExports: params.packageExports } : {}),
    ...(params.hasFrame !== undefined ? { hasFrame: params.hasFrame } : {}),
    ...(manifestPath !== undefined ? { manifestPath } : {}),
    updatedAt: Date.now(),
  });
  await writeDesignSystemBody(ctx, params.designSystemId, {
    yaml: params.yaml,
    manifestYaml: params.manifestYaml,
  });
}

/**
 * Continuous-publish entry point for live design systems (legacy name for
 * `publishLiveBundle`). Rotates bundle storage pointers patch-before-delete,
 * stamps server-derived `publishedBy` / `publishedBundle` metadata, and rejects
 * non-live or built-in rows.
 */
export const publishLocalBundle = mutation({
  args: legacyBundlePublishArgs,
  handler: async (ctx, args) =>
    publishBundleCore(ctx, args, { kind: 'desktop' }, {
      builtinHint: 'builtin-immutable-publish-local',
      rejectCiManaged: false,
      supportsMultiAsset: false,
    }),
});

/**
 * Token-authed sibling of `generateBundleUploadUrls`. CI publishers don't have
 * a Backend Auth session; they present a `workspaceApiTokens` bearer token,
 * which resolves to the token creator's userId. The presigned URLs and
 * downstream `publishLocalBundleViaToken` mutation use that resolved userId
 * for membership checks, so a leaked token can only publish to design systems
 * in its own workspace and stops working when its creator leaves the
 * workspace.
 */
export const generateBundleUploadUrlsViaToken = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) =>
    generateBundleUploadUrlsCore(ctx, { kind: 'ci', token }),
});

/**
 * Token-authed sibling of `generateBundleAssetUploadUrls` (CI publish path).
 */
export const generateBundleAssetUploadUrlsViaToken = mutation({
  args: { token: v.string(), count: v.number() },
  handler: async (ctx, { token, count }) =>
    generateBundleAssetUploadUrlsCore(ctx, count, { kind: 'ci', token }),
});

/**
 * Token-authed sibling of `publishLocalBundle` for CI. Stamps
 * `publisherKind: 'ci'` + `publisherTokenId` and enforces that the target
 * design system belongs to the token's workspace.
 */
export const publishLocalBundleViaToken = mutation({
  args: {
    token: v.string(),
    ...legacyBundlePublishArgs,
  },
  handler: async (ctx, { token, ...args }) =>
    publishBundleCore(ctx, args, { kind: 'ci', token }, {
      builtinHint: 'builtin-immutable-publish-local',
      rejectCiManaged: true,
      supportsMultiAsset: false,
    }),
});

/**
 * Post-rename alias of `publishLocalBundle` (`publishLocalBundle` stays for
 * older CLI binaries). Also accepts optional mirrored manifest YAML.
 */
export const publishLiveBundle = mutation({
  args: {
    ...legacyBundlePublishArgs,
    // Stripped manifest YAML mirrored from `statecraft.yaml`; when present,
    // overwrites `yaml` and flips `manifestSource` to `'desktop'` (read-only).
    yaml: v.optional(v.string()),
    // Full unstripped `statecraft.yaml` for the in-app YAML view. Optional
    // for back-compat; daemon binaries pre-dating the field skip it.
    manifestYaml: v.optional(v.string()),
    // Whether the manifest declares a frame wrapper (path or inline source).
    // Stamped so row-only consumers (journey import) know the canvas already
    // supplies global theme context. Absent → leave the column untouched.
    hasFrame: v.optional(v.boolean()),
    // Absent from an older daemon, which leaves the column untouched.
    packageExports: packageExportsArg,
    ...multiAssetPublishArgs,
  },
  handler: async (ctx, args) =>
    publishBundleCore(ctx, args, { kind: 'desktop' }, {
      builtinHint: 'builtin-immutable-publish-live',
      rejectCiManaged: false,
      incomingYamlHint: 'manifest-source-flip',
      supportsMultiAsset: true,
    }),
});

/**
 * Desktop sibling of `updateManifestViaToken` for no-op rebuilds where bundle
 * bytes match the current hash but `statecraft.yaml` metadata changed.
 * Stamps `manifestSource: 'desktop'` and skips patching if unchanged.
 */
export const pushLiveManifest = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    yaml: v.string(),
    // Full unstripped `statecraft.yaml` for the in-app YAML view. Optional
    // for back-compat with older CLI binaries; the row falls back to `yaml`
    // when absent.
    manifestYaml: v.optional(v.string()),
    // Always sent so the row's scope-vs-export diff reflects the current
    // build rather than carrying a stale list; mirrors `publishLiveBundle`.
    bundleExports: v.optional(v.array(v.string())),
    // Manifest frame flag (path or inline source). Stamped here too so a
    // no-op rebuild that adds or removes a frame still updates the column.
    // A frame change leaves the bundle bytes (and stripped row YAML)
    // identical, so this is the only signal that it changed.
    hasFrame: v.optional(v.boolean()),
    // Repo-relative manifest path (used by component-editing preview builds).
    // Optional; absent must never overwrite a known value.
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, args) =>
    updateManifestCore(ctx, args, { kind: 'desktop' }, {
      builtinHint: 'builtin-immutable-manifest-push',
      skipIfUnchanged: true,
    }),
});

/**
 * `publishLocalBundleViaToken` under its post-rename name. Behaviour is
 * identical: same args, same token resolution, same workspace match, same
 * builtin / non-live / blob-cap / patch-before-delete guards, same
 * `publisherKind: 'ci'` + `publisherTokenId` stamp.
 *
 * Why both names exist: see the rename plan. `publishLocalBundleViaToken`
 * stays as a back-compat entry point for the Linux CLI binary at
 * `statecraftapp/statecraft-cli` until the hard-cutover follow-up PR retires
 * it.
 */
export const publishLiveBundleViaToken = mutation({
  args: {
    token: v.string(),
    // Optional export list; older CLI binaries don't send it. New
    // binaries call `publishLiveManifestViaToken` instead, which always
    // sends both the YAML and the exports together; this legacy entry
    // point is kept only for back-compat.
    ...legacyBundlePublishArgs,
  },
  handler: async (ctx, { token, ...args }) =>
    publishBundleCore(ctx, args, { kind: 'ci', token }, {
      builtinHint: 'builtin-immutable-publish-live',
      rejectCiManaged: true,
      supportsMultiAsset: false,
    }),
});

/**
 * Atomic CI manifest + bundle publish (`statecraft publish`). Writes YAML,
 * bundle pointers, `bundleExports`, and `manifestSource: 'ci'` (locking web
 * YAML edits) in one transaction. First-time publishes bootstrap the row via
 * `bootstrapDesignSystemForToken` before calling this.
 */
export const publishLiveManifestViaToken = mutation({
  args: {
    token: v.string(),
    designSystemId: v.id('designSystems'),
    yaml: v.string(),
    // Full unstripped `statecraft.yaml`. Optional for back-compat: older
    // CLI binaries don't send it and the editor falls back to `yaml`.
    manifestYaml: v.optional(v.string()),
    bundleExports: v.array(v.string()),
    // Absent from an older CLI, which leaves the column untouched.
    packageExports: packageExportsArg,
    bundleStorageId: v.id('_storage'),
    bundleCssStorageId: v.optional(v.id('_storage')),
    jsHash: v.string(),
    cssHash: v.optional(v.string()),
    // Manifest frame flag, stamped so row-only consumers (journey import)
    // know the canvas supplies global theme context. Mirrors the daemon path.
    hasFrame: v.optional(v.boolean()),
    ...multiAssetPublishArgs,
  },
  handler: async (ctx, { token, ...args }) =>
    publishBundleCore(ctx, args, { kind: 'ci', token }, {
      builtinHint: 'builtin-immutable-manifest-publish',
      rejectCiManaged: false,
      incomingYamlHint: 'manifest-source-required',
      supportsMultiAsset: true,
    }),
});

/**
 * Manifest-only sibling of `publishLiveManifestViaToken` for hash-matching
 * CI publishes where only YAML metadata changed (no bundle upload or
 * `publishedBundle` timestamp shift). Idempotently re-stamps
 * `manifestSource: 'ci'`.
 */
export const updateManifestViaToken = mutation({
  args: {
    token: v.string(),
    designSystemId: v.id('designSystems'),
    yaml: v.string(),
    // Full unstripped `statecraft.yaml`. Optional for back-compat; falls
    // back to the existing column when absent.
    manifestYaml: v.optional(v.string()),
    bundleExports: v.array(v.string()),
    packageExports: packageExportsArg,
    // Manifest frame flag, stamped so a frame add/remove on a hash-match
    // (no bundle rotation) publish still propagates to row-only consumers.
    hasFrame: v.optional(v.boolean()),
    // Repo-relative manifest path (see `pushLiveManifest`). Optional; absent
    // must never clear a previously recorded path.
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, { token, ...args }) =>
    updateManifestCore(ctx, args, { kind: 'ci', token }, {
      builtinHint: 'builtin-immutable-manifest-publish',
      skipIfUnchanged: false,
    }),
});

/**
 * Editor's "Duplicate this design system" escape hatch on the
 * read-only banner shown for CI-managed rows. Copies the row's YAML and
 * framework into a fresh row under the same workspace with a new name +
 * slug; never copies the bundle pointer (the duplicate has no bundle
 * until its own publish flow runs) or the `manifestSource` (the new
 * row is `'web'` so the editor can edit it).
 *
 * Lets engineers inspect or mutate a CI-published manifest's contents
 * without racing the deploy pipeline. The original CI-managed row stays
 * untouched.
 */
export const duplicateDesignSystem = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    newName: v.string(),
  },
  handler: async (ctx, { designSystemId, newName }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const member = await requireMembership(ctx, row.workspaceId, 'editor');
    const trimmed = newName.trim();
    if (!trimmed) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-empty' });
    const newSlug = slugify(trimmed);
    if (!newSlug) throwAppError('VALIDATION', { resource: 'design-system', hint: 'name-no-alphanum' });
    const collision = await findBySlug(ctx, row.workspaceId, newSlug);
    if (collision) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'name-collision',
        message: `A design system named "${collision.name}" already exists in this workspace`,
      });
    }
    // Read through the body table rather than `row.yaml`: for a migrated row
    // the column is stale (or gone), and a duplicate carrying an empty manifest
    // would look like a corrupt fork rather than a copy.
    const body = await readDesignSystemBody(ctx, row);
    const _id = await ctx.db.insert('designSystems', {
      workspaceId: row.workspaceId,
      name: trimmed,
      slug: newSlug,
      createdBy: member.userId,
      updatedAt: Date.now(),
      framework: row.framework ?? 'react',
      // Intentionally absent: bundleStorageId, publishedBundle,
      // manifestSource, bundleExports. The duplicate is a fresh,
      // web-managed row with no bundle until the engineer publishes it.
      //
      // `manifestYaml` / `generatedStatecraftYaml` are deliberately not copied
      // either: both describe a published provenance the duplicate doesn't
      // have yet.
    });
    await writeDesignSystemBody(ctx, _id, { yaml: body.yaml });
    return { _id, slug: newSlug };
  },
});

/**
 * Token-authed bootstrap for `statecraft publish`'s first-publish path when no
 * row exists at `slug`. Inserts a bare `manifestSource: 'ci'` row (bundle
 * fields filled by the subsequent `publishLiveManifestViaToken`). Rejects
 * `boundDesignSystemId` tokens and is idempotent on slug collisions.
 */
export const bootstrapDesignSystemForToken = mutation({
  args: {
    token: v.string(),
    slug: v.string(),
    yaml: v.string(),
    // Full unstripped `statecraft.yaml`. Optional for back-compat, and seeded
    // on bootstrap so the row carries the full manifest from its very first
    // moment, before the subsequent publish patch.
    manifestYaml: v.optional(v.string()),
    framework: v.union(v.literal('react'), v.literal('vue')),
    name: v.optional(v.string()),
  },
  handler: async (ctx, { token, slug, yaml, manifestYaml, framework, name }) => {
    const resolved = await requirePublishToken(ctx, token);
    if ((await ctx.db.get(resolved.tokenId))?.boundDesignSystemId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'bound-to-existing-ds',
        message: 'Token is bound to an existing design system — cannot bootstrap a new one.',
      });
    }
    await requireMembershipForUser(
      ctx,
      resolved.workspaceId,
      resolved.userId,
      'editor',
    );

    if (!yamlIsLiveSource(yaml)) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-required',
        message: SENT_MANIFEST_NOT_LIVE,
      });
    }

    const normalisedSlug = slugify(slug);
    if (!normalisedSlug || normalisedSlug !== slug) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'invalid-slug',
        message: `Invalid slug "${slug}" — must contain only lowercase letters, numbers, and hyphens.`,
      });
    }

    // Collision-tolerant: `findBySlug` is workspace-scoped, so a hit means a
    // same-workspace same-slug row exists, which is exactly what bootstrap
    // intended to create. Happens when two CI runs race
    // to first-publish a fresh slug, or a designer created the row in
    // the editor between the CLI's resolve and bootstrap calls. The
    // subsequent `publishLiveManifestViaToken` rotates the bundle on
    // the existing row; framework mismatches (if any) get caught by the
    // existing `FrameworkMismatch` check after the CLI re-resolves.
    const collision = await findBySlug(ctx, resolved.workspaceId, slug);
    if (collision) {
      return { designSystemId: collision._id };
    }

    const trimmedName = name?.trim();
    const displayName =
      trimmedName && trimmedName.length > 0 ? trimmedName : humaniseSlug(slug);

    const _id = await ctx.db.insert('designSystems', {
      workspaceId: resolved.workspaceId,
      name: displayName,
      slug,
      createdBy: resolved.userId,
      updatedAt: Date.now(),
      framework,
      manifestSource: 'ci',
    });
    await writeDesignSystemBody(ctx, _id, { yaml, manifestYaml });

    return { designSystemId: _id };
  },
});

/**
 * Lightweight slug→designSystemId resolver for token-authed callers (the CI
 * publisher does this before `publishLiveBundleViaToken` so users get a clear
 * "Design system not found in your workspace" message instead of a generic
 * Backend id error). Surfaces no information for unknown / mismatched tokens.
 */
export const resolveDesignSystemForToken = query({
  args: {
    token: v.string(),
    slug: v.string(),
  },
  handler: async (ctx, { token, slug }) => {
    const row = await peekBearerToken(ctx, token);
    if (!row) return null;
    const ds = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', row.workspaceId).eq('slug', slug),
      )
      .unique();
    if (!ds) return null;
    return {
      designSystemId: ds._id,
      framework: ds.framework ?? 'react',
      publishedJsHash: ds.publishedBundle?.jsHash ?? null,
      // Returned so the publisher's no-change check can compare the CSS
      // hash too. A CSS-only rebuild (a Tailwind/token/postcss change
      // with byte-identical JS) must still rotate the bundle, and comparing
      // only `publishedJsHash` silently skipped those.
      publishedCssHash: ds.publishedBundle?.cssHash ?? null,
    };
  },
});

/**
 * Best-effort cleanup the live build loop / CI publish calls when an
 * upload-then-mutation sequence fails between the blob upload and the
 * publish mutation. Deletes only storage ids under a workspace the caller
 * is a member of. This is not a general-purpose deletion surface.
 *
 * We deliberately don't cross-check that the ids aren't referenced from
 * any `designSystems` row: the importer never hands in an id that has
 * been adopted by a row (adoption happens inside the same mutation as
 * row insert), so this is always safe for the importer's own orphans.
 */
export const deleteStorageIds = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    ids: v.array(v.id('_storage')),
  },
  handler: async (ctx, { workspaceId, ids }) => {
    await requireMembership(ctx, workspaceId, 'editor');
    for (const id of ids) {
      try {
        await ctx.storage.delete(id);
      } catch {
        // Already deleted, ignore.
      }
    }
  },
});

// -----------------------------------------------------------------------------
// Internal test helpers
// -----------------------------------------------------------------------------

// Mirrors `listForWorkspace`'s row-filtering logic without the user-auth gate
// so smoke tests can verify ephemeral PR-scoped DS rows stay hidden. Pure read.
export const _devListForWorkspaceFiltered = internalMutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    const rows = (
      await ctx.db
        .query('designSystems')
        .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
        .collect()
    ).filter((r) => r.prReviewRunId === undefined);
    return rows.map((r) => ({
      _id: r._id,
      slug: r.slug,
      name: r.name,
      hasPrReviewRunId: r.prReviewRunId !== undefined,
    }));
  },
});

export const _devSeedCanonicalDs = internalMutation({
  args: {
    workspaceId: v.id('workspaces'),
    slug: v.string(),
  },
  handler: async (ctx, { workspaceId, slug }) => {
    const ws = await ctx.db.get(workspaceId);
    if (!ws) throwAppError('NOT_FOUND', { resource: 'workspace' });
    const existing = await ctx.db
      .query('designSystems')
      .withIndex('by_workspace_slug', (q) =>
        q.eq('workspaceId', workspaceId).eq('slug', slug),
      )
      .first();
    if (existing) {
      return { designSystemId: existing._id, slug: existing.slug, reused: true as const };
    }
    const now = Date.now();
    const id = await ctx.db.insert('designSystems', {
      workspaceId,
      name: `Smoke DS (${slug})`,
      slug,
      framework: 'react',
      createdBy: ws.createdBy,
      updatedAt: now,
      manifestSource: 'ci',
    });
    await writeDesignSystemBody(ctx, id, {
      yaml: `# Smoke-test DS yaml\nname: smoke\n`,
      generatedStatecraftYaml: `# Smoke-test CI manifest\nname: smoke\nbuild:\n  entry: src/ds.tsx\n`,
    });
    return { designSystemId: id, slug, reused: false as const };
  },
});

// ---------------------------------------------------------------------------
// The `repo:` block in `statecraft.yaml`.

const MANIFEST_REPO = v.object({
  url: v.string(),
  branch: v.optional(v.string()),
  path: v.optional(v.string()),
});

type RepoSource = NonNullable<Doc<'designSystems'>['repoSource']>;

function sameRepo(a: RepoSource | undefined, b: RepoSource): boolean {
  return (
    !!a &&
    a.kind === b.kind &&
    (a.repo ?? '') === (b.repo ?? '') &&
    (a.host ?? '') === (b.host ?? '') &&
    (a.repoPath ?? '') === (b.repoPath ?? '') &&
    (a.ref ?? '') === (b.ref ?? '')
  );
}

/**
 * The manifest's path in its repository. A server joins it to a clone to read
 * or write the manifest, so one that leads outside the clone is refused.
 */
function cleanManifestPath(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const rel = checkoutRelativePath(raw);
  if (rel === null) {
    throwAppError('VALIDATION', {
      resource: 'design-system',
      hint: 'manifest-path-outside-repo',
      message: 'The manifest path must be inside the repository.',
    });
  }
  return rel;
}

/**
 * Make the manifest's `repo:` block the design system's repository, and fetch
 * it when it changed. With no block, a repository the manifest set earlier
 * stays, but the editor may change it again.
 */
async function applyManifestRepo(
  ctx: MutationCtx,
  row: Doc<'designSystems'>,
  userId: Id<'users'>,
  repo: { url: string; branch?: string } | null,
  rawManifestPath: string | undefined,
): Promise<void> {
  const manifestPath = cleanManifestPath(rawManifestPath);
  if (!repo) {
    if (row.repoSourceFromManifest) await ctx.db.patch(row._id, { repoSourceFromManifest: undefined });
    return;
  }
  const source = repoSourceFromUrl(repo, 'manifest');
  const changed = !sameRepo(row.repoSource, source) || (manifestPath !== undefined && manifestPath !== row.manifestPath);
  if (!changed && row.repoSourceFromManifest) return;
  await ctx.db.patch(row._id, {
    repoSource: source,
    repoSourceFromManifest: true,
    ...(manifestPath !== undefined ? { manifestPath } : {}),
  });
  if (changed) await queueRepoUpdate(ctx, row._id, userId);
}

async function setRepoFromManifestCore(
  ctx: MutationCtx,
  designSystemId: Id<'designSystems'>,
  repo: { url: string; branch?: string } | null,
  manifestPath: string | undefined,
  authInput: DesignSystemAuth,
) {
  const { row, actor } = await resolveDesignSystemActor(ctx, designSystemId, authInput);
  await applyManifestRepo(ctx, row, actor.userId, repo, manifestPath);
}

/** Save the manifest's `repo:` block. Called by the desktop app after a publish. */
export const setRepoFromManifest = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    repo: v.union(MANIFEST_REPO, v.null()),
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, { designSystemId, repo, manifestPath }) => {
    await setRepoFromManifestCore(ctx, designSystemId, repo, manifestPath, { kind: 'desktop' });
  },
});

/** `setRepoFromManifest` for `statecraft publish` with a publish token. */
export const setRepoFromManifestViaToken = mutation({
  args: {
    token: v.string(),
    designSystemId: v.id('designSystems'),
    repo: v.union(MANIFEST_REPO, v.null()),
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, { token, designSystemId, repo, manifestPath }) => {
    await setRepoFromManifestCore(ctx, designSystemId, repo, manifestPath, { kind: 'ci', token });
  },
});
