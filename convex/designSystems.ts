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
import { peekBearerToken, resolveBearerToken } from './workspaceApiTokens';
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
// Nothing here may import `./builtinDesignSystems`: it carries 1.58 MB of
// built-in YAML, and Convex evaluates a module's whole import graph (against the
// 1 s budget) before the first handler in it runs. That import was what timed
// out `listForWorkspace`. The gallery functions that need the corpus live
// in `convex/designSystemGallery.ts`.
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
import {
  BUNDLE_MAX_ASSET_COUNT,
  bundleByteLimits,
  capMb,
  isLocalMode,
  overCap,
} from './lib/operatorLimits';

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
// the asset list (about 140 bytes per file) under Convex's 1 MB document limit.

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
 * path (`bundleAssets` absent). On any failure it runs `cleanup` (dropping the
 * freshly uploaded blobs) and throws.
 */
async function validateMultiAssetUpload(
  ctx: MutationCtx,
  params: {
    bundleStorageId: Id<'_storage'>;
    bundleAssets?: BundleAssetInput[];
    bundleEntryPath?: string;
    bundleContentHash?: string;
  },
  cleanup: () => Promise<void>,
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
    await cleanup();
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
      await cleanup();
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
    await cleanup();
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      hint: 'total-too-large',
      message: `Bundle too large — exceeds ${capMb(totalCap)} MB total limit`,
    });
  }
  const entry = assets.find((a) => a.path === bundleEntryPath);
  if (!entry || entry.storageId !== bundleStorageId) {
    await cleanup();
    throwAppError('VALIDATION', {
      resource: 'bundle-upload',
      message: 'multi-asset entry path missing or does not match bundleStorageId',
    });
  }
  return { assets, totalBytes };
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
    // gallery clones from honest imports of the same name (issue #182).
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
    // Component-editing preview marker (issue #164). Lets the editor offer a
    // Live ⇄ Preview toggle from the adapter list it already has.
    previewOfDesignSystemId: r.previewOfDesignSystemId,
    // What that preview was built from, so a comment written while previewing
    // can say so without a second query (decision 6).
    previewCoveredComponents: r.previewCoveredComponents,
    // Where this design system's source lives (issue #164 decision 8). The
    // Components list needs the kind: a `folder` system is editable only
    // from the machine that holds the folder (issue #244), so the entry point
    // renders "Locate folder…" or "Desktop only" instead of Edit. Deliberately
    // the whole object rather than a boolean, because the label names the
    // folder in the confirmation and it never carries a path.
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

// Why two list queries:
//
// Both return every row in the workspace, including PR-review ephemerals (with
// `prReviewRunId` exposed so consumers can branch). v1 hid those server-side,
// but the editor's DesignSystemContext builds its adapter list from this and
// uses it to resolve the active project's `designSystemId` for rendering. A
// PR-review v2 preview project references an ephemeral DS, so hiding it here
// makes the editor render the project as `requestedId (not found)` even though
// the row exists. Picker UIs (Home, ImportFromRepoForm, DesignSystemsRoute)
// filter ephemerals out client-side so they don't clutter the picker.
//
// They differ only in the YAML bodies, which live in `designSystemBodies` (see
// convex/lib/designSystemBodies.ts) and are 85-92% of the payload:
//
//   - `listForWorkspace` joins them back. It exists for the sync daemon and CLI:
//     `DesignSystemRow.yaml` in daemon/core/src/convex_client.rs is a required
//     serde field with no `#[serde(default)]`, so dropping it breaks every
//     released binary. One-shot calls only.
//   - `listSlimForWorkspace` doesn't, and is what the editor subscribes to. The
//     editor re-runs this on every unrelated row change, and joining ~600 KB of
//     manifests it mostly doesn't need is why the bodies were moved off the row
//     in the first place. Surfaces that do need body text fetch it by id via
//     `getBodiesByIds`, for the handful of rows that need it.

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
 * The YAML bodies for a specific set of design systems: the editor's companion
 * to `listSlimForWorkspace`.
 *
 * Every editor surface that needs body text needs it for a known, small set of
 * rows: the one being viewed, the one being downloaded, the active adapter, or
 * the handful whose `updatedAt` moved since `DesignSystemContext` last resolved
 * them. Asking for those by id reads three manifests where listing them all
 * reads 25 on every unrelated row change.
 *
 * Deliberately separate from the daemon's `getYamlByIds`, which returns row meta
 * + `yaml` only and skips ephemerals. That shape is a shipped-binary contract;
 * widening it to carry `manifestYaml` would put the editor's needs inside the
 * daemon's payload. Membership is enforced per distinct workspace, same as there.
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
 * Attach a source to a design system that has none: the missing half of
 * `repoSource` (issue #164).
 *
 * Until this existed, a design system acquired its source at creation or never.
 * Only `designSystems.create` and the import agent set `repoSource`, and nothing
 * could patch it afterwards, so anything imported from pasted YAML, an npm
 * package, a CSS bundle, or created before repo identity was recorded was
 * permanently disqualified from component editing, often with the repo sitting
 * on disk.
 *
 * This records where the source lives; it does not re-read the catalogue from
 * it. The caller is asserting that this row's components correspond to that
 * repo, and if they do not, the inline agent will hunt for components that are
 * not there. The UI says so, and a mismatched connection is fixed by
 * re-importing rather than by this.
 *
 * `kind: 'folder'` stores a display label only, never a path, as with folder
 * import (#223). The path lives on the user's machine in `folder-sources.json`,
 * written separately by the daemon's `bind_design_system_folder`. Both are
 * needed to make a folder system reachable.
 */
export const connectRepoSource = mutation({
  args: {
    workspaceId: v.id('workspaces'),
    designSystemId: v.id('designSystems'),
    source: v.union(
      v.object({ kind: v.literal('github'), repo: v.string(), ref: v.optional(v.string()) }),
      // Issue #207. A design system on any connected host, the same arm every
      // run table carries. Without it, component editing was unreachable for a
      // GitLab-hosted system even though everything downstream already resolved
      // credentials generically, because there was no way to record where the
      // source lived.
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
    // Where this design system's source lives (issue #164 decision 8, extended
    // by #244).
    //
    // Only the daemon passes this, and only for `kind: live` registrations,
    // where a local repo is the design system. Before this, `repoSource` was
    // written exclusively by the agentic brownfield importer, so component
    // editing refused every live design system with "no repo on record" even
    // though the daemon knew exactly where the repo was. That is the primary
    // local workflow, so refusing it made the feature close to unusable.
    //
    // `kind: 'folder'` stores a display label only, never a path. The path stays
    // on the machine, in `folder-sources.json`, exactly as folder import does.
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
    // Optional explicit slug. The desktop daemon's `init-live --slug X` honors
    // X locally (sidecar + per-machine registry + sync-folder filename), so the
    // Convex row must use the same slug or they diverge, and a slug divergence
    // wedges the build loop until an app restart (#183 Bug A). When omitted
    // (e.g. the `design-system create` CLI verb), the slug is derived from the
    // name as before. Always re-slugified server-side as a light kebab guard so
    // a malformed value can't land a non-slug in the row.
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
      // Manifest-managed rows reject web YAML edits, because `statecraft.yaml`
      // in the repo is the source of truth and any web edit would be silently
      // overwritten on the next publish/rebuild. `'ci'` is pushed by
      // `statecraft publish`; `'desktop'` is mirrored by the local daemon
      // (issue #49 follow-up). Use "Duplicate this design system" to fork
      // into a web-managed copy.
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
  // Non-fatal findings (issue #256). Optional and independent of `ok`: a
  // row can be `ok: true` and still carry these, meaning the build worked
  // but the manifest, or the bundle it produced, is likely not what the
  // author meant. Absent on rows written by a binary that predates the
  // field.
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
 * Publish DS validation status from one of four writers: the frontend resolver,
 * the CLI `import` flow, the tray watcher, or the daemon's periodic health
 * check. On a team server the worker runs the health check instead, through
 * `designSystemHealth.recordHealthStatus`. Agents
 * read the resulting field via `_design-systems/_status.md` to know whether a DS
 * they just wrote is usable in the canvas.
 *
 * Intentionally bypasses `assertWorkspaceWritable`, because status has to land
 * on read-only workspaces too so agents still see regressions. The
 * `checkedAt`-ordering guard stops a late, stale write clobbering a fresher
 * result; the browser, daemon and periodic check all race, and whichever saw the
 * freshest YAML should win.
 *
 * Requires `editor`, so a viewer's browser does not spray status writes when
 * viewing a workspace they cannot edit. Viewers still see whatever editor-level
 * writes produced. A viewer's call is a no-op rather than a throw: the resolver
 * that calls this is mounted in the shared workspace layout and so runs on every
 * `/w/:id/*` route for every role, and the client treats the result as
 * fire-and-forget, so throwing only logged a server error per design system on
 * each viewer page load.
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
 * Build-state mutation surface: the polling target for `statecraft live
 * status --wait`, `import --wait`, and `live build --wait`. Called by the
 * daemon's `run_live_build` at four discrete moments:
 *
 *   - `starting`: build is kicking off. Server mints a fresh `attemptId`,
 *     sets status=building, phase, clears any prior error.
 *   - `phase`:    within-build phase change (build → publish). Preserves
 *     `attemptId` so a polling client tracks "still in this build" rather
 *     than treating each poll as a new attempt. No-op if no build is in
 *     flight (lastBuild absent or already terminal), which covers
 *     out-of-order delivery without rewriting history.
 *   - `ok`:       build reached terminal success. Preserves `attemptId` +
 *     `startedAtMs` + `publisherKind`; stamps `completedAtMs`; clears
 *     `error`. If no prior `starting` was observed (daemon restart, lost
 *     message), mints a synthetic `attemptId` so the row is still
 *     queryable.
 *   - `failed`:   build reached terminal failure. Same preservation as ok,
 *     plus stores the classified `error` payload for CLI / agent
 *     consumption. The bundle pointer is not touched here; that stays with
 *     `publishLiveBundle` / `publishedBundle` so last-good keeps serving.
 *   - `cancelled`: the build stopped before it finished, for example because
 *     the app quit. Ends the attempt as failed, so `--wait` returns, without
 *     recording a failure of the member's change.
 *
 * Every update stores the caller as `userId`. The error text is cleaned of
 * home folders, URL credentials and, on the token path, the token itself,
 * before it is stored.
 *
 * Each update also keeps the caller's own row in `memberBuildFailures`,
 * which the YAML and design system pages read. See
 * `applyMemberBuildFailure`. Another member's builds never change it.
 *
 * Bypasses `assertWorkspaceWritable` deliberately, mirroring `updateStatus`:
 * a workspace on an expired trial still needs build feedback so agents see
 * regressions. Membership stays at `editor` so viewers can't spray writes.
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

export const recordBuildState = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    update: BUILD_STATE_UPDATE_SHAPE,
  },
  handler: async (ctx, { designSystemId, update }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    const { userId } = await requireMembership(ctx, row.workspaceId, 'editor');
    await recordBuildUpdate(ctx, row, userId, update);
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
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    const row = await ctx.db.get(designSystemId);
    if (!row) return;
    if (row.workspaceId !== resolved.workspaceId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }
    await requireMembershipForUser(
      ctx,
      row.workspaceId,
      resolved.userId,
      'editor',
    );
    await recordBuildUpdate(ctx, row, resolved.userId, update, [token]);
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
 * The local stack and team server run it after installing new backend
 * functions (`scripts/local/stack.mjs`). On another deployment, run
 * `npx convex run designSystems:_cleanStoredBuildText` once.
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

    const projects = await ctx.db
      .query('projects')
      .withIndex('by_workspace', (q) => q.eq('workspaceId', row.workspaceId))
      .collect();
    // Component projects don't count as "in use" (issue #164, decision 3).
    // They exist only as pending edits to this design system, so counting them
    // would make a system permanently undeletable the moment someone edited two
    // components, and the CONFLICT would name projects the user can neither
    // see on Home nor open from it. The check answers "is anyone's design work
    // using this".
    const referencing = projects.filter(
      (p) => p.designSystemId === designSystemId && p.source !== 'component-import',
    );
    if (referencing.length > 0) {
      const names = referencing
        .slice(0, 3)
        .map((p) => `"${p.name}"`)
        .join(', ');
      const suffix = referencing.length > 3 ? ` and ${referencing.length - 3} more` : '';
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'in-use',
        message: `Still used by ${referencing.length} project${referencing.length === 1 ? '' : 's'}: ${names}${suffix}.`,
      });
    }

    // The system's own component projects cascade with it. They only exist as
    // edits to this row, so keeping them would orphan them. There is no "revert
    // these first" gate, because they aren't work the user can get back to any
    // other way. Routed through the real deleter so the yjs log, snapshots,
    // presence and images all go with them rather than leaking.
    const componentProjects = projects.filter(
      (p) => p.designSystemId === designSystemId && p.source === 'component-import',
    );
    for (const p of componentProjects) {
      await deleteProjectCascade(ctx, p._id);
    }

    // Preview rows are a property of this system too (issue #164, decision 6):
    // the bundle built from its pending edits has no meaning once the parent is
    // gone, and leaving it behind would strand a row that every picker hides.
    await deletePreviewRowsFor(ctx, designSystemId);

    // Cached palette screenshots are blobs only this row's shots can reach.
    await deleteShotsFor(ctx, designSystemId);

    await deleteDesignSystemBody(ctx, designSystemId);
    await deletePersonalDevServers(ctx, designSystemId);
    await deleteMemberBuildFailures(ctx, designSystemId);
    await ctx.db.delete(designSystemId);

    if (row.bundleStorageId) {
      try {
        await ctx.storage.delete(row.bundleStorageId);
      } catch {
        // Already gone, ignore.
      }
    }
    if (row.bundleCssStorageId) {
      try {
        await ctx.storage.delete(row.bundleCssStorageId);
      } catch {
        // Already gone, ignore.
      }
    }
  },
});

/**
 * Resolve the bundle blob URLs for a design system. Called by the frontend
 * resolver when it encounters `source.url: "bundle:<id>"`. The URL itself
 * is a signed Convex Storage URL that expires, so we fetch it per-load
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
        process.env.CONVEX_SITE_URL ??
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

/**
 * Produce two presigned upload URLs, one for the JS bundle, one for the
 * optional CSS. The client (the live-source daemon / CLI publish) PUTs the
 * blobs directly to Convex Storage, then hands the returned `_storage` ids
 * to `updateBundle` / `publishLiveBundle`. Gated on editor membership so a
 * viewer cannot fill storage by generating unlimited URLs.
 */
export const generateBundleUploadUrls = mutation({
  args: { workspaceId: v.id('workspaces') },
  handler: async (ctx, { workspaceId }) => {
    await requireMembership(ctx, workspaceId, 'editor');
    const js = await ctx.storage.generateUploadUrl();
    const css = await ctx.storage.generateUploadUrl();
    return { js, css };
  },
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
  handler: async (ctx, { workspaceId, count }) => {
    await requireMembership(ctx, workspaceId, 'editor');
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
  },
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
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
    };

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    try {
      await requireMembership(ctx, row.workspaceId, 'editor');
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-reimport' });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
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
      bundleBytes: jsMeta.size,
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
    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
  },
});

// Quick check that a YAML body declares `source.kind === 'live'`. Done with
// a line scan rather than a full YAML parse because Convex mutations run in a
// constrained V8 environment without the `yaml` lib, and the daemon-side
// authoring path is the only writer here so the YAML shape is predictable.
// Recognises both spellings:
//   - `source.kind: live` (parsed form)
//   - `source.live: true` (shorthand)
// Scoped to the `source:` block so a stray `live: true` elsewhere in the
// YAML can't trick the check.
export function yamlIsLiveSource(yaml: string): boolean {
  let inSource = false;
  for (const line of yaml.split('\n')) {
    // Top-level keys start at column 0 with a letter.
    if (/^[A-Za-z]/.test(line)) {
      if (/^source\s*:/.test(line)) {
        inSource = true;
        continue;
      }
      if (inSource) return false; // exited the source block without a match
      continue;
    }
    if (!inSource) continue;
    if (/^\s*kind\s*:\s*live\b/.test(line)) return true;
    if (/^\s*live\s*:\s*true\b/.test(line)) return true;
  }
  return false;
}

/**
 * Continuous-publish entry point for `kind: live` design systems. Called by
 * the daemon's build-and-publish loop after each successful esbuild run:
 * the daemon uploads the new JS (and optional CSS) blobs via the existing
 * `generateBundleUploadUrls` flow, then calls this mutation with the storage
 * ids + content hashes.
 *
 * Behaves like `updateBundle` for the storage-pointer rotation (patch-before-
 * delete so concurrent renders never see a broken reference, blob size caps
 * mirror the importer) and additionally writes `publishedBundle` metadata
 * for surfacing in `_status.md`. The `publishedBy` field is taken from the
 * authenticated caller and never trusted from a client arg.
 *
 * Rejects on rows whose YAML isn't `kind: live` so a mis-routed daemon can't
 * silently overwrite an npm/url/host design system's bundle pointer. Rejects
 * on the same builtin guard `updateBundle` uses.
 */
export const publishLocalBundle = mutation({
  args: {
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
  },
  handler: async (
    ctx,
    { designSystemId, bundleStorageId, bundleCssStorageId, jsHash, cssHash, bundleExports },
  ) => {
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
    };

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    let member;
    try {
      member = await requireMembership(ctx, row.workspaceId, 'editor');
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-publish-local' });
    }

    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'publishLocalBundle is only valid for design systems with source.kind: live.',
      });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;
    const now = Date.now();


    await ctx.db.patch(designSystemId, {
      bundleStorageId,
      bundleCssStorageId,
      bundleBytes: jsMeta.size,
      bundleCssBytes: cssBytes,
      bundleExports: bundleExports ?? row.bundleExports,
      publishedBundle: {
        jsHash,
        cssHash,
        cssBytes,
        publishedAt: now,
        publishedBy: member.userId,
        publisherKind: 'desktop',
      },
      updatedAt: now,
    });

    // Patch-before-delete: the new blobs are live before the old ones
    // disappear, so a concurrent render can never see a broken reference.
    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
  },
});

/**
 * Token-authed sibling of `generateBundleUploadUrls`. CI publishers don't have
 * a Convex Auth session; they present a `workspaceApiTokens` bearer token,
 * which resolves to the token creator's userId. The presigned URLs and
 * downstream `publishLocalBundleViaToken` mutation use that resolved userId
 * for membership checks, so a leaked token can only publish to design systems
 * in its own workspace and stops working when its creator leaves the
 * workspace.
 */
export const generateBundleUploadUrlsViaToken = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    await requireMembershipForUser(
      ctx,
      resolved.workspaceId,
      resolved.userId,
      'editor',
    );
    const js = await ctx.storage.generateUploadUrl();
    const css = await ctx.storage.generateUploadUrl();
    return { js, css };
  },
});

/**
 * Token-authed sibling of `generateBundleAssetUploadUrls` (CI publish path).
 */
export const generateBundleAssetUploadUrlsViaToken = mutation({
  args: { token: v.string(), count: v.number() },
  handler: async (ctx, { token, count }) => {
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    await requireMembershipForUser(
      ctx,
      resolved.workspaceId,
      resolved.userId,
      'editor',
    );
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
  },
});

/**
 * Token-authed sibling of `publishLocalBundle`. Same body and same guarantees
 * (membership, builtin / non-local rejection, blob size caps,
 * patch-before-delete), but the caller authenticates via
 * a `workspaceApiTokens` bearer token rather than a Convex Auth session.
 * Stamps `publisherKind: 'ci'` + `publisherTokenId` on the published bundle
 * so the desktop daemon's `_status.md` can render "Bundle rotated by CI at
 * HH:MM" instead of the generic "another machine" label, and so revocations
 * can be traced back to specific tokens.
 *
 * The `designSystem`'s `workspaceId` must match the token's `workspaceId`, so
 * a token leaked into a different workspace's CI cannot rotate that
 * workspace's design systems even if the leaker knows the `designSystemId`.
 */
export const publishLocalBundleViaToken = mutation({
  args: {
    token: v.string(),
    designSystemId: v.id('designSystems'),
    bundleStorageId: v.id('_storage'),
    bundleCssStorageId: v.optional(v.id('_storage')),
    jsHash: v.string(),
    cssHash: v.optional(v.string()),
    bundleExports: v.optional(v.array(v.string())),
  },
  handler: async (
    ctx,
    { token, designSystemId, bundleStorageId, bundleCssStorageId, jsHash, cssHash, bundleExports },
  ) => {
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
    };

    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    }

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    if (row.workspaceId !== resolved.workspaceId) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }

    try {
      await requireMembershipForUser(
        ctx,
        row.workspaceId,
        resolved.userId,
        'editor',
      );
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-publish-local' });
    }

    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'publishLocalBundleViaToken is only valid for design systems with source.kind: live.',
      });
    }

    // CI-managed rows reject the legacy mutation. See the equivalent
    // guard in `publishLiveBundleViaToken` above.
    if (row.manifestSource === 'ci') {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'v2-managed',
        message: 'This design system is managed by statecraft publish v2 (manifest in the repo). Upgrade your CI binary.',
      });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;
    const now = Date.now();


    await ctx.db.patch(designSystemId, {
      bundleStorageId,
      bundleCssStorageId,
      bundleBytes: jsMeta.size,
      bundleCssBytes: cssBytes,
      bundleExports: bundleExports ?? row.bundleExports,
      publishedBundle: {
        jsHash,
        cssHash,
        cssBytes,
        publishedAt: now,
        publishedBy: resolved.userId,
        publisherKind: 'ci',
        publisherTokenId: resolved.tokenId,
      },
      updatedAt: now,
    });

    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
  },
});

/**
 * `publishLocalBundle` under its post-rename name. Behaviour is identical:
 * same args, same membership / writable / builtin / non-live guards, same
 * patch-before-delete blob rotation, same `publisherKind: 'desktop'` stamp.
 * Only the function name changes, plus an error string referencing the new
 * spelling.
 *
 * Why both names exist: see the rename plan. `publishLocalBundle` stays as a
 * back-compat entry point for CLI binaries pinned to the old API name until
 * the hard-cutover follow-up PR retires it.
 */
export const publishLiveBundle = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    bundleStorageId: v.id('_storage'),
    bundleCssStorageId: v.optional(v.id('_storage')),
    jsHash: v.string(),
    cssHash: v.optional(v.string()),
    bundleExports: v.optional(v.array(v.string())),
    // Stripped manifest YAML (build/CI blocks removed) the daemon mirrors
    // onto the row so `scope:`/`components:` edits in `statecraft.yaml` reach
    // the canvas palette (issue #49 follow-up). When present the row's `yaml`
    // is overwritten and `manifestSource` flips to `'desktop'` (editor
    // read-only). Absent for an un-upgraded daemon → today's bundle-only
    // behaviour, leaving `yaml`/`manifestSource` untouched.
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
  handler: async (
    ctx,
    {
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
    },
  ) => {
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
      // Multi-asset: drop every freshly uploaded chunk too (the entry + css
      // are handled above, so skip them).
      for (const a of bundleAssets ?? []) {
        if (a.storageId === bundleStorageId || a.storageId === bundleCssStorageId) {
          continue;
        }
        try {
          await ctx.storage.delete(a.storageId);
        } catch {
          // Ignore.
        }
      }
    };

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    let member;
    try {
      member = await requireMembership(ctx, row.workspaceId, 'editor');
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-publish-live' });
    }

    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'publishLiveBundle is only valid for design systems with source.kind: live.',
      });
    }
    if (yaml !== undefined && !yamlIsLiveSource(yaml)) {
      await cleanupNew();
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-flip',
        message: 'publishLiveBundle: the mirrored manifest YAML must declare source: { kind: live }.',
      });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;
    const now = Date.now();

    // Multi-asset (code-split / Web Worker) validation. Returns null for the
    // single-file path. Runs after the entry + css blob checks above and uses
    // `cleanupNew`, so a failure drops every freshly uploaded chunk.
    const multi = await validateMultiAssetUpload(
      ctx,
      { bundleStorageId, bundleAssets, bundleEntryPath, bundleContentHash },
      cleanupNew,
    );


    await ctx.db.patch(designSystemId, {
      bundleStorageId,
      bundleCssStorageId,
      // For a multi-asset bundle `bundleBytes` carries the non-CSS total (entry
      // + worker + chunks) and `bundleCssBytes` the CSS, so the two sum to the
      // true on-disk size. `bundleAssets`/`bundleEntryPath`/
      // `bundleContentHash` are set for multi-asset and cleared (undefined) for
      // single-file so a DS that drops its worker reverts to one-file cleanly.
      bundleBytes: multi ? multi.totalBytes - (cssBytes ?? 0) : jsMeta.size,
      bundleCssBytes: cssBytes,
      bundleAssets: multi ? multi.assets : undefined,
      bundleEntryPath: multi ? bundleEntryPath : undefined,
      bundleContentHash: multi ? bundleContentHash : undefined,
      bundleExports: bundleExports ?? row.bundleExports,
      ...(packageExports !== undefined ? { packageExports } : {}),
      // Mirror the stripped manifest onto the row and flip to manifest-
      // managed when the daemon sends it (issue #49 follow-up), so
      // `scope:`/`components:` edits in `statecraft.yaml` reach the palette.
      // Absent → an older daemon → leave `yaml`/`manifestSource` untouched.
      ...(yaml !== undefined ? { manifestSource: 'desktop' as const } : {}),
      ...(hasFrame !== undefined ? { hasFrame } : {}),
      publishedBundle: {
        jsHash,
        cssHash,
        cssBytes,
        publishedAt: now,
        publishedBy: member.userId,
        publisherKind: 'desktop',
      },
      updatedAt: now,
    });
    // `yaml` is absent when an older daemon publishes. Mirror the row's
    // conditional exactly, or a legacy publish would blank the stored body.
    if (yaml !== undefined || manifestYaml !== undefined) {
      await writeDesignSystemBody(ctx, designSystemId, { yaml, manifestYaml });
    }

    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
    // Multi-asset prior generation: drop the rest of the previous build's
    // chunks (entry + css already handled above).
    for (const a of row.bundleAssets ?? []) {
      if (a.storageId === priorJs || a.storageId === priorCss) continue;
      try {
        await ctx.storage.delete(a.storageId);
      } catch {
        // Ignore.
      }
    }
  },
});

/**
 * Desktop sibling of `updateManifestViaToken` (the CI manifest-only path).
 * Called by the daemon on a no-op rebuild, where the bundle bytes matched the
 * row's current hash so nothing rotated, but the engineer may have edited
 * `scope:`/`components:`/`name:`/providers in `statecraft.yaml` (those are
 * metadata, not compiled into the bundle, so they always produce a no-op
 * build). Mirrors the stripped manifest onto the row and stamps
 * `manifestSource: 'desktop'` so the palette updates and the editor stays
 * read-only. No storage upload, no `publishedBundle` shift.
 *
 * Idempotent: returns without patching when the stored body already matches, so
 * repeated no-op rebuilds don't churn `updatedAt`.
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
    // Repo-relative path to the manifest that builds this design system
    // (issue #164, decision 8). Component editing's preview build spawns the
    // real `statecraft publish` inside a clone and has to be told where the
    // manifest is; without this it assumed `statecraft.yaml` at the repo root,
    // which is a convention rather than a guarantee, and a wrong guess fails
    // the build with a confusing "no manifest" rather than saying we looked in
    // the wrong place. Optional: older binaries don't send it, and an absent
    // value must never overwrite a known one.
    manifestPath: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { designSystemId, yaml, manifestYaml, bundleExports, hasFrame, manifestPath },
  ) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) {
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    await requireMembership(ctx, row.workspaceId, 'editor');

    if (row.builtinKey) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-manifest-push' });
    }
    if (!yamlIsLiveSource(yaml)) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-required',
        message: 'pushLiveManifest: the manifest must declare source: { kind: live }.',
      });
    }
    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'pushLiveManifest is only valid for design systems with source.kind: live.',
      });
    }

    // Idempotence guard: nothing to do when the row already matches what we'd
    // write, meaning same YAML, already manifest-managed, and the exports list
    // unchanged. The daemon always sends `bundleExports` (so an
    // `=== undefined` check never fired); compare it against the stored value
    // instead, treating "not sent" as "no change". This avoids `updatedAt`
    // churn (and the attendant `--wait`/status noise) on repeated no-op
    // rebuilds, such as the resume-on-startup rebuild every time the daemon
    // launches.
    const exportsUnchanged =
      bundleExports === undefined ||
      JSON.stringify(bundleExports) === JSON.stringify(row.bundleExports ?? []);
    // A frame add/remove changes nothing else observable on the row (build
    // config is stripped, `frameComponent` is filtered out of exports), so
    // it must be part of the "unchanged?" check or it'd never propagate.
    const frameUnchanged =
      hasFrame === undefined || hasFrame === (row.hasFrame ?? false);
    const manifestPathUnchanged =
      manifestPath === undefined || manifestPath === row.manifestPath;
    const storedBody = await readDesignSystemBody(ctx, row);
    const manifestYamlUnchanged =
      manifestYaml === undefined || manifestYaml === storedBody.manifestYaml;
    if (
      storedBody.yaml === yaml &&
      row.manifestSource === 'desktop' &&
      exportsUnchanged &&
      frameUnchanged &&
      manifestYamlUnchanged &&
      manifestPathUnchanged
    ) {
      return;
    }

    await ctx.db.patch(designSystemId, {
      manifestSource: 'desktop',
      ...(bundleExports !== undefined ? { bundleExports } : {}),
      ...(hasFrame !== undefined ? { hasFrame } : {}),
      ...(manifestPath !== undefined ? { manifestPath } : {}),
      updatedAt: Date.now(),
    });
    await writeDesignSystemBody(ctx, designSystemId, { yaml, manifestYaml });
  },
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
    designSystemId: v.id('designSystems'),
    bundleStorageId: v.id('_storage'),
    bundleCssStorageId: v.optional(v.id('_storage')),
    jsHash: v.string(),
    cssHash: v.optional(v.string()),
    // Optional export list; older CLI binaries don't send it. New
    // binaries call `publishLiveManifestViaToken` instead, which always
    // sends both the YAML and the exports together; this legacy entry
    // point is kept only for back-compat.
    bundleExports: v.optional(v.array(v.string())),
  },
  handler: async (
    ctx,
    { token, designSystemId, bundleStorageId, bundleCssStorageId, jsHash, cssHash, bundleExports },
  ) => {
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
    };

    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    }

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    if (row.workspaceId !== resolved.workspaceId) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }

    try {
      await requireMembershipForUser(
        ctx,
        row.workspaceId,
        resolved.userId,
        'editor',
      );
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-publish-live' });
    }

    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'publishLiveBundleViaToken is only valid for design systems with source.kind: live.',
      });
    }

    // CI-managed rows reject the legacy mutation: once the engineer has
    // ejected to a repo manifest and switched their CI to
    // `publishLiveManifestViaToken`, an older binary running in parallel
    // would otherwise rotate the bundle without rewriting the YAML and
    // the row's manifest would diverge from the repo. Refuse and point at
    // the upgrade.
    if (row.manifestSource === 'ci') {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'v2-managed',
        message: 'This design system is managed by statecraft publish v2 (manifest in the repo). Upgrade your CI binary.',
      });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;
    const now = Date.now();


    await ctx.db.patch(designSystemId, {
      bundleStorageId,
      bundleCssStorageId,
      bundleBytes: jsMeta.size,
      bundleCssBytes: cssBytes,
      bundleExports: bundleExports ?? row.bundleExports,
      publishedBundle: {
        jsHash,
        cssHash,
        cssBytes,
        publishedAt: now,
        publishedBy: resolved.userId,
        publisherKind: 'ci',
        publisherTokenId: resolved.tokenId,
      },
      updatedAt: now,
    });

    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
  },
});

/**
 * Repo-authored manifest publish: the v2 CI entry point. Replaces the
 * legacy `publishLiveBundleViaToken` (bundle-only) + `autoPopulateScopeViaToken`
 * (scope-only, one-shot, dumps every export) split with a single atomic
 * mutation that takes the manifest YAML, the bundle blobs, and the bundle's
 * named exports together. Stamps `manifestSource: 'ci'` so the editor flips
 * read-only and rejects web YAML writes; stamps `bundleExports` so the sync
 * folder can render `_design-systems/<slug>.exports.txt` for agents
 * authoring `scope:`.
 *
 * Engineer's workflow:
 *   1. Hand-author `statecraft.yaml` (or download one from a DS-import run
 *      in the editor). Commit it to the repo. PR review the manifest.
 *   2. CI runs `statecraft publish --manifest packages/foo/statecraft.yaml
 *      --slug foo --token $STATECRAFT_TOKEN`. First publish bootstraps the
 *      `designSystems` row from the manifest via
 *      `bootstrapDesignSystemForToken`; subsequent publishes resolve the
 *      existing row and rotate the bundle here.
 *   3. The mutation here writes YAML + bundle pointer + bundleExports +
 *      `manifestSource: 'ci'` in one transaction.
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
  handler: async (
    ctx,
    {
      token,
      designSystemId,
      yaml,
      manifestYaml,
      bundleExports,
      packageExports,
      bundleStorageId,
      bundleCssStorageId,
      jsHash,
      cssHash,
      hasFrame,
      bundleAssets,
      bundleEntryPath,
      bundleContentHash,
    },
  ) => {
    const cleanupNew = async () => {
      try {
        await ctx.storage.delete(bundleStorageId);
      } catch {
        // Ignore.
      }
      if (bundleCssStorageId) {
        try {
          await ctx.storage.delete(bundleCssStorageId);
        } catch {
          // Ignore.
        }
      }
      // Multi-asset: drop every freshly uploaded chunk too (entry + css above).
      for (const a of bundleAssets ?? []) {
        if (a.storageId === bundleStorageId || a.storageId === bundleCssStorageId) {
          continue;
        }
        try {
          await ctx.storage.delete(a.storageId);
        } catch {
          // Ignore.
        }
      }
    };

    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    }

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      await cleanupNew();
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    if (row.workspaceId !== resolved.workspaceId) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }

    // PR-review v2 token-scope binding. Tokens minted by
    // `prReviewRuns._mintEphemeralPublishTokenFromHttp` carry a
    // `boundDesignSystemId` field tying them to exactly one ephemeral DS row.
    // Enforce here so a leaked ephemeral token can republish that row and
    // nothing else; canonical DS rows and other ephemerals are safe. Tokens
    // without the field set (canonical CI publishes via the customer's
    // STATECRAFT_TOKEN) keep the same workspace-scoped behaviour as before.
    const tokenRow = await ctx.db.get(resolved.tokenId);
    if (!tokenRow?.scopes?.includes('bundle:publish')) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:bundle:publish' });
    }
    if (tokenRow.boundDesignSystemId && tokenRow.boundDesignSystemId !== designSystemId) {
      await cleanupNew();
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-design-system',
        message: `Token is bound to design system ${tokenRow.boundDesignSystemId} — refusing to publish to ${designSystemId}`,
      });
    }

    try {
      await requireMembershipForUser(
        ctx,
        row.workspaceId,
        resolved.userId,
        'editor',
      );
    } catch (err) {
      await cleanupNew();
      throw err;
    }

    if (row.builtinKey) {
      await cleanupNew();
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-manifest-publish' });
    }

    // The manifest itself must declare `kind: live`, because the CI flow is
    // explicitly for repos producing a live bundle. We line-scan the incoming
    // YAML rather than the row's existing one, so an engineer can't sneak a
    // manifest that flips the source kind through a CI publish.
    if (!yamlIsLiveSource(yaml)) {
      await cleanupNew();
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-required',
        message: 'publishLiveManifestViaToken: the manifest must declare source: { kind: live }.',
      });
    }
    // The row must also be `kind: live`, as defence in depth against a
    // misrouted slug pointing at e.g. an npm-source row.
    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      await cleanupNew();
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'publishLiveManifestViaToken is only valid for design systems with source.kind: live.',
      });
    }

    const jsMeta = await ctx.storage.getMetadata(bundleStorageId);
    if (!jsMeta || overCap(jsMeta.size, bundleByteLimits().jsMaxBytes)) {
      await cleanupNew();
      if (!jsMeta) {
        throwAppError('NOT_FOUND', { resource: 'bundle-upload' });
      }
      throwAppError('VALIDATION', {
        resource: 'bundle-upload',
        hint: 'js-too-large',
        message: `Bundle too large — exceeds ${capMb(bundleByteLimits().jsMaxBytes)} MB limit`,
      });
    }
    let cssBytes: number | undefined;
    if (bundleCssStorageId) {
      const cssMeta = await ctx.storage.getMetadata(bundleCssStorageId);
      if (!cssMeta || overCap(cssMeta.size, bundleByteLimits().cssMaxBytes)) {
        await cleanupNew();
        if (!cssMeta) {
          throwAppError('NOT_FOUND', { resource: 'bundle-css-upload' });
        }
        throwAppError('VALIDATION', {
          resource: 'bundle-css-upload',
          hint: 'css-too-large',
          message: `Bundle CSS too large — exceeds ${capMb(bundleByteLimits().cssMaxBytes)} MB limit`,
        });
      }
      cssBytes = cssMeta.size;
    }

    const priorJs = row.bundleStorageId;
    const priorCss = row.bundleCssStorageId;
    const now = Date.now();

    // Multi-asset (code-split / Web Worker) validation, see the desktop
    // `publishLiveBundle`. Returns null for the single-file path.
    const multi = await validateMultiAssetUpload(
      ctx,
      { bundleStorageId, bundleAssets, bundleEntryPath, bundleContentHash },
      cleanupNew,
    );


    await ctx.db.patch(designSystemId, {
      bundleStorageId,
      bundleCssStorageId,
      // Multi-asset: `bundleBytes` is the non-CSS total so the two sum to the
      // true on-disk size; the manifest fields are set for multi-asset and
      // cleared (undefined) for single-file.
      bundleBytes: multi ? multi.totalBytes - (cssBytes ?? 0) : jsMeta.size,
      bundleCssBytes: cssBytes,
      bundleAssets: multi ? multi.assets : undefined,
      bundleEntryPath: multi ? bundleEntryPath : undefined,
      bundleContentHash: multi ? bundleContentHash : undefined,
      bundleExports,
      ...(packageExports !== undefined ? { packageExports } : {}),
      manifestSource: 'ci',
      ...(hasFrame !== undefined ? { hasFrame } : {}),
      publishedBundle: {
        jsHash,
        cssHash,
        cssBytes,
        publishedAt: now,
        publishedBy: resolved.userId,
        publisherKind: 'ci',
        publisherTokenId: resolved.tokenId,
      },
      updatedAt: now,
    });
    await writeDesignSystemBody(ctx, designSystemId, { yaml, manifestYaml });

    if (priorJs) {
      try {
        await ctx.storage.delete(priorJs);
      } catch {
        // Ignore.
      }
    }
    if (priorCss) {
      try {
        await ctx.storage.delete(priorCss);
      } catch {
        // Ignore.
      }
    }
    // Multi-asset prior generation: drop the rest of the previous build's
    // chunks (entry + css already handled above).
    for (const a of row.bundleAssets ?? []) {
      if (a.storageId === priorJs || a.storageId === priorCss) continue;
      try {
        await ctx.storage.delete(a.storageId);
      } catch {
        // Ignore.
      }
    }
  },
});

/**
 * Manifest-only sibling of `publishLiveManifestViaToken`. Used by
 * `statecraft publish` when the bundle hash matches the row's current
 * `publishedBundle.jsHash`. The bytes don't need to rotate, but the
 * engineer's YAML edits (scope, components, name, providers, …) still
 * need to land. Rewriting only the manifest fields costs nothing extra:
 * no storage upload, no GC of prior bundle blobs, no `publishedBundle`
 * timestamp shift.
 *
 * Same auth + workspace + kind checks as the full publish mutation.
 * Idempotently re-stamps `manifestSource: 'ci'` so a row that was
 * created via `import` and is being CI-published for the first time
 * still flips read-only even when the first publish happens to hit a
 * matching bundle hash.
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
    // Repo-relative manifest path (issue #164, decision 8); see the same arg
    // on `pushLiveManifest`. Optional, and an absent value never clears a
    // known one: an older CI binary must not erase what the desktop daemon
    // recorded.
    manifestPath: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { token, designSystemId, yaml, manifestYaml, bundleExports, packageExports, hasFrame, manifestPath },
  ) => {
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) {
      throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    }

    const row = await ctx.db.get(designSystemId);
    if (!row) {
      throwAppError('NOT_FOUND', { resource: 'design-system' });
    }

    if (row.workspaceId !== resolved.workspaceId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row.slug}' is not in this token's workspace`,
      });
    }

    await requireMembershipForUser(
      ctx,
      row.workspaceId,
      resolved.userId,
      'editor',
    );

    if (row.builtinKey) {
      throwAppError('CONFLICT', { resource: 'design-system', hint: 'builtin-immutable-manifest-publish' });
    }

    if (!yamlIsLiveSource(yaml)) {
      throwAppError('VALIDATION', {
        resource: 'design-system',
        hint: 'manifest-source-required',
        message: 'updateManifestViaToken: the manifest must declare source: { kind: live }.',
      });
    }
    if (!yamlIsLiveSource((await readDesignSystemBody(ctx, row)).yaml)) {
      throwAppError('CONFLICT', {
        resource: 'design-system',
        hint: 'wrong-source-kind',
        message: 'updateManifestViaToken is only valid for design systems with source.kind: live.',
      });
    }

    await ctx.db.patch(designSystemId, {
      bundleExports,
      ...(packageExports !== undefined ? { packageExports } : {}),
      manifestSource: 'ci',
      ...(hasFrame !== undefined ? { hasFrame } : {}),
      ...(manifestPath !== undefined ? { manifestPath } : {}),
      updatedAt: Date.now(),
    });
    await writeDesignSystemBody(ctx, designSystemId, { yaml, manifestYaml });
  },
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
 * Token-authed bootstrap for `statecraft publish` first-publish path. When the
 * CLI's `resolveDesignSystemForToken` returns null (no row at this slug in the
 * token's workspace), the CLI calls this to insert an empty-but-claimed row,
 * then re-resolves and runs the existing publish flow against it.
 *
 * The row is intentionally bare: `yaml`, `name`, `slug`, `framework`,
 * `manifestSource: 'ci'`. Bundle fields are absent and filled by the
 * subsequent `publishLiveManifestViaToken` call. If publish fails after
 * bootstrap, the row stays empty, which is survivable and retryable (it
 * matches the failure-as-noop principle the daemon already follows).
 *
 * Same workspace / entitlement / kind:live gates as `publishLiveManifestViaToken`.
 * Refuses tokens bound to a specific DS (PR-review ephemerals can't bootstrap
 * new rows). Idempotent on slug collisions: it returns the existing row's id
 * so concurrent first-publishes and editor/CI races don't fail.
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
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) {
      throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    }
    const tokenRow = await ctx.db.get(resolved.tokenId);
    if (!tokenRow?.scopes?.includes('bundle:publish')) {
      throwAppError('TOKEN_INVALID', { hint: 'missing-scope:bundle:publish' });
    }
    if (tokenRow.boundDesignSystemId) {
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
        message: 'bootstrapDesignSystemForToken: the manifest must declare source: { kind: live }.',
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
 * Convex id error). Surfaces no information for unknown / mismatched tokens.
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
// Dev helpers (admin-invoked via `npx convex run`). Used by the PR-review
// ephemeral-DS smoke-test recipe in services/journey-worker/SMOKE_TEST.md.
// -----------------------------------------------------------------------------

// Seeds a stub canonical DS row for the workspace. Used when the smoke test
// runs against a dev deployment that has no real DS yet. The row carries
// `manifestSource: 'ci'` + a minimal `generatedStatecraftYaml` so the
// ephemeral DS path's reads (in `prepareImportDesignSystemRow` and the
// detect-DS-diff fallback) have a non-empty value to work with. Caller
// supplies a slug to keep this idempotent across re-runs of the recipe.
// Mirrors `listForWorkspace`'s row-filtering logic without the user-auth
// gate. Lets smoke tests verify that ephemeral PR-scoped DS rows really
// are hidden from the picker without standing up an authenticated CLI
// session. Pure read, no writes.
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
 * Make the manifest's `repo:` block the design system's repository, and fetch
 * it when it changed. With no block, a repository the manifest set earlier
 * stays, but the editor may change it again.
 */
async function applyManifestRepo(
  ctx: MutationCtx,
  row: Doc<'designSystems'>,
  userId: Id<'users'>,
  repo: { url: string; branch?: string } | null,
  manifestPath: string | undefined,
): Promise<void> {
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

/** Save the manifest's `repo:` block. Called by the desktop app after a publish. */
export const setRepoFromManifest = mutation({
  args: {
    designSystemId: v.id('designSystems'),
    repo: v.union(MANIFEST_REPO, v.null()),
    manifestPath: v.optional(v.string()),
  },
  handler: async (ctx, { designSystemId, repo, manifestPath }) => {
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    const member = await requireMembership(ctx, row!.workspaceId, 'editor');
    await applyManifestRepo(ctx, row!, member.userId, repo, manifestPath);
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
    const resolved = await resolveBearerToken(ctx, token);
    if (!resolved) throwAppError('TOKEN_INVALID', { hint: 'revoked-or-unknown' });
    const row = await ctx.db.get(designSystemId);
    if (!row) throwAppError('NOT_FOUND', { resource: 'design-system' });
    if (row!.workspaceId !== resolved!.workspaceId) {
      throwAppError('TOKEN_INVALID', {
        hint: 'wrong-workspace',
        message: `Design system '${row!.slug}' is not in this token's workspace`,
      });
    }
    await requireMembershipForUser(ctx, row!.workspaceId, resolved!.userId, 'editor');
    await applyManifestRepo(ctx, row!, resolved!.userId, repo, manifestPath);
  },
});
