import { defineSchema, defineTable } from '../server/runtime/server';
import { v } from '../server/runtime/values';
import { authTables } from '../server/auth/index';
import { gitRepoSourceFields } from './repoSourceFields';
import { runsTableValidator, runTurnFields } from './runFields';

const reachCheck = v.object({ ok: v.boolean(), detail: v.optional(v.string()) });

// What the launcher found when it last checked the server. See serverSetup.ts.
export const serverSetupReport = v.object({
  checkedAt: v.number(),
  version: v.string(),
  // Plain sentences, the same as the "Setup check:" lines in the server log.
  problems: v.array(v.string()),
  editor: reachCheck,
  canvas: reachCheck,
  smtp: v.optional(reachCheck),
  worker: v.boolean(),
  relay: v.boolean(),
  parallelRuns: v.number(),
});

// Where a project was deleted.
export const TRASHED_FROM = v.union(
  v.literal('app'),
  v.literal('folder'),
  v.literal('cli'),
  v.literal('agent'),
);

export default defineSchema({
  ...authTables,

  workspaces: defineTable({
    name: v.string(),
    slug: v.string(),
    createdBy: v.id('users'),
    // Workspace defaults for canvas Group / Flex Group / Text actions.
    // Projects inherit these unless overridden; absent falls back to `<div>` / `<p>`.
    groupComponent: v.optional(v.string()),
    flexGroupComponent: v.optional(v.string()),
    textComponent: v.optional(v.string()),
  }).index('by_slug', ['slug']),

  workspaceMembers: defineTable({
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    role: v.union(v.literal('owner'), v.literal('editor'), v.literal('viewer')),
    invitedBy: v.optional(v.id('users')),
  })
    .index('by_workspace', ['workspaceId'])
    .index('by_user', ['userId'])
    .index('by_workspace_user', ['workspaceId', 'userId']),

  workspaceInvites: defineTable({
    workspaceId: v.id('workspaces'),
    email: v.string(),
    role: v.union(v.literal('editor'), v.literal('viewer')),
    invitedBy: v.id('users'),
    token: v.string(),
    acceptedAt: v.optional(v.number()),
  })
    .index('by_token', ['token'])
    .index('by_email', ['email'])
    .index('by_workspace', ['workspaceId'])
    .index('by_invited_by', ['invitedBy']),

  // Reusable team join links (at most one per workspace + role: editor/viewer).
  // No expiry or use cap; revoking deletes the row and refreshing replaces it.
  // `token` is stored in plaintext so the Members page can re-display active links.
  workspaceJoinLinks: defineTable({
    workspaceId: v.id('workspaces'),
    token: v.string(),
    role: v.union(v.literal('editor'), v.literal('viewer')),
    createdBy: v.id('users'),
  })
    .index('by_token', ['token'])
    // `by_workspace` stays for the delete cascade, which wants every row.
    .index('by_workspace', ['workspaceId'])
    .index('by_workspace_role', ['workspaceId', 'role']),

  projects: defineTable({
    workspaceId: v.id('workspaces'),
    slug: v.string(),
    name: v.string(),
    goal: v.string(),
    // Free-text project description (formerly `constraints`). Readers fall back
    // to `constraints` when `description` is absent.
    description: v.optional(v.string()),
    constraints: v.optional(v.string()),
    designSystemId: v.string(),
    version: v.number(),
    // Denormalized state/transition counts for Home list summaries so list
    // queries never materialize a project just to count. Updated by `create`,
    // editor checkpoints (`update`), `rebaseFramework`, `flushProjectBody`,
    // and `yjsUpdates.append`. Optional for back-compat; readers default to 0.
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    createdBy: v.id('users'),
    updatedAt: v.number(),
    // Authoring framework for all states in this project (determines live runtime
    // and AST module). Optional for back-compat; readers treat absent as 'react'.
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    // High-entropy opaque slug for public play URLs (`play.{domain}/p/<shareSlug>/s/<stateId>`).
    // Play viewer only accepts this slug, never `_id`, so editor URLs cannot be turned into play URLs.
    // Optional for back-compat until `projects:migrateAddShareSlug` backfills existing rows.
    shareSlug: v.optional(v.string()),
    // Provenance tag set at create time. Optional for back-compat; absent renders no badge.
    source: v.optional(
      v.union(
        v.literal('manual'),
        v.literal('journey-import'),
        v.literal('pr-review'),
        // Frames recreated from a Figma file via Import-from-Figma.
        v.literal('figma-import'),
        // Rebuilt from a live web page captured via Trace in the workspace's DS.
        v.literal('trace'),
        // Design-system component opened for editing. Its frames are variants and
        // the project itself is the pending edit (deleting it = Revert to Live).
        // Hidden from Home but kept in `listAllAccessible` so the sync daemon
        // materializes its folder.
        v.literal('component-import'),
      ),
    ),
    // Set when `source === 'pr-review'`. Links to the originating PR and lets
    // subsequent PR-review pushes match prior projects.
    prContext: v.optional(
      v.object({
        repo: v.string(),
        prNumber: v.number(),
        // Absent defaults to github.com.
        provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
        host: v.optional(v.string()),
      }),
    ),
    // Set when `source === 'component-import'`. Row existence is the pending-edit state.
    componentContext: v.optional(
      v.object({
        designSystemId: v.id('designSystems'),
        componentName: v.string(),
        // Repo-relative file path for outbound writes (not a version marker).
        componentSourcePath: v.string(),
      }),
    ),
    // Timestamp of the last frame change, updated on every log append so it
    // survives compaction. Component-edit runs compare it to preserve concurrent edits.
    contentChangedAt: v.optional(v.number()),
    // Set while the project is in Trash. See lib/trash.ts.
    trashedAt: v.optional(v.number()),
    trashedBy: v.optional(v.id('users')),
    trashedFrom: v.optional(TRASHED_FROM),
    // The set it was deleted in, so Undo leaves a later delete alone.
    trashBatch: v.optional(v.string()),
  })
    .index('by_workspace', ['workspaceId'])
    .index('by_workspace_trashed', ['workspaceId', 'trashedAt'])
    .index('by_workspace_slug', ['workspaceId', 'slug'])
    .index('by_share_slug', ['shareSlug'])
    .index('by_design_system', ['designSystemId'])
    // Enforces one project per component and backs the Edit-vs-Open lookup.
    .index('by_component', ['componentContext.designSystemId', 'componentContext.componentName']),


  // One set of deletes, for Undo. Holds IDs only. Kept until the workspace is
  // deleted, so that repeating a call never deletes a restored item again.
  trashBatches: defineTable({
    batchId: v.string(),
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    from: TRASHED_FROM,
    projectIds: v.array(v.id('projects')),
    /** Frames whose files were deleted on disk. */
    frames: v.optional(v.array(v.object({ projectId: v.id('projects'), frameId: v.string() }))),
    undoneAt: v.optional(v.number()),
  })
    .index('by_batch', ['batchId'])
    .index('by_workspace', ['workspaceId']),

  // A frame's history: code that was replaced, so a person can restore it.
  frameVersions: defineTable({
    projectId: v.id('projects'),
    frameId: v.string(),
    name: v.string(),
    code: v.string(),
    // When, by whom and where this code was written, if known.
    changedAt: v.optional(v.number()),
    changedBy: v.optional(v.string()),
    source: v.union(v.literal('app'), v.literal('file'), v.literal('agent')),
    savedAt: v.number(),
    /** A newer change to the same frame, or a person restoring another version. */
    replacedBy: v.union(v.literal('newer'), v.literal('restore')),
  })
    .index('by_project', ['projectId'])
    .index('by_project_frame', ['projectId', 'frameId']),

  // Projects deleted for good. Lets a computer that was off remove its files.
  deletedProjects: defineTable({
    projectId: v.id('projects'),
    workspaceId: v.id('workspaces'),
    deletedAt: v.number(),
    stateVector: v.optional(v.bytes()),
  })
    .index('by_project', ['projectId'])
    .index('by_workspace', ['workspaceId']),

  // Per-machine dev server run by the desktop app for a design system.
  // Preferred over `designSystems.devServer` only for that user on the reachable machine.
  personalDevServers: defineTable({
    designSystemId: v.id('designSystems'),
    userId: v.id('users'),
    // Random id in `~/.statecraft/machine-id`. Absent on older daemon rows.
    machineId: v.optional(v.string()),
    devServer: v.object({
      // Absent on rows written before status existed, which were always running.
      status: v.optional(v.union(v.literal('running'), v.literal('failed'))),
      origin: v.optional(v.string()),
      entry: v.optional(v.string()),
      peers: v.optional(v.array(v.object({ specifier: v.string(), path: v.string() }))),
      preambles: v.optional(v.array(v.string())),
      startedAtMs: v.number(),
      error: v.optional(
        v.object({
          title: v.string(),
          detail: v.string(),
          suggestion: v.optional(v.string()),
        }),
      ),
      warnings: v.optional(
        v.array(v.object({ code: v.string(), message: v.string() })),
      ),
    }),
  })
    .index('by_design_system_user', ['designSystemId', 'userId', 'machineId'])
    .index('by_user', ['userId']),

  // A member's latest failed design-system build from their own machine.
  // One row per (designSystemId, userId), cleared only by that member's next
  // successful build. Written by `recordBuildState`; kept separate from `lastBuild`
  // (read by `statecraft live status --wait` for the latest attempt by anyone).
  memberBuildFailures: defineTable({
    designSystemId: v.id('designSystems'),
    userId: v.id('users'),
    // Sanitized failure title (home folders and credentials stripped).
    title: v.string(),
    // `publish` when the build succeeded and the upload failed.
    stage: v.union(v.literal('build'), v.literal('publish')),
    // Client-reported build completion timestamp (display only).
    failedAtMs: v.number(),
    // `publishedBundle.publishedAt` when the failure arrived (or 0 if unpublished).
    // Server-stamped; the failure is current only while this still matches the row.
    basePublishedAt: v.number(),
    // Server time when the member's next build started; cleared on completion
    // and ignored after `REBUILD_STALE_MS`.
    rebuildStartedAtMs: v.optional(v.number()),
  })
    .index('by_design_system_user', ['designSystemId', 'userId'])
    .index('by_user', ['userId']),

  designSystems: defineTable({
    workspaceId: v.id('workspaces'),
    name: v.string(),
    slug: v.string(),
    // Deprecated; YAML bodies live in `designSystemBodies` (via
    // `readDesignSystemBody` / `writeDesignSystemBody`). Kept optional until
    // `migrations/clearDesignSystemYamlColumns` reports `remaining: 0`.
    yaml: v.optional(v.string()),
    manifestYaml: v.optional(v.string()),
    generatedStatecraftYaml: v.optional(v.string()),
    createdBy: v.id('users'),
    updatedAt: v.number(),
    // Component framework for this DS (projects must match). Optional for
    // back-compat; defaults to 'react'.
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    // Built-in templates seeded per workspace. Protected from deletion and
    // renaming; users can still edit the body in their workspace.
    builtinKey: v.optional(v.string()),
    // Template provenance (`'plain-html'` or a gallery template key). Used only
    // by the DS picker; adapter resolution uses `_id`.
    installedFromBuiltinKey: v.optional(v.string()),
    // Uploaded bundle blobs for `source: { live: true }` design systems,
    // updated by the daemon or CI publish. Absent for builtins, npm-source,
    // and unpublished live designs.
    bundleStorageId: v.optional(v.id('_storage')),
    bundleCssStorageId: v.optional(v.id('_storage')),
    // Stamped at publish time when the manifest declares `build.frame` or
    // `build.frameSource` (stripped from `yaml`). Tells agents the canvas
    // already wraps states in the library's theme/provider/global CSS.
    hasFrame: v.optional(v.boolean()),
    // Bundle blob byte sizes captured from `ctx.storage.getMetadata` at finalize
    // time. Optional on older rows (missing counts as 0).
    bundleBytes: v.optional(v.number()),
    bundleCssBytes: v.optional(v.number()),
    // Multi-asset bundles for code-split chunks or Web Workers. Served under
    // `/api/ds-assets/<id>/<hash>/<path>` so relative URLs and dynamic imports
    // resolve. Absent on single-file bundles; when present, `bundleStorageId`
    // still points to the entry blob for legacy readers.
    bundleAssets: v.optional(
      v.array(
        v.object({
          // Forward-slash path relative to dist/, e.g. "bundle.js",
          // "bundle.css", "assets/shiki.worker-<hash>.js".
          path: v.string(),
          storageId: v.id('_storage'),
          contentType: v.string(),
          size: v.number(),
        }),
      ),
    ),
    // Entry asset path within `bundleAssets` (always "bundle.js").
    bundleEntryPath: v.optional(v.string()),
    // SHA-256 over all asset paths and bytes. Used as the cache/capability key
    // in `/api/ds-assets` URLs (`immutable` cache headers; mismatches rejected).
    bundleContentHash: v.optional(v.string()),
    // Metadata set by `publishLocalBundle` on each live build. Used in
    // `_design-systems/_status.md` and by the daemon to skip unchanged rebuilds
    // via `jsHash`.
    publishedBundle: v.optional(
      v.object({
        jsHash: v.string(),
        cssHash: v.optional(v.string()),
        // Server-derived from `ctx.storage.getMetadata(bundleCssStorageId).size`.
        cssBytes: v.optional(v.number()),
        publishedAt: v.number(),
        publishedBy: v.id('users'),
        // Whether the last publish came from a laptop or CI. Server-stamped.
        // Optional for back-compat; absent defaults to 'desktop'.
        publisherKind: v.optional(
          v.union(v.literal('desktop'), v.literal('ci')),
        ),
        // Set when `publisherKind === 'ci'`; references the `workspaceApiTokens` row.
        publisherTokenId: v.optional(v.id('workspaceApiTokens')),
      }),
    ),
    // Named exports snapshot captured at publish time (metadata only, not read
    // by the runtime resolver). Written to `_design-systems/<slug>.exports.txt`
    // and shown as hints in the editor.
    bundleExports: v.optional(v.array(v.string())),
    // Exports originating from installed npm packages (source is not in the repo,
    // so the editor does not offer to edit them).
    packageExports: v.optional(v.array(v.object({ name: v.string(), package: v.string() }))),
    // Sticky manifest owner: `'ci'` (from `statecraft publish`) or `'desktop'`
    // (daemon-mirrored `statecraft.yaml`) locks the web editor read-only and
    // rejects `update` YAML writes; `'web'` or absent allows web editing.
    // Stamped server-side and kept separate from `publishedBundle.publisherKind`
    // so an unrelated publish cannot flip editability.
    manifestSource: v.optional(
      v.union(v.literal('web'), v.literal('ci'), v.literal('desktop')),
    ),
    // Validation status from the frontend resolver, CLI, daemon, or health checks.
    // `checkedAt` is the ordering key; `updateStatus` drops older writes.
    status: v.optional(
      v.object({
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
            // Optional setup command offered to the user (`daemon/core/src/setup_command.rs`).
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
      }),
    ),
    // Shared Vite dev server run by the team server's worker (desktop apps use
    // `personalDevServers`). Paths are relative to `origin`.
    devServer: v.optional(
      v.object({
        // Absent on rows written before status existed, which were always running.
        status: v.optional(v.union(v.literal('running'), v.literal('failed'))),
        origin: v.optional(v.string()),
        entry: v.optional(v.string()),
        peers: v.optional(v.array(v.object({ specifier: v.string(), path: v.string() }))),
        preambles: v.optional(v.array(v.string())),
        startedAtMs: v.number(),
        // Signed proxy path on the canvas address when run by a team server;
        // `origin` is loopback-only. See `lib/devServerAccess.ts`.
        basePath: v.optional(v.string()),
        error: v.optional(
          v.object({
            title: v.string(),
            detail: v.string(),
            suggestion: v.optional(v.string()),
          }),
        ),
        warnings: v.optional(
          v.array(v.object({ code: v.string(), message: v.string() })),
        ),
      }),
    ),
    // Latest "Update from repo" request (see `backend/repoUpdates.ts`).
    repoUpdate: v.optional(
      v.object({
        status: v.union(
          v.literal('queued'),
          v.literal('running'),
          v.literal('done'),
          v.literal('failed'),
        ),
        requestedAtMs: v.number(),
        requestedBy: v.id('users'),
        // Deduplicated while queued or running; see `lib/repoUpdate.ts`.
        target: v.optional(
          v.object({
            repo: v.string(),
            branch: v.optional(v.string()),
            path: v.string(),
            commit: v.optional(v.string()),
            connectionId: v.optional(v.string()),
          }),
        ),
        attemptId: v.optional(v.string()),
        claimedAtMs: v.optional(v.number()),
        completedAtMs: v.optional(v.number()),
        commit: v.optional(v.string()),
        error: v.optional(v.string()),
      }),
    ),
    lastBuild: v.optional(
      v.object({
        attemptId: v.string(),
        startedAtMs: v.number(),
        phase: v.union(v.literal('build'), v.literal('publish')),
        status: v.union(
          v.literal('building'),
          v.literal('ok'),
          v.literal('failed'),
        ),
        completedAtMs: v.optional(v.number()),
        error: v.optional(
          v.object({
            title: v.string(),
            detail: v.string(),
            suggestion: v.optional(v.string()),
            logPath: v.optional(v.string()),
          }),
        ),
        // Mirrors `publishedBundle.publisherKind`. Lets the CLI detect a foreign
        // publish (exit 4) when `ok` arrives without its `attemptId` building.
        publisherKind: v.optional(
          v.union(v.literal('desktop'), v.literal('ci')),
        ),
        // Server-stamped from the caller. UI reads per-member failures from
        // `memberBuildFailures`, not here.
        userId: v.optional(v.id('users')),
        // Deprecated; kept optional so older rows still validate.
        basePublishedAt: v.optional(v.number()),
      }),
    ),
    // Marks ephemeral PR-review DS rows minted by `prReviewRuns.spawnDsBuildChild`.
    // Hidden from the DS picker, settings, and gallery; cleaned up by
    // `cleanupEphemeralDs` or the safety-net cron. Direct `get`/`getBySlug`
    // queries do not filter it so `getDsForRun` resolves it at render time.
    prReviewRunId: v.optional(v.id('runs')),
    // Component-editing preview row pointing to its parent design system.
    // Excluded from `_cleanupEphemeralDsSweep`; removed via
    // `designSystemPreviewRuns.discard`, parent-DS delete cascade, or
    // `reapPreviewIfNoPendingEdits` (`lib/pendingEdits.ts`). Visible to
    // `listForWorkspace`; pickers filter client-side.
    previewOfDesignSystemId: v.optional(v.id('designSystems')),
    // Component names covered by this preview bundle.
    previewCoveredComponents: v.optional(v.array(v.string())),
    // Repo coordinates for component-editing previews and PR handoff
    // (`kind: 'folder'` carries no recoverable path).
    repoSource: v.optional(
      v.object({
        kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
        ...gitRepoSourceFields,
        repo: v.optional(v.string()),
        ref: v.optional(v.string()),
        label: v.optional(v.string()),
      }),
    ),
    // True when `repoSource` came from `repo:` in `statecraft.yaml` (shown read-only).
    repoSourceFromManifest: v.optional(v.boolean()),
    // Repo-relative path to the manifest (e.g. `statecraft.yaml`) used by
    // preview builds when invoking `statecraft publish` inside a clone.
    manifestPath: v.optional(v.string()),
    // Pending-claim marker for PR-review runner builds. Set by
    // `mintEphemeralPublishToken` and replaced with `prReviewRunId` when
    // `prReviewRuns._createFromHttp` claims the row; reaped after `expiresAt`.
    pendingPrReview: v.optional(
      v.object({
        repo: v.string(),
        // Scopes idempotent re-mints by host/provider. Absent defaults to 'github'.
        provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
        host: v.optional(v.string()),
        prNumber: v.number(),
        headSha: v.string(),
        expiresAt: v.number(),
      }),
    ),
    // `true` on all PR-review ephemeral rows (pending and claimed) so
    // `_cleanupEphemeralDsSweep` queries `by_is_ephemeral` instead of scanning
    // the full table. Never cleared; reaped rows are deleted.
    isEphemeral: v.optional(v.boolean()),
  })
    .index('by_repo_update_status', ['repoUpdate.status'])
    .index('by_repo_source_kind', ['repoSource.kind'])
    .index('by_workspace', ['workspaceId'])
    .index('by_workspace_slug', ['workspaceId', 'slug'])
    .index('by_workspace_builtin', ['workspaceId', 'builtinKey'])
    .index('by_pr_review_run', ['prReviewRunId'])
    .index('by_preview_of', ['previewOfDesignSystemId'])
    .index('by_is_ephemeral', ['isEphemeral']),

  /**
   * YAML bodies split off `designSystems` so list queries (`listForWorkspace`),
   * delete cascades, and ephemeral sweeps do not materialize large YAML blobs.
   * Always read/write via `backend/lib/designSystemBodies.ts`.
   */
  designSystemBodies: defineTable({
    designSystemId: v.id('designSystems'),
    yaml: v.string(),
    // Mirrors the deprecated columns on `designSystems`.
    manifestYaml: v.optional(v.string()),
    generatedStatecraftYaml: v.optional(v.string()),
  }).index('by_design_system', ['designSystemId']),

  // Collaborative-doc update log (metadata only; update bytes live in
  // `yjsUpdateBodies` so listing update IDs avoids loading every blob).
  // See `backend/lib/yjsLog.ts`.
  yjsUpdates: defineTable({
    projectId: v.id('projects'),
    clientId: v.string(),
    kind: v.union(v.literal('update'), v.literal('snapshot')),
    // Byte length of the matching `yjsUpdateBodies` row; used by `getBytes`
    // chunking and compaction windowing without reading blobs. `undefined`
    // means unknown (compaction skips it).
    byteLength: v.optional(v.number()),
  })
    // Indexes append `_creationTime`, so `by_project` supports range scans
    // newer than a caller's `since` cursor.
    .index('by_project', ['projectId']),

  // Update bytes for one `yjsUpdates` row, stored separately from metadata.
  yjsUpdateBodies: defineTable({
    updateId: v.id('yjsUpdates'),
    // Denormalised so project delete sweeps can page bodies directly.
    projectId: v.id('projects'),
    bytes: v.bytes(),
  })
    .index('by_update', ['updateId'])
    .index('by_project', ['projectId']),

  // Externalized version-snapshot bodies. The synced Y.Doc keeps only snapshot
  // metadata (`id`, `version`, `timestamp`, `name`, `source`, `phase`, `dataHash`);
  // the full project copy lives in `_storage` keyed by `snap-<ts>` to keep the
  // Y.Doc compact.
  projectSnapshots: defineTable({
    projectId: v.id('projects'),
    snapshotId: v.string(),
    dataStorageId: v.id('_storage'),
    dataHash: v.string(),
    createdAt: v.number(),
  })
    .index('by_project_snapshot', ['projectId', 'snapshotId'])
    .index('by_project', ['projectId'])
    .index('by_storage', ['dataStorageId']),

  // Images dropped or pasted onto the canvas (blob stored in `_storage`).
  // State JSX/`<template>` references the `getUrl` serving URL plus
  // `data-sc-image-id` = `storageId` so code handoff can copy the asset into
  // the repository (`lib/handoffImages.ts`).
  projectImages: defineTable({
    projectId: v.id('projects'),
    workspaceId: v.id('workspaces'),
    storageId: v.id('_storage'),
    fileName: v.string(),
    mime: v.string(),
    size: v.number(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    createdAt: v.number(),
    createdBy: v.id('users'),
  })
    .index('by_project', ['projectId'])
    .index('by_workspace', ['workspaceId'])
    .index('by_storage', ['storageId']),

  // Cached PNG screenshots of a design system's palette components, kept in a
  // side table so unrelated `designSystems` reads do not load screenshot metadata.
  // `ns` encodes bundle generation, CSS/tokens/fonts, framework, theme, DPR, and
  // slot size (`src/components/palette/previewShotKey.ts`); visual changes land
  // in a new namespace and supersede the previous one (never updated in place).
  designSystemComponentShots: defineTable({
    designSystemId: v.id('designSystems'),
    workspaceId: v.id('workspaces'),
    ns: v.string(),
    snippetHash: v.string(),
    storageId: v.id('_storage'),
    width: v.number(),
    height: v.number(),
    size: v.number(),
    createdAt: v.number(),
    createdBy: v.id('users'),
  })
    // The panel's only read: every shot for one design system in one namespace.
    .index('by_ds_ns', ['designSystemId', 'ns'])
    // Sweeping superseded namespaces, and the delete cascade.
    .index('by_ds', ['designSystemId'])
    // The workspace delete cascade, like every other blob-bearing table.
    .index('by_workspace', ['workspaceId'])
    .index('by_storage', ['storageId']),

  attendance: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    sessionId: v.string(),
    lastSeen: v.number(),
  })
    .index('by_project', ['projectId'])
    .index('by_session', ['sessionId'])
    .index('by_project_session', ['projectId', 'sessionId'])
    .index('by_user', ['userId']),

  // Workspace-scoped daemon presence. Mirrors `attendance` but keyed by
  // workspaceId, so the "Synced" indicator on workspace-level surfaces
  // (Design Systems page) lights up even when the workspace has zero
  // projects to ping against. Same session id as project-scoped rows; the
  // daemon's WorkspaceSyncEngine writes here on a parallel ping loop.
  workspaceAttendance: defineTable({
    workspaceId: v.id('workspaces'),
    userId: v.id('users'),
    sessionId: v.string(),
    lastSeen: v.number(),
  })
    .index('by_workspace', ['workspaceId'])
    .index('by_session', ['sessionId'])
    .index('by_workspace_session', ['workspaceId', 'sessionId'])
    .index('by_user', ['userId']),

  emailPreferences: defineTable({
    userId: v.id('users'),
    workspaceInvites: v.boolean(),
    commentNotifications: v.boolean(),
    // Agent-run outcome emails. Optional for back-compat; readers default to `true`.
    runNotifications: v.optional(v.boolean()),
    unsubscribeToken: v.string(),
  })
    .index('by_user', ['userId'])
    .index('by_unsubscribe_token', ['unsubscribeToken']),

  notifications: defineTable({
    userId: v.id('users'),
    // Keep this union in sync with `notifications._insertMany`'s validator.
    kind: v.union(
      v.literal('comment'),
      v.literal('reply'),
      v.literal('invite'),
      v.literal('run'),
      // How to bring version 1 projects across. See upgradeNotice.ts.
      v.literal('upgrade'),
      // Sync on one of this person's computers is too old. See notifications.ts.
      v.literal('oldSync'),
      // Folders or files were deleted on a computer. See sync.deleteItems.
      v.literal('trash'),
    ),
    title: v.string(),
    body: v.string(),
    href: v.string(),
    /** For `trash`: the set, for Undo. */
    batchId: v.optional(v.string()),
    read: v.boolean(),
    readAt: v.optional(v.number()),
  })
    .index('by_user_created', ['userId'])
    .index('by_user_read', ['userId', 'read']),

  // Workspace-scoped API tokens (`sck_<32B base64url>`) for CI bundle publishing
  // (`bundle:publish`) and PR-review triggers (`pr-review:run`). Plaintext is
  // shown once at mint; only `sha256(plaintext)` is stored. Auth via `CiToken`
  // inherits `createdBy`'s identity for downstream membership checks.
  // `expiresAt: undefined` means no auto-expiry.
  workspaceApiTokens: defineTable({
    workspaceId: v.id('workspaces'),
    createdBy: v.id('users'),
    name: v.string(),
    tokenHash: v.string(),
    scopes: v.array(
      v.union(v.literal('bundle:publish'), v.literal('pr-review:run')),
    ),
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
    // When set, restricts this token to publishing only the named `designSystems`
    // row (enforced in `publishLiveManifestViaToken`). Used by ephemeral PR-review
    // tokens; unset tokens can publish to any slug in the workspace.
    boundDesignSystemId: v.optional(v.id('designSystems')),
  })
    .index('by_workspace', ['workspaceId'])
    .index('by_token_hash', ['tokenHash']),

  // Short-lived PKCE tickets (~2 min TTL) bridging browser auth to the desktop
  // tray. Redeemed once with the matching `codeVerifier`; `consumedAt` blocks replay.
  desktopAuthTickets: defineTable({
    ticketId: v.string(),
    // base64url(sha256(codeVerifier)); tray proves possession of `codeVerifier` on redeem.
    challenge: v.string(),
    userId: v.id('users'),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index('by_ticket', ['ticketId'])
    .index('by_expires_at', ['expiresAt'])
    .index('by_user', ['userId']),

  // Render/parse error status per `(projectId, stateId)`, written by browsers,
  // the daemon, or the worker render harness and merged into `_status.md`.
  // Deleted when both error fields clear; daemon treats rows >60s old as stale
  // and uses `presence` to distinguish "clean" from "no canvas open".
  stateRenderStatus: defineTable({
    projectId: v.id('projects'),
    stateId: v.string(),
    parseError: v.optional(
      v.object({
        message: v.string(),
        line: v.optional(v.number()),
        column: v.optional(v.number()),
      }),
    ),
    runtimeError: v.optional(
      v.object({
        message: v.string(),
        hintTitle: v.optional(v.string()),
        hintSuggestion: v.optional(v.string()),
        offendingComponent: v.optional(v.string()),
        stack: v.optional(v.string()),
        componentStack: v.optional(v.string()),
      }),
    ),
    reportedAt: v.number(),
    reportedBy: v.id('users'),
    clientVersion: v.string(),
    // Writer source (browsers write `runtimeError` / Babel `parseError`, daemon
    // writes Layer 1 `parseError`, worker writes post-flight render errors).
    // Prevents one writer from overwriting a fresher write from another.
    // Optional for back-compat; absent defaults to 'browser'.
    source: v.optional(
      v.union(v.literal('daemon'), v.literal('browser'), v.literal('agent')),
    ),
  })
    .index('by_project', ['projectId'])
    .index('by_project_state', ['projectId', 'stateId']),

  presence: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    sessionId: v.string(),
    lastSeen: v.number(),
    name: v.optional(v.string()),
    data: v.object({
      color: v.string(),
      activeStateId: v.optional(v.string()),
      selectedElementIds: v.array(v.string()),
      enteredContainerId: v.optional(v.string()),
      editingElementId: v.optional(v.string()),
      canvasCursor: v.optional(
        v.object({
          x: v.number(),
          y: v.number(),
        }),
      ),
    }),
  })
    .index('by_project', ['projectId'])
    .index('by_session', ['sessionId'])
    .index('by_project_session', ['projectId', 'sessionId'])
    .index('by_user', ['userId']),

  // ── Runs ─────────────────────────────────────────────────────────────
  // Every agent run, one arm per kind, discriminated on `kind`. Arms live in
  // `./runFields.ts`; typed access goes through `./lib/runs.ts`.
  //
  // An index may name a field only some arms carry (`projectId`,
  // `designSystemId`); rows without it index under `undefined`.
  runs: defineTable(runsTableValidator)
    .index('by_workspace', ['workspaceId'])
    .index('by_kind', ['kind'])
    .index('by_workspace_kind', ['workspaceId', 'kind'])
    .index('by_status_kind', ['status', 'kind'])
    .index('by_project', ['projectId', 'kind'])
    .index('by_design_system', ['designSystemId', 'kind'])
    .index('by_parent', ['parentRunId'])
    .index('by_pr_review_parent', ['prReviewParentId'])
    .index('by_workspace_provider_repo_pr', ['workspaceId', 'provider', 'repo', 'prNumber'])
    .index('by_screenshot_storage', ['screenshotStorageId']),

  runTurns: defineTable(runTurnFields).index('by_run', ['runId', 'turnIndex']),

  // When a person's coding agent last started a session with this server
  // through `statecraft mcp` (the MCP `initialize` message). The import page
  // uses it to skip the set-up step for someone already connected. One row
  // per user. See `backend/agentRuns.ts`.
  codingAgentConnections: defineTable({
    userId: v.id('users'),
    lastConnectedAt: v.number(),
  }).index('by_user', ['userId']),

  // A worker run whose model part the user's own coding agent carries out,
  // in place of an Anthropic key. The worker still does everything else. It
  // publishes each model task here, the agent reads it through `statecraft
  // mcp` and calls the task's tools, and the worker runs those calls. One row
  // per run, made with the run. See `backend/localAgentTasks.ts`.
  localAgentHandoffs: defineTable({
    runId: v.id('runs'),
    userId: v.id('users'),
    workspaceId: v.id('workspaces'),
    // The agent's name, for example "Claude Code".
    agentName: v.string(),
    // When the agent last called a Statecraft tool for this run.
    lastSeenAt: v.optional(v.number()),
    // Set when the desktop app reports that the agent session ended, with
    // the reason. The worker fails an open task with it. Cleared when an
    // agent attaches again.
    agentError: v.optional(v.string()),
    createdAt: v.number(),
  }).index('by_run', ['runId']),

  // One model task within a handed-off run: the worker's system prompt, first
  // message and tool list. A run can have several, for example one per Figma
  // frame, or one per journey a PR review renders.
  localAgentTasks: defineTable({
    handoffId: v.id('localAgentHandoffs'),
    // The run whose worker published this task. A PR review's render runs
    // publish on their parent's handoff, so this can differ from the
    // handoff's run.
    runId: v.id('runs'),
    status: v.union(v.literal('open'), v.literal('finished'), v.literal('cancelled')),
    title: v.string(),
    instructions: v.string(),
    message: v.string(),
    // JSON: `[{ name, description, inputSchema }]`.
    tools: v.string(),
    imageUrl: v.optional(v.string()),
    summary: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_handoff_status', ['handoffId', 'status'])
    .index('by_run', ['runId']),

  // A tool call the coding agent made for a task. The worker runs it and
  // writes the result back.
  localAgentToolCalls: defineTable({
    taskId: v.id('localAgentTasks'),
    name: v.string(),
    // JSON of the tool's input.
    input: v.string(),
    status: v.union(v.literal('pending'), v.literal('done')),
    result: v.optional(v.string()),
    isError: v.optional(v.boolean()),
    createdAt: v.number(),
  }).index('by_task_status', ['taskId', 'status']),

  // Global service tokens for background workers (`sct_<32B base64url>`,
  // hash-stored, plaintext shown once at mint). Unlike `workspaceApiTokens`,
  // these span workspaces; user-level auth is enforced per mutation via the
  // run's `userId`. Minted at local stack startup (`scripts/local/stack.mjs`).
  serviceTokens: defineTable({
    name: v.string(),
    tokenHash: v.string(),
    scopes: v.array(
      v.union(v.literal('journey:run'), v.literal('prreview:run')),
    ),
    // Set on a token minted for one claimed run. It works on that run only.
    runId: v.optional(v.id('runs')),
    createdAt: v.number(),
    lastUsedAt: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index('by_token_hash', ['tokenHash'])
    .index('by_run', ['runId']),

  // GitHub App installations. One row per (userId, GitHub installation_id).
  // `repositoriesCache` is invalidated by `installation_repositories` webhooks
  // and refreshed before user-visible decisions depend on it.
  githubInstallations: defineTable({
    userId: v.id('users'),
    installationId: v.number(),
    accountLogin: v.string(),
    // Lowercased copy of `accountLogin` for case-insensitive indexed lookup in
    // `findServerInstallationForOwner`. Optional for back-compat with existing rows.
    accountLoginLower: v.optional(v.string()),
    accountType: v.union(v.literal('User'), v.literal('Organization')),
    accountId: v.number(),
    repositorySelection: v.union(v.literal('all'), v.literal('selected')),
    suspendedAt: v.optional(v.number()),
    repositoriesCache: v.optional(
      v.array(
        v.object({
          repoId: v.number(),
          fullName: v.string(),
          private: v.boolean(),
          defaultBranch: v.string(),
          pushedAt: v.optional(v.string()),
          language: v.optional(v.string()),
        }),
      ),
    ),
    repositoriesCacheUpdatedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_installation', ['installationId'])
    .index('by_user_installation', ['userId', 'installationId'])
    .index('by_account_login_lower', ['accountLoginLower']),

  // Cached 1-hour GitHub installation access tokens (encrypted with
  // JOURNEY_GH_TOKEN_KEY). Keyed by `(installationId, repoId, permissionsKey)`
  // so least-privilege tokens are never reused across repos or permission sets
  // (`repoId: undefined` = install-wide for repo-picker listing).
  githubInstallationTokens: defineTable({
    installationId: v.number(),
    // Absent = an install-wide token (all repos the install can reach). Present
    // = scoped to exactly this repo via the mint's `repository_ids`.
    repoId: v.optional(v.number()),
    // Stable key for the permission set the token was minted with (e.g.
    // "contents=write,pull_requests=write"); absent only on legacy rows.
    permissionsKey: v.optional(v.string()),
    accessTokenCipher: v.string(),
    expiresAt: v.number(),
    createdAt: v.number(),
  })
    .index('by_installation', ['installationId'])
    .index('by_installation_repo', ['installationId', 'repoId', 'permissionsKey'])
    .index('by_expiry', ['expiresAt']),

  // Single-use OAuth CSRF nonces (~10 min TTL) for GitHub manage-repos and
  // GitLab OAuth callbacks (`backend/oauthStates.ts`).
  githubUserOAuthStates: defineTable({
    state: v.string(),
    userId: v.id('users'),
    // Post-callback redirect target (separate from the CSRF `state` nonce; see `lib/oauthState.ts`).
    redirectTo: v.string(),
    // Absent defaults to 'github'. Checked on consume so a GitHub manage-repos
    // nonce cannot be redeemed at the GitLab callback.
    provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
    createdAt: v.number(),
  })
    .index('by_state', ['state'])
    .index('by_user', ['userId']),





  // Chat thread in a project's Agents tab. `title` is derived client-side from
  // the first user message; `updatedAt` bumps on every message for sorting.
  // See backend/editorAgent.ts and src/components/AgentsPanel.tsx.
  editorAgentThreads: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    title: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_project', ['projectId', 'updatedAt']),

  // Persisted transcript for the in-editor chat panel (one row per message).
  // `blocks` is JSON content blocks for reload rendering; `checkpoint` is a
  // JSON map `{ [projectId]: pre-edit content }` for restoring before canvas edits.
  // `threadId` is optional for legacy rows (lazily wrapped by `adoptLegacy`).
  // See backend/editorAgent.ts and src/agent/editorCheckpoints.ts.
  editorAgentMessages: defineTable({
    projectId: v.id('projects'),
    threadId: v.optional(v.id('editorAgentThreads')),
    userId: v.id('users'),
    role: v.union(
      v.literal('user'),
      v.literal('assistant'),
      v.literal('tool'),
    ),
    blocks: v.string(),
    checkpoint: v.optional(v.string()),
    createdAt: v.number(),
  })
    .index('by_project', ['projectId', 'createdAt'])
    .index('by_project_thread', ['projectId', 'threadId', 'createdAt'])
    .index('by_thread', ['threadId', 'createdAt']),

  // BYO LLM provider config & optional API key, AES-GCM encrypted (see backend/agentKeys.ts).
  // Only `last4` reaches the client; the worker receives plaintext over service-token auth.
  // Legacy rows omit `provider` (defaults to 'anthropic') and always carry ciphertext/iv/last4.
  userAnthropicKeys: defineTable({
    userId: v.id('users'),
    provider: v.optional(v.string()),
    ciphertext: v.optional(v.string()),
    iv: v.optional(v.string()),
    last4: v.optional(v.string()),
    model: v.optional(v.string()),
    baseUrl: v.optional(v.string()),
    createdAt: v.number(),
  }).index('by_user', ['userId']),

  // Third-party publish-destination credentials (Linear, Notion), one row per
  // `(user, provider)`. AES-GCM encrypted via `lib/secretBox` (`INTEGRATION_ENC_SECRET`);
  // only `label` and `last4` reach the browser, and plaintext goes to the worker
  // over service-token auth only.
  integrationCredentials: defineTable({
    userId: v.id('users'),
    provider: v.union(v.literal('linear'), v.literal('notion')),
    ciphertext: v.string(),
    iv: v.string(),
    // Captured at verification (e.g. Linear org or Notion workspace name).
    label: v.string(),
    last4: v.string(),
    createdAt: v.number(),
  }).index('by_user', ['userId']).index('by_user_provider', ['userId', 'provider']),

  // Connected Figma account per user (re-connect upserts). Tokens are AES-GCM
  // encrypted via `lib/secretBox` (`FIGMA_TOKEN_ENC_SECRET` ->
  // `INTEGRATION_ENC_SECRET` -> `AGENT_KEY_ENC_SECRET`). Only `handle`/`email`
  // reach the browser; plaintext goes to the worker over service-token auth only.
  // OAuth access tokens (~90d) are refreshed on demand by `getFigmaTokenForRun`.
  figmaConnections: defineTable({
    userId: v.id('users'),
    accessTokenCipher: v.string(),
    accessTokenIv: v.string(),
    // 'oauth' (or absent on older rows) sends `Authorization: Bearer` and
    // refreshes before expiry. 'pat' sends `X-Figma-Token` with no refresh.
    tokenKind: v.optional(v.union(v.literal('oauth'), v.literal('pat'))),
    // OAuth only; unset for 'pat'.
    refreshTokenCipher: v.optional(v.string()),
    refreshTokenIv: v.optional(v.string()),
    // Epoch ms when the OAuth access token expires; refreshed lazily before use.
    accessTokenExpiresAt: v.optional(v.number()),
    // Captured from GET /v1/me at connect time.
    figmaUserId: v.string(),
    handle: v.string(),
    email: v.optional(v.string()),
    scope: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_user', ['userId']),

  // Single-use OAuth CSRF states for Figma (~10 min TTL), analogous to `githubUserOAuthStates`.
  figmaOAuthStates: defineTable({
    state: v.string(),
    userId: v.id('users'),
    redirectTo: v.string(),
    createdAt: v.number(),
  })
    .index('by_state', ['state'])
    .index('by_user', ['userId']),

  // Requests that send a git access token to a git host, waiting for the
  // worker to run them (`backend/gitHostRequests.ts`). Backend cannot look up a
  // host's address before it connects, so the worker sends these. A row lives
  // for the length of one request. The token is encrypted with the
  // `gitConnections` key and is never in `result`.
  gitHostRequests: defineTable({
    kind: v.union(
      v.literal('verify'),
      v.literal('gitlabProjects'),
      v.literal('githubUser'),
      v.literal('githubRepos'),
      v.literal('refs'),
    ),
    /** The git host or GitHub API address the request goes to. No token. */
    target: v.string(),
    repoPath: v.optional(v.string()),
    scheme: v.optional(v.union(v.literal('x-access-token'), v.literal('oauth2'), v.literal('basic'), v.literal('bearer'))),
    username: v.optional(v.string()),
    provider: v.optional(v.union(v.literal('gitlab'), v.literal('generic'))),
    ciphertext: v.string(),
    iv: v.string(),
    status: v.union(v.literal('queued'), v.literal('running'), v.literal('done')),
    /** What the worker found. Never holds the token. */
    result: v.optional(v.any()),
    createdAt: v.number(),
    claimedAt: v.optional(v.number()),
  })
    .index('by_status', ['status', 'createdAt'])
    .index('by_created', ['createdAt']),

  // Stored credentials for non-GitHub git hosts (gitlab.com, self-hosted GitLab,
  // Gitea, Bitbucket, any HTTPS remote) plus fallback GitHub PATs. Encrypted
  // via `lib/secretBox` and delivered to the worker over service-token auth only.
  gitConnections: defineTable({
    userId: v.id('users'),
    // 'gitlab' enables native API paths (autocomplete, MRs, issues).
    // 'generic' is clone-only.
    // 'github' is a fallback GitHub PAT for `repoSource.kind: 'github'` when no
    // App installation covers the repo; excluded from `kind: 'git'` and
    // `listConnections` (see `lib/gitCredential.ts`).
    provider: v.union(v.literal('gitlab'), v.literal('generic'), v.literal('github')),
    // Canonical host normalized by `lib/ssrfGuard.normalizeGitHost` (lowercased,
    // no trailing dot, `host[:port]` for https or `http://host[:port]` for http).
    // Re-checked against `checkGitHostForSsrf` at use time.
    host: v.string(),
    // Display name (resolved username/instance name, or the host).
    label: v.string(),
    // URL userinfo format:
    //   oauth2 -> `oauth2:<token>@host` (gitlab)
    //   basic  -> `<username>:<token>@host` (bitbucket, gitea)
    //   bearer -> `x-token-auth:<token>@host`
    authScheme: v.union(v.literal('oauth2'), v.literal('basic'), v.literal('bearer')),
    tokenUsername: v.optional(v.string()),
    // `lib/secretBox` SecretBlob (same env secret as `integrationCredentials`).
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    // GitLab OAuth only; unset for PAT connections.
    refreshCiphertext: v.optional(v.string()),
    refreshIv: v.optional(v.string()),
    accessTokenExpiresAt: v.optional(v.number()),
    // Expiring lease claimed before refreshing a rotating GitLab refresh token
    // so concurrent runs wait and re-read instead of invalidating the token.
    refreshLeaseUntil: v.optional(v.number()),
    // Coarse consent tier: `'read'` (`read_api read_repository`) by default;
    // `'write'` (`api`) requires explicit re-authorization. Resolver rejects
    // writes against `'read'` connections at run start.
    grantedScope: v.optional(v.union(v.literal('read'), v.literal('write'))),
    // Exact `resource: action` permissions from `GET /personal_access_tokens/self`
    // for fine-grained GitLab PATs. Unset means unknown (falls back to `grantedScope`).
    grantedPermissions: v.optional(v.array(v.string())),
    externalUserId: v.optional(v.string()),
    externalUsername: v.optional(v.string()),
    // 'host' covers every repo on this host; 'repo' covers only `repoPath`.
    scopeKind: v.union(v.literal('host'), v.literal('repo')),
    repoPath: v.optional(v.string()),
    // Set when refresh fails or the host rejects the token; triggers Reconnect UI.
    requiresReconnect: v.optional(v.boolean()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_user_host', ['userId', 'host'])
    .index('by_user_host_repo', ['userId', 'host', 'repoPath']),

  // One row, made when the server first starts. Sync records the ID beside each
  // folder link. See backend/sync.ts.
  serverIdentity: defineTable({
    serverId: v.string(),
    // When this server first recorded edit times. A frame without one was last
    // changed before this.
    codeTimesFrom: v.optional(v.number()),
  }),

  // One row: the team server's latest setup check, written by the launcher
  // (scripts/local/lib/selfCheck.mjs) and shown on the Server setup page.
  serverSetup: defineTable({
    report: v.optional(serverSetupReport),
    // Set by "Check again". The launcher polls for it and checks again.
    recheckRequestedAt: v.optional(v.number()),
    // When a server admin first opened the setup page. Until then, the first
    // admin is sent there after signing in.
    setupVisitedAt: v.optional(v.number()),
    // Set when the server owner hands ownership to someone else. Until then
    // the owner is the first account. See backend/lib/serverAdmin.ts.
    ownerId: v.optional(v.id('users')),
  }),

  // One-time links a server admin makes so someone can choose a new password
  // on a server that cannot send reset emails. Only the hash of the token is
  // stored. See backend/passwordResetLinks.ts.
  passwordResetLinks: defineTable({
    userId: v.id('users'),
    tokenHash: v.string(),
    expiresAt: v.number(),
    createdBy: v.id('users'),
  })
    .index('by_token_hash', ['tokenHash'])
    .index('by_user', ['userId']),

  // Single-row watermark for `backend/storageSweep.ts` so each `_storage` blob
  // is checked once after the grace window instead of rescanning every tick.
  storageSweepCursor: defineTable({
    afterCreationTime: v.number(),
    seenAtBoundary: v.array(v.id('_storage')),
  }),
});
