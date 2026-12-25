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
    // Workspace-wide defaults for the canvas Group / Flex Group / Text actions —
    // DS component tagNames a project inherits when it hasn't set its own override.
    // Optional; absent → projects fall back to the built-in `<div>` containers /
    // `<p>` text element.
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

  // The reusable team join links, as distinct from the single-use per-email
  // `workspaceInvites` row above. At most one row per (workspace, role): a
  // workspace has an editor link and a viewer link side by side, so an owner
  // can hand out either without re-roling the other. Revoking deletes the row;
  // refreshing replaces it.
  //
  // A row holds the link and nothing else: no counter, and no timestamps beyond
  // `_creationTime`. An owner only creates, copies, refreshes or revokes, and
  // none of those need to know how many people came through. There is no
  // `expiresAt`, `maxUses` or `revokedAt`, because a link has no expiry and no
  // use cap.
  //
  // The role belongs to the link rather than being toggled on one. Having two
  // links means a role never has to change, which let the `setJoinLinkRole`
  // mutation and its "this only affects future joins" caveat be deleted.
  //
  // `token` is stored in plaintext, unlike `workspaceApiTokens.tokenHash`. The
  // Members page has to re-display these links months after they were minted,
  // and hashing would force "copy it now or regenerate".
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
    // Free-text project description (formerly `constraints`). Both fields are
    // optional during the transition: existing rows have `constraints` only,
    // new rows have `description` only. Readers fall back to constraints when
    // description is absent. Run `backend run projects:migrateConstraintsToDescription`
    // to copy across, then drop `constraints` from this schema in a follow-up.
    description: v.optional(v.string()),
    constraints: v.optional(v.string()),
    designSystemId: v.string(),
    version: v.number(),
    // Denormalized state/transition counts for the Home list summary, so
    // `listForWorkspace` / `listAllAccessible` never materialize a project just
    // to count. Kept fresh by `create`, the editor checkpoint (`update`),
    // `rebaseFramework`, each run table's `flushProjectBody`, and — since
    // issue #288 — `yjsUpdates.append`, which is the daemon's only content
    // write and so the only thing that can correct a project authored
    // through the sync folder. Optional for back-compat with rows that
    // predate the columns; readers default to 0.
    statesCount: v.optional(v.number()),
    transitionsCount: v.optional(v.number()),
    createdBy: v.id('users'),
    updatedAt: v.number(),
    // Authoring framework for every state in this project. Determines which
    // live runtime the iframe boots (react-live vs the Vue SFC compiler) and
    // which AST module the visual editors use. Optional for back-compat with
    // rows that predate Vue support — readers must treat absent as 'react'.
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    // High-entropy opaque identifier used exclusively in public play URLs
    // (`play.{domain}/p/<shareSlug>/s/<stateId>`). Generated server-side at
    // project creation, indexed for O(1) lookup. The play viewer never
    // accepts the Backend `_id` — only this slug — so screenshots of the
    // editor URL bar can no longer be repurposed into a play URL. Optional
    // for back-compat until `projects:migrateAddShareSlug` has run on every
    // deployment, after which the field becomes effectively required (new
    // rows always have one; old rows are backfilled idempotently).
    shareSlug: v.optional(v.string()),
    // Provenance tag — set at create time so the editor can surface that a
    // project came from a machine-driven flow (journey-import survey, PR-
    // review render) rather than the Home-page "Create" button. Optional for
    // back-compat with rows that predate the tag; readers default to a
    // neutral "no badge" rendering when absent.
    source: v.optional(
      v.union(
        v.literal('manual'),
        v.literal('journey-import'),
        v.literal('pr-review'),
        // Frames recreated from a Figma file via Import-from-Figma (issue #243).
        v.literal('figma-import'),
        // Rebuilt from a live web page captured via Trace (issue #225),
        // re-expressed in this workspace's design system rather than cloned
        // from the source's look. Readers render a neutral badge (no PR link).
        v.literal('trace'),
        // A design-system component opened for editing (issue #164). The
        // frames are that component's variants, and the project is the
        // component's pending edit: deleting it is what "Revert to Live"
        // means. Hidden from Home but not from `listAllAccessible`, so the
        // sync daemon still materializes the folder (decision 3), visible to
        // the daemon and hidden from people.
        v.literal('component-import'),
      ),
    ),
    // Only set when `source === 'pr-review'`. Carries the GitHub PR
    // coordinates so the project card can link out to the originating PR
    // and so subsequent PR-review pushes can find their previous projects
    // via `runs (kind prReview) previousJourneys`.
    prContext: v.optional(
      v.object({
        repo: v.string(),
        prNumber: v.number(),
        // Issue #207 Phase 3. Absent means github.com, which the editor's PR
        // badge used to hardcode into its href.
        provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
        host: v.optional(v.string()),
      }),
    ),
    // Only set when `source === 'component-import'` (issue #164). Binds the
    // project to the design-system component it is the pending edit for.
    //
    // A component either has a pending edit or it does not, and this row's
    // existence is the status. There is no status field, no `stale` and no
    // `handed off`. An earlier draft carried all three; each needed a mechanism
    // to keep it true (a repo read Backend cannot perform, a PR lifecycle we do
    // not track), and each was accurate only some of the time. Keeping
    // designers and engineers in sync about a component under active
    // development is their job; the tool owes them one unambiguous fact and a
    // way to clear it.
    componentContext: v.optional(
      v.object({
        designSystemId: v.id('designSystems'),
        componentName: v.string(),
        // Where the component lives in the repo. Used to locate the file for
        // the outbound write, not as a version marker.
        componentSourcePath: v.string(),
      }),
    ),
    // A component edit's content: when a frame last changed. Written by every
    // append to the project's change log, so it survives log compaction. A
    // component edits run compares it to keep an edit a designer changed
    // during the run.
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
    // Enforces "one component, one project" (decision 4) and backs the entry
    // point's Edit-vs-Open branch. Nothing else stops two people — or one
    // double-click — minting two projects for the same component and leaving
    // the Components list to pick a winner.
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

  // A dev server a desktop app runs for a design system, from the repo on
  // that person's machine. One row per person per computer. Only that
  // person's canvas uses it, ahead of the team server's
  // `designSystems.devServer`, and only on the computer that can reach it.
  personalDevServers: defineTable({
    designSystemId: v.id('designSystems'),
    userId: v.id('users'),
    // Random id the daemon keeps in `~/.statecraft/machine-id`. Absent on
    // rows from daemons older than this field.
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

  // A member's latest failed build of a design system, from their own
  // computer. The YAML and design system pages show it only to that member.
  // One row per design system and member, so another member's build never
  // replaces or clears it: only the same member's next build that works
  // does. Written by `recordBuildState`. Kept apart from `lastBuild`, which
  // `statecraft live status --wait` reads for the latest attempt by anyone.
  memberBuildFailures: defineTable({
    designSystemId: v.id('designSystems'),
    userId: v.id('users'),
    // The failure's title, cleaned of home folders and credentials.
    title: v.string(),
    // `publish` when the build worked and the upload failed.
    stage: v.union(v.literal('build'), v.literal('publish')),
    // When the build finished, by the member's computer. Shown, never compared.
    failedAtMs: v.number(),
    // `publishedBundle.publishedAt` when the failure arrived, or 0 when
    // nothing was published. Set by the server, so the server alone decides
    // whether a publish came after the failure: the failure is current only
    // while the row still has this publish.
    basePublishedAt: v.number(),
    // Server time when the same member's next build started. Cleared when
    // that build ends. Ignored once it is older than `REBUILD_STALE_MS`, so
    // a build that never reports an end does not show as running.
    rebuildStartedAtMs: v.optional(v.number()),
  })
    .index('by_design_system_user', ['designSystemId', 'userId'])
    .index('by_user', ['userId']),

  designSystems: defineTable({
    workspaceId: v.id('workspaces'),
    name: v.string(),
    slug: v.string(),
    // Deprecated, and always absent on a migrated deployment. The YAML bodies
    // live in `designSystemBodies`. They were 85-92% of this document, and
    // `listForWorkspace`'s `.collect()` materialises whole documents before its
    // projection drops them, so every reactive re-fire read every body of every
    // row. Read via `readDesignSystemBody`, write via `writeDesignSystemBody`,
    // and never put a manifest field back on this row.
    //
    // These three stay declared as optional because Backend validates stored
    // documents against the schema: a deployment that has not yet run
    // `migrations/clearDesignSystemYamlColumns` still has rows carrying them,
    // and removing the declarations would reject the schema push. They can be
    // deleted once every deployment, dev and prod, reports `remaining: 0`.
    // Keeping them costs nothing, since an absent optional field occupies no
    // bytes and the size win came from clearing the data.
    yaml: v.optional(v.string()),
    manifestYaml: v.optional(v.string()),
    generatedStatecraftYaml: v.optional(v.string()),
    createdBy: v.id('users'),
    updatedAt: v.number(),
    // Framework the components in this DS are written in. A project can only
    // pick a DS whose framework matches its own. Optional for back-compat —
    // existing rows pre-Vue all default to 'react' on read.
    framework: v.optional(v.union(v.literal('react'), v.literal('vue'))),
    // Built-in templates seeded automatically per workspace. Protected from
    // deletion and renaming so they remain a stable reference implementation
    // of how to write complex design systems in YAML. Users can still edit
    // the body to customize tokens/components in their own workspace.
    builtinKey: v.optional(v.string()),
    // Where a row came from: 'plain-html', or the key of a template from the
    // gallery that earlier versions had, such as 'grommet'. Classification only, never used for adapter
    // resolution (installs still resolve by row `_id`; this does not
    // reintroduce the `builtinKey` resolution path #157 removed). The
    // new-project DS picker keys off this to tell an installed clone
    // ("Grommet (Jun 2026)") apart from an honest import literally named
    // "Grommet", which the old name heuristic couldn't (issue #182). Absent
    // for genuinely user-authored/imported rows, builtins seeded before this
    // column shipped (backfilled by `migrations/backfillInstalledFromBuiltin`),
    // and non-clone rows.
    installedFromBuiltinKey: v.optional(v.string()),
    // Workspace-uploaded component bundle blobs, continuously updated by the
    // daemon (or CI publish) when `source: { live: true }`. The YAML carries
    // `source: { live: true }`; the row's `_id` is the bundle reference (the
    // resolver calls `getBundleUrls(backendId)` directly without consulting any
    // URL string). Absent for builtins, npm-source designs, and
    // not-yet-published live designs.
    bundleStorageId: v.optional(v.id('_storage')),
    bundleCssStorageId: v.optional(v.id('_storage')),
    // Whether the design system's manifest declares a frame wrapper
    // (`build.frame` path or inline `build.frameSource`), stamped at
    // publish time by the daemon / CI from the manifest. The frame is build
    // config (stripped from this row's `yaml`), so consumers that only see
    // the row can't otherwise tell. The journey-import agent reads this to
    // know the canvas already wraps every state in the library's
    // theme/provider/global-CSS context, so it shouldn't reproduce app-wide
    // base styles (body background, base typography) and duplicate them.
    // Absent on rows published before this column / by an older binary.
    hasFrame: v.optional(v.boolean()),
    // Byte sizes of the two bundle blobs, captured at finalize-time from
    // `ctx.storage.getMetadata`. Recorded for reporting a
    // workspace's total without re-reading every blob's metadata. Optional
    // because older rows do not have them. Missing values count as 0 in a sum.
    bundleBytes: v.optional(v.number()),
    bundleCssBytes: v.optional(v.number()),
    // Multi-asset (code-split / Web Worker) bundles. A design system whose
    // components lazy-import or spawn a Web Worker (e.g. a Shiki/Monaco code
    // block) can't ship as a single inlined file — Vite emits a worker chunk
    // plus split chunks that reference each other by relative URL. The daemon
    // (or CI publish) uploads the whole dist/ tree and records it here; the
    // `/api/ds-assets/<id>/<hash>/<path>` HTTP route serves every asset under
    // one path-addressable base so `new Worker(new URL('./assets/x.js',
    // import.meta.url))` + the worker's lazy `import()`s resolve. Absent on
    // single-file design systems (the overwhelming majority) — those keep
    // reading `bundleStorageId`. Even when present, `bundleStorageId` is still
    // set to the entry (bundle.js) blob so legacy readers keep working
    // unchanged.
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
    // Entry asset path within `bundleAssets` (always "bundle.js") — the module
    // the canvas imports; the rest resolve relative to it.
    bundleEntryPath: v.optional(v.string()),
    // SHA-256 over the whole asset set (sorted path + bytes). Doubles as the
    // capability + cache key in the asset URL: it changes iff any asset's
    // path/content changes, so the route can send `immutable` cache headers
    // and reject hash-mismatched requests.
    bundleContentHash: v.optional(v.string()),
    // Daemon-managed metadata for live design systems. Set by
    // `publishLocalBundle` on every successful daemon build. Surfaces in
    // `_design-systems/_status.md` as "last published 2 minutes ago by
    // sam@…", and lets the daemon detect "no rebuild needed" on resume by
    // comparing the local entry-graph hash against `jsHash`. Absent for any
    // DS that isn't live or hasn't been published yet.
    publishedBundle: v.optional(
      v.object({
        jsHash: v.string(),
        cssHash: v.optional(v.string()),
        // Size of the CSS chunk in bytes. Server-derived from
        // `ctx.storage.getMetadata(bundleCssStorageId).size` at publish
        // time, never trusted from the client. The `ds_status_md`
        // renderer fires a "bundle has 0 KB CSS, you probably need
        // --frame" hint when this is `Some(0)` (or absent + no
        // `bundleCssStorageId`). Absent on rows published before the
        // field shipped.
        cssBytes: v.optional(v.number()),
        publishedAt: v.number(),
        publishedBy: v.id('users'),
        // Tells the tray daemon (and `_status.md` writer) whether the last
        // rotation came from an engineer's laptop or from a CI runner. Optional
        // because rows written before the CI-publisher feature shipped have no
        // value — readers treat absent as 'desktop' for back-compat. Stamped
        // server-side by the mutation, never trusted from a client arg.
        publisherKind: v.optional(
          v.union(v.literal('desktop'), v.literal('ci')),
        ),
        // Set only when `publisherKind === 'ci'`. References the
        // `workspaceApiTokens` row the publisher authenticated with, so
        // revocations can be traced back to specific tokens. Optional even
        // for `ci` rotations so a token deletion doesn't leave a dangling id.
        publisherTokenId: v.optional(v.id('workspaceApiTokens')),
      }),
    ),
    // Snapshot of the bundle's named exports, captured at publish time by
    // the CI publisher (`run_ci_publish` → `publishLiveManifestViaToken`).
    // Pure metadata: the runtime resolver never reads it. Surfaces as
    // `_design-systems/<slug>.exports.txt` in the sync folder so coding
    // agents authoring `scope:` have a copy-from list, and feeds the
    // editor's "available exports" hint next to the read-only `scope:`
    // field for CI-managed rows. Absent for non-CI rows and for CI rows
    // published before this column shipped.
    bundleExports: v.optional(v.array(v.string())),
    // The bundle's exports that come from an installed npm package, such as
    // `Button` from `@usememos/ui`, as the build driver found them. Their
    // source is not in the repository, so the editor does not offer to edit
    // them. Set on each bundle publish. Absent for rows published before the
    // daemon sent it.
    packageExports: v.optional(v.array(v.object({ name: v.string(), package: v.string() }))),
    // Sticky pointer to *who owns the manifest* for this row. `'ci'` and
    // `'desktop'` both mean the design system's YAML is authored in a repo
    // file (`statecraft.yaml` next to the bundle entry) and pushed by a
    // build pipeline — `'ci'` by `statecraft publish`, `'desktop'` by the
    // local daemon mirroring the manifest on every rebuild (issue #49
    // follow-up). For both, the web editor flips read-only and the `update`
    // mutation rejects YAML writes so a stale browser session can't race the
    // file. `'web'` (or absent) means the YAML is edited through the web
    // editor as before. Stamped server-side by `publishLiveManifestViaToken`
    // (ci) / `publishLiveBundle` + `pushLiveManifest` (desktop); never
    // trusted from a client arg. Why a separate column rather than deriving
    // from `publishedBundle.publisherKind`: that field flips per-publish, so
    // a stray publish on a manifest-managed row would silently re-enable the
    // editor. `manifestSource` is sticky and explicit.
    manifestSource: v.optional(
      v.union(v.literal('web'), v.literal('ci'), v.literal('desktop')),
    ),
    // Validation status published by one of four writers — the frontend
    // resolver when it actually loads the DS, the CLI import flow, the tray
    // watcher after a file edit, or the daemon's periodic health check.
    // Agents read this via `_design-systems/_status.md` so they can tell
    // when a DS they just wrote is actually usable in the canvas.
    //
    // `checkedAt` is the ordering key — `updateStatus` drops writes older
    // than the current row to stop a stale poll from clobbering a fresh
    // resolve. Optional because existing rows predate the field and
    // brand-new rows start unchecked.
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
            // A command the user can choose to run before building again,
            // such as the folder's install command. Written by the daemon
            // (`daemon/core/src/setup_command.rs`). Never run without a click.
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
        // row can be `ok: true` and still carry these, which is the point — the
        // build worked and the manifest, or the bundle it produced, is likely
        // not what the author meant. Absent on rows written by a binary that
        // predates the field.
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
    // Build-progress surface for live design systems. Written by the
    // daemon's build loop at phase boundaries via `recordBuildState`. Read by
    // the CLI's `live status --wait` / `import --wait` / `live build --wait`
    // verbs as the polling target so users (and coding agents) can block on
    // the actual build outcome instead of grepping `_status.md`.
    //
    // `attemptId` is server-minted on each new build (Starting transition) and
    // preserved on within-build phase updates so a polling client can tell
    // "still in this build" from "build A finished, build B is now in flight"
    // — without it the watcher's rapid-save debounce + backoff would conflate
    // back-to-back attempts. The CLI tracks the id it first saw and treats a
    // change as "new build started" rather than terminal.
    //
    // Phase tokens are `'build' | 'publish'` only, matching what the build
    // loop currently emits via `mark_build_phase`. Finer granularity (install
    // / workspace-build / vite split) can land later — for now agents care
    // about terminal state and "is it still moving" more than the exact phase.
    //
    // Absent for any DS that isn't live and for live rows that
    // haven't had a build since the column shipped.
    // The repo's own Vite dev server that the team server runs for this
    // design system, for everyone in the workspace. Frames load components,
    // React and CSS from it, so a new class shows without a build. Only the
    // team server's worker writes it. A desktop app records its own dev
    // server in `personalDevServers`. Paths are relative to `origin`. Absent
    // when no dev server is running.
    devServer: v.optional(
      v.object({
        // Absent on rows written before status existed, which were always running.
        status: v.optional(v.union(v.literal('running'), v.literal('failed'))),
        origin: v.optional(v.string()),
        entry: v.optional(v.string()),
        peers: v.optional(v.array(v.object({ specifier: v.string(), path: v.string() }))),
        preambles: v.optional(v.array(v.string())),
        startedAtMs: v.number(),
        // Set when a team server runs the dev server. Browsers reach it at
        // this signed path on the canvas address, through the server's proxy,
        // and `origin` is the loopback address only the proxy can reach. See
        // `lib/devServerAccess.ts`.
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
    // The latest "Update from repo" request. The team server's worker fetches
    // the repo into a clone it keeps, publishes it, and runs its dev server.
    // See `backend/repoUpdates.ts`.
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
        // What the update fetches. A new request for the same target while
        // this one is queued or running is skipped. See `lib/repoUpdate.ts`.
        target: v.optional(
          v.object({
            repo: v.string(),
            branch: v.optional(v.string()),
            path: v.string(),
            commit: v.optional(v.string()),
            // The git connection whose credential the update uses. A new
            // connection is a new target, so the update runs again with it.
            connectionId: v.optional(v.string()),
          }),
        ),
        attemptId: v.optional(v.string()),
        claimedAtMs: v.optional(v.number()),
        completedAtMs: v.optional(v.number()),
        // The commit the clone is at after the update.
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
        // Mirrors `publishedBundle.publisherKind` — stamped on every build so
        // the CLI can detect "ok came in but our attemptId never went through
        // building" → foreign publish (exit 4). Absent on Starting transitions
        // until the build reaches a terminal state.
        publisherKind: v.optional(
          v.union(v.literal('desktop'), v.literal('ci')),
        ),
        // The member whose daemon or token wrote this build. The server sets
        // it from the caller. The pages read failures from
        // `memberBuildFailures`, not from here. Absent on rows written before
        // the field existed.
        userId: v.optional(v.id('users')),
        // No longer written. Kept so a row written by an earlier build of
        // this change still validates.
        basePublishedAt: v.optional(v.number()),
      }),
    ),
    // Ephemeral marker for PR-review-scoped DS rows. Set only on rows minted
    // by the PR-review DS-build child (see `prReviewRuns.spawnDsBuildChild`).
    // When set, the row is hidden from the editor's DS picker, settings, and
    // gallery — it exists only to back the render of one PR-review run's
    // preview projects. Cleaned up by `cleanupEphemeralDs` on the parent's
    // terminal state (or by a safety-net cron if the worker died mid-cleanup).
    // Direct `get` / `getBySlug` queries are intentionally not filtered so the
    // journey-import worker's `getDsForRun` resolves the row at render time.
    prReviewRunId: v.optional(v.id('runs')),
    // Component-editing preview row (issue #164, decision 6). Set on the one
    // preview row belonging to a parent design system; it holds that system's
    // pending component edits, built from the tree the pull request would
    // carry. Points up at the parent so the editor can answer "does the
    // project's design system have a preview?" from the adapter list it already
    // has, without a second query.
    //
    // Deliberately not the same thing as `prReviewRunId`: preview rows are
    // long-lived relative to a run and are explicitly excluded from
    // `_cleanupEphemeralDsSweep`. Three things remove one, all of them in
    // `lib/pendingEdits.ts`: an explicit `designSystemPreviewRuns.discard`, the
    // parent-DS delete cascade, and `reapPreviewIfNoPendingEdits` when the last
    // pending edit is reverted or cleared. That third one is not housekeeping:
    // the Discard button lives inside a section that renders nothing at zero
    // edits, so without it a surviving preview row is unreachable while the
    // Live ⇄ Preview switcher still offers it. They are meant to be
    // *resolvable* by the editor, so they must stay visible to
    // `listForWorkspace` — which already includes ephemerals for exactly this
    // reason. Picker UIs filter client-side.
    previewOfDesignSystemId: v.optional(v.id('designSystems')),
    // Which components this preview bundle was built from. Set only on a
    // preview row, alongside `previewOfDesignSystemId`.
    //
    // Stored on the row rather than read back through the build run, because
    // the row is the artifact and the run is only its history. Answering "what
    // does the current preview cover" by joining to a run goes stale the moment
    // another run starts. It also means anything already resolving the adapter
    // knows the covered set for free, which lets a comment written while
    // previewing record what was in view (decision 6).
    //
    // Component names rather than project ids: the component projects can be
    // reverted away, and the note should still read a year later.
    previewCoveredComponents: v.optional(v.array(v.string())),
    // Repo identity for this design system (issue #164, decision 8).
    //
    // The row stored no repo/ref for any load kind before this. Live systems
    // recorded repo identity only machine-locally (`~/.statecraft/
    // live-sources.json`, which holds
    // an absolute folder path and nothing else) and CI publish tokens
    // carry no repo either — so "open a PR against the design system's repo"
    // had nothing to fill in. Both halves of component editing need it: the
    // handoff opens the PR there, and the preview is an export-agent run
    // against a clone of it.
    //
    // Which repo, not which commit. No ref, no SHA: Statecraft makes no git
    // calls in this path and staleness is content-based (decision 10). Mirrors
    // the shape already on a DS-import run's `repoSource`, including
    // `kind: 'folder'` — which deliberately carries no recoverable path, so
    // folder-imported systems can do the editing half but not the PR half.
    repoSource: v.optional(
      v.object({
        kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
        ...gitRepoSourceFields,
        repo: v.optional(v.string()),
        ref: v.optional(v.string()),
        label: v.optional(v.string()),
      }),
    ),
    // True when `repoSource` came from the `repo:` block in `statecraft.yaml`.
    // The editor then shows it read-only: the file is the source of truth.
    repoSourceFromManifest: v.optional(v.boolean()),
    // Repo-relative path to the manifest that builds this design system —
    // `statecraft.yaml` at the root for most, but not all. The preview build
    // needs it to invoke `statecraft publish` inside a clone; hardcoding the
    // conventional path silently fails for any repo that doesn't use it.
    manifestPath: v.optional(v.string()),
    // Pending-claim marker for PR-review v2's runner-build path. Set when
    // `mintEphemeralPublishToken` mints an ephemeral row before the action
    // has POSTed `/api/pr-reviews/run` (the action does the build on the
    // runner, then posts). The matching `prReviewRuns._createFromHttp` call
    // claims the row by clearing this field and setting `prReviewRunId`.
    // If `_createFromHttp` never arrives (action killed mid-publish, GH
    // workflow cancelled), the cleanup cron deletes the row once
    // `now > expiresAt`. Mutually exclusive with `prReviewRunId` in practice:
    // claimed rows have `prReviewRunId` set and `pendingPrReview` cleared.
    pendingPrReview: v.optional(
      v.object({
        repo: v.string(),
        // Same namespacing problem as `prReviewRuns` — without it the
        // idempotent re-mint below could cross-claim a row minted for the same
        // repo path and number on a different host. Absent ⇒ github.
        provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
        host: v.optional(v.string()),
        prNumber: v.number(),
        headSha: v.string(),
        expiresAt: v.number(),
      }),
    ),
    // Sweep discriminator: `true` on every PR-review-scoped ephemeral row
    // (both pending-claim rows and claimed rows), stamped at insert time. Lets
    // `_cleanupEphemeralDsSweep` read only ephemeral rows via the
    // `by_is_ephemeral` index instead of scanning the whole table. The old
    // `.filter(neq prReviewRunId, undefined)` walked every row in the index
    // (i.e. the entire table) because `.filter()` runs after the read — ~15
    // GB/month of DB read bandwidth at the old cadence. Stays `true` for the
    // row's whole life; a reaped row is deleted rather than un-flagged.
    isEphemeral: v.optional(v.boolean()),
  })
    .index('by_repo_update_status', ['repoUpdate.status'])
    .index('by_repo_source_kind', ['repoSource.kind'])
    .index('by_workspace', ['workspaceId'])
    .index('by_workspace_slug', ['workspaceId', 'slug'])
    .index('by_workspace_builtin', ['workspaceId', 'builtinKey'])
    .index('by_pr_review_run', ['prReviewRunId'])
    .index('by_is_ephemeral', ['isEphemeral']),

  /**
   * The YAML bodies of a design system, held off the `designSystems` row.
   *
   * These three fields were 85-92% of a `designSystems` document (~97 KB/row
   * measured), and `listForWorkspace`'s `.collect()` materialises whole
   * documents before its projection drops them, so every reactive re-fire of
   * the workspace DS list read every body of every row. At 33 rows that is
   * ~1.5 MB per execution, over Backend's 1s query budget. Splitting them out
   * makes every read of `designSystems` cheap: this query, the `remove`
   * cascade, the ephemeral sweep, and any future `by_workspace` scan.
   *
   * Read via `backend/lib/designSystemBodies.ts`, never directly. Writes must go
   * through `writeDesignSystemBody` so the ~16 sites that set `yaml` cannot
   * drift from the body row.
   */
  designSystemBodies: defineTable({
    designSystemId: v.id('designSystems'),
    yaml: v.string(),
    // Mirrors the same-named fields on `designSystems`. See the comments there
    // for when each is populated — the semantics are unchanged by the move.
    manifestYaml: v.optional(v.string()),
    generatedStatecraftYaml: v.optional(v.string()),
  }).index('by_design_system', ['designSystemId']),

  // The collaborative-doc update log. This row is metadata only, the update
  // bytes live in `yjsUpdateBodies`, one row each. See `backend/lib/yjsLog.ts`.
  //
  // Why the split (issue #266): `listIdsForProject` returns metadata but its
  // handler `.collect()`s whole documents, and Backend charges bytes *read*, not
  // bytes returned. With the blob inline, listing a project's update ids read
  // its entire history — so one heavily-edited project crossed the 16 MB
  // per-execution cap and became unopenable in the editor, unsyncable by the
  // daemon, and undeletable (`deleteProjectCascade` collects the log too).
  // The optional `since` bound fixed steady-state bandwidth but every cold path
  // passes no `since`, which is exactly where the whole history is wanted.
  // Trimming the projection could never fix that; the bytes had to leave the row.
  yjsUpdates: defineTable({
    projectId: v.id('projects'),
    clientId: v.string(),
    kind: v.union(v.literal('update'), v.literal('snapshot')),
    // Byte length of the matching `yjsUpdateBodies` row. Lets `getBytes`
    // enforce its budget before reading a blob, and lets compaction choose a
    // merge window without reading any bytes at all. Optional forever —
    // `undefined` means "unknown", which compaction treats as not-mergeable
    // rather than guessing.
    byteLength: v.optional(v.number()),
  })
    // Backend appends `_creationTime` to every index automatically, so this
    // single `by_project` index doubles as a (projectId, _creationTime)
    // range-scan index. `listIdsForProject` uses it with `.gt(...)` to
    // read only rows newer than the caller's `since`.
    .index('by_project', ['projectId']),

  // Update bytes for one `yjsUpdates` row. Split out so the metadata table can
  // be scanned without paying for the blobs — see the note above.
  yjsUpdateBodies: defineTable({
    updateId: v.id('yjsUpdates'),
    // Denormalised so the project-wide delete sweep can page this table
    // directly instead of re-reading every parent row first. Deleting a body
    // still requires reading it (Backend has no id-only scan), so that sweep is
    // batched and self-rescheduling.
    projectId: v.id('projects'),
    bytes: v.bytes(),
  })
    .index('by_update', ['updateId'])
    .index('by_project', ['projectId']),

  // Externalized version-snapshot bodies. The synced Y.Doc keeps only snapshot
  // metadata (id, version, timestamp, name, source, phase, dataHash) in its
  // `snapshots` array; the full project copy (`{ states, transitions, goal,
  // description, canvasElements }`) lives here as a `_storage` blob, keyed by
  // the snapshot's `snap-<ts>` id. This keeps the synced doc small no matter
  // how many agent chat turns run — each turn used to embed two full project
  // copies inline, which pushed heavily-edited projects past Backend's 16 MB
  // per-query read limit and made them un-loadable.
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

  // Images dropped or pasted onto the canvas (issue #198). The blob lives in
  // Backend `_storage`; this row is the durable record and its byte size. The
  // `<img>` source baked into a state's JSX/`<template>` carries the stable
  // `getUrl` serving URL (not base64, that would bloat the 16 MB-capped Y.Doc
  // and the daemon's on-disk `states/` files) plus a `data-sc-image-id` =
  // `storageId`. A code handoff uses that id to copy the image into the
  // repository (`lib/handoffImages.ts`), and a future mark-and-sweep GC can use
  // it to match references back to these rows. `by_storage` supports both.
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

  // Cached screenshots of a design system's palette components.
  //
  // The Components dock panel used to render every component as a live iframe,
  // each evaluating the whole design-system bundle in its own realm. The editor
  // now captures each component once (one offscreen frame renders them all in
  // turn) and shows a PNG. Storing them here rather than per-browser means a
  // second machine, a teammate, or a cleared cache pays nothing.
  //
  // `ns` is the unit of invalidation: it encodes the bundle generation, the
  // frame's CSS/tokens/fonts, the framework, the theme, the device pixel ratio
  // and the slot size (see src/components/palette/previewShotKey.ts). Anything
  // that could change what a component looks like lands every shot in a fresh
  // namespace at once, and the previous one is swept. A shot is therefore never
  // updated in place, only superseded — which is also why there is no
  // `updatedAt`.
  //
  // A side table rather than an array column on `designSystems`: a hundred-
  // component catalog is a hundred rows and Backend charges for documents read,
  // so folding them into the row would make every unrelated read of a design
  // system pay for its screenshots.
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
    .index('by_workspace_session', ['workspaceId', 'sessionId']),

  emailPreferences: defineTable({
    userId: v.id('users'),
    workspaceInvites: v.boolean(),
    commentNotifications: v.boolean(),
    // Agent-run outcomes — "your import needs you" / "your import failed".
    // Optional because every existing row predates it; readers default it to
    // `true` (see `users.getNotificationPreferences`) rather than backfilling.
    runNotifications: v.optional(v.boolean()),
    unsubscribeToken: v.string(),
  })
    .index('by_user', ['userId'])
    .index('by_unsubscribe_token', ['unsubscribeToken']),

  notifications: defineTable({
    userId: v.id('users'),
    // `run` covers agent-run outcomes (currently design-system imports). The
    // same union is duplicated in `notifications._insertMany`'s validator,
    // widening one without the other is accepted by the compiler and rejected
    // at runtime.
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

  // Long-lived workspace-scoped API tokens. Minted by a workspace editor
  // (typically via `statecraft tokens mint` or the workspace settings UI) so
  // a CI runner can publish `kind: live` design-system bundle rotations
  // without holding a JWT + refresh token. The plaintext token (`sck_<32B
  // base64url>`) is shown to the minter exactly once and never stored — only
  // `tokenHash = sha256(plaintext)` lands here. Auth lookup happens via the
  // `by_token_hash` index from the `CiToken` BackendCredentials provider; the
  // resulting session inherits `createdBy`'s identity, so downstream
  // `requireMembership` / `assertWorkspaceWritable` work unchanged.
  //
  // `scopes` is intentionally an array — `bundle:publish` gates CI design-
  // system bundle rotations, `pr-review:run` gates the GitHub Action that
  // queues a PR-review run. A single minted token can carry both scopes if
  // the user opts in; the editor-side mint UI surfaces a checkbox per scope.
  // `revokedAt` and `expiresAt` are both optional; `expiresAt: undefined`
  // means never auto-expires.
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
    // Server-enforced binding: when set, this token can only publish to the
    // named `designSystems` row. Set by `mintEphemeralPublishToken` for
    // PR-review v2 runner-side publishes so a leaked ephemeral token can't
    // be used to overwrite any other DS (including the canonical one).
    // Enforced inside `publishLiveManifestViaToken` — see comments there.
    // Tokens without this field set retain their existing scope-only
    // behaviour (e.g. customer's CI `STATECRAFT_TOKEN` publishes to whatever
    // slug their `statecraft.yaml` names).
    boundDesignSystemId: v.optional(v.id('designSystems')),
  })
    .index('by_workspace', ['workspaceId'])
    .index('by_token_hash', ['tokenHash']),

  // Short-lived PKCE-style tickets bridging the browser handoff flow to the
  // desktop tray. Minted when a signed-in browser user authorizes a desktop
  // app, redeemed once by the tray submitting the matching `codeVerifier`.
  // TTL ~2 minutes; `consumedAt` is set on successful redeem so replay
  // attempts are no-ops.
  desktopAuthTickets: defineTable({
    ticketId: v.string(),
    // base64url(sha256(codeVerifier)) — the tray keeps the `codeVerifier`
    // secret and proves possession at redemption time. Challenge is safe to
    // transit via the deep link and to store at rest.
    challenge: v.string(),
    userId: v.id('users'),
    expiresAt: v.number(),
    consumedAt: v.optional(v.number()),
  })
    .index('by_ticket', ['ticketId'])
    .index('by_expires_at', ['expiresAt']),

  // Canvas-reported render status per (project, state). Written by an open
  // browser whenever react-live throws during a state render (or whenever
  // the client's local Babel parse fails). Read by the daemon to merge into
  // each project's `_status.md` so coding agents can see whether their JSX
  // edits actually rendered, not just whether they parsed.
  //
  // One row per (projectId, stateId), upserted by the latest writer to see
  // the error. Cleared (row deleted) when both error fields go null. Rows
  // persist across browser refreshes; daemon callers treat rows older than
  // ~60s as stale (no canvas currently watching).
  //
  // Presence-as-heartbeat: the daemon also reads `presence` for the project
  // to distinguish "no row because no error" (presence fresh) from "no row
  // because no canvas open" (presence stale).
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
      }),
    ),
    reportedAt: v.number(),
    reportedBy: v.id('users'),
    clientVersion: v.string(),
    // Which writer produced this row. Browsers write `runtimeError` from
    // react-live's catch + occasionally `parseError` from local Babel parse;
    // the daemon writes `parseError` from its Layer 1 scope check
    // (`state_status::validate_state`); the journey-worker's render
    // harness writes either slot when its post-flight render check fails
    // and auto-refinement can't recover. All paths share the table so the
    // CLI's `project errors --wait` has one polling target, and this field
    // tells them apart so writes from one source don't overwrite a fresher
    // write from another. Optional for rows written before this field
    // shipped; readers treat absent as `'browser'`.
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

  // System-level tokens for the journey-worker (and any future background
  // service) to authenticate to Backend. Mirrors `workspaceApiTokens` in
  // shape (hash-stored, scopes array, lifecycle fields) but is global, not
  // workspace-scoped — the worker processes runs across every workspace, and
  // user-level authorization is enforced inside each mutation via the run's
  // stamped `userId`. Plaintext format: `sct_<32 random bytes base64url>`,
  // shown once at mint, never persisted.
  //
  // The local stack mints the worker's token with `serviceTokens:mint` when it
  // starts (`scripts/local/stack.mjs`). There is no UI for tokens.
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
  // A user who installs Statecraft on their personal account plus two orgs
  // has three rows. `repositoriesCache` mirrors the install's repo subset for
  // snappy UI; invalidated by `installation_repositories` webhooks and force-
  // refreshed before any user-visible decision depends on the list.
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

  // Cached installation access tokens. GitHub installation tokens expire in
  // 1 hour; we reuse them across runs that fall inside the window to avoid a
  // JWT->install-token exchange on every clone. Encrypted with the existing
  // JOURNEY_GH_TOKEN_KEY.
  //
  // Tokens are now minted least-privilege (issue #210 Finding 4): a token
  // scoped to repo A with {contents,pull_requests}:write must never be reused
  // for repo B or for a read-only caller. So the cache key is
  // (installationId, repoId, permissionsKey) — `repoId` undefined = install-
  // wide (the repo-picker list call), `permissionsKey` a stable serialization
  // of the requested permission set. Rows predating this change carry neither
  // and simply miss the new lookup (harmless — they expire within the hour).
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

  // Short-lived state rows for the user-to-server OAuth dance, used only by
  // the manage-repos UI (PUT /user/installations/{id}/repositories/{id}
  // requires a user-to-server token, distinct from the sign-in OAuth). Rows
  // are consumed on callback or expire after ~10 minutes.
  // Single-use OAuth CSRF nonces. Named for GitHub because it was the only
  // provider when the table was created; issue #207 Phase 2 added GitLab rather
  // than renaming it, since a migration to fix a name is a bad trade. The DB
  // half lives in `backend/oauthStates.ts`.
  githubUserOAuthStates: defineTable({
    state: v.string(),
    userId: v.id('users'),
    // Where to send the user after the callback. Rides alongside the nonce
    // rather than being it; see the note in `lib/oauthState.ts` about the two
    // different things called `state`.
    redirectTo: v.string(),
    // Absent ⇒ 'github'. Checked on consume, so a nonce minted for the
    // (read-only) GitHub manage-repos dance can't be redeemed at the GitLab
    // callback, which persists a credential.
    provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
    createdAt: v.number(),
  })
    .index('by_state', ['state'])
    .index('by_user', ['userId']),





  // A chat thread (one conversation) inside a project's Agents tab. Each
  // project has its own independent list of threads — the ChatGPT/Claude
  // "multiple chats you can navigate between" pattern. `title` is derived
  // client-side from the first user message (no LLM call); `updatedAt` is
  // bumped on every appended message so `listThreads` can sort most-recent
  // first. See backend/editorAgent.ts + src/components/AgentsPanel.tsx.
  editorAgentThreads: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    title: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_project', ['projectId', 'updatedAt']),

  // Persisted transcript for the in-editor Claude chat panel. One row per
  // message (user / assistant / tool turn), keyed to its `threadId` (and the
  // `projectId` the chat was started in, kept for `by_project` scans +
  // legacy adoption). `blocks` is a JSON string of the message's content
  // blocks (text / tool_use / tool_result / thinking-summary) so the panel
  // can re-render history after a reload. `checkpoint`, present on the
  // assistant message that opens a turn with canvas edits, is a JSON map of
  // `{ [projectId]: serialized-pre-edit-content }` powering the "restore to
  // before this change" affordance (independent of the yjs UndoManager).
  // `threadId` is optional so legacy single-chat rows (pre-threads) validate;
  // `adoptLegacy` lazily wraps them into one thread on first load.
  // See backend/editorAgent.ts + src/agent/editorCheckpoints.ts.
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
    .index('by_thread', ['threadId', 'createdAt']),

  // BYO Anthropic key at rest, AES-GCM encrypted (see backend/agentKeys.ts). Only `last4` is ever returned to the client; the worker
  // gets the decrypted key over the service-token channel only.
  userAnthropicKeys: defineTable({
    userId: v.id('users'),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    createdAt: v.number(),
  }).index('by_user', ['userId']),

  // Third-party publish-destination credentials (issue #208 Phase 2). A user
  // pastes an API token for a tool their team plans in (Linear, Notion, …); the
  // token is AES-GCM encrypted at rest (lib/secretBox, under INTEGRATION_ENC_
  // SECRET) exactly like userAnthropicKeys, only `label`/`last4` reach the
  // browser, and the plaintext travels to the worker only over the service-token
  // channel (getIntegrationTokenForRun). User-scoped, matching githubInstallations
  // + userAnthropicKeys, a proposal resolves its owner's credential at run time.
  // One row per (user, provider).
  integrationCredentials: defineTable({
    userId: v.id('users'),
    provider: v.union(v.literal('linear'), v.literal('notion')),
    ciphertext: v.string(),
    iv: v.string(),
    // Human label captured when the token was verified (e.g. the Linear org /
    // Notion workspace name) — shown on the connection card.
    label: v.string(),
    last4: v.string(),
    createdAt: v.number(),
  }).index('by_user', ['userId']).index('by_user_provider', ['userId', 'provider']),

  // A user's connected Figma account (Import-from-Figma flow). Unlike the
  // GitHub App (a server-to-server installation token minted from a private
  // key) this is an authorization-code OAuth grant: we store the access token
  // and a refresh token, both AES-GCM-encrypted at rest (shared lib/secretBox,
  // under FIGMA_TOKEN_ENC_SECRET → INTEGRATION_ENC_SECRET → AGENT_KEY_ENC_SECRET).
  // Figma access tokens expire (~90d) so `getFigmaTokenForRun` refreshes on
  // demand via the refresh token. Only `handle`/`email` ever reach the browser;
  // plaintext tokens travel to the worker exclusively over the service-token
  // channel. One row per user (a re-connect upserts).
  figmaConnections: defineTable({
    userId: v.id('users'),
    accessTokenCipher: v.string(),
    accessTokenIv: v.string(),
    // How the token is presented to Figma. 'oauth' (or absent, for rows
    // written before personal tokens existed) is an OAuth access token sent as
    // `Authorization: Bearer` and refreshed before expiry. 'pat' is a personal
    // access token the user pasted, sent as `X-Figma-Token`, with no expiry we
    // know of and nothing to refresh from.
    tokenKind: v.optional(v.union(v.literal('oauth'), v.literal('pat'))),
    // OAuth only. A 'pat' row leaves these unset.
    refreshTokenCipher: v.optional(v.string()),
    refreshTokenIv: v.optional(v.string()),
    // Epoch ms when the access token expires; refreshed lazily before use.
    // OAuth only.
    accessTokenExpiresAt: v.optional(v.number()),
    // Identity captured from GET /v1/me at connect time, for the account card.
    figmaUserId: v.string(),
    handle: v.string(),
    email: v.optional(v.string()),
    scope: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_user', ['userId']),

  // Short-lived state rows for the Figma authorization-code OAuth dance —
  // direct analog of githubUserOAuthStates. Consumed on callback or expire
  // after ~10 minutes.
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

  // Credentials for git hosts other than GitHub (issue #207): gitlab.com,
  // self-hosted GitLab, Gitea, Bitbucket, any HTTPS remote.
  //
  // This isn't `githubInstallations` because a GitHub App is structurally a
  // different animal: nothing is held at rest, tokens are minted on demand
  // from a private key, live ~1h, and are scoped per-repo per-permission.
  // Folding that into a credential store would mean giving up its security
  // model to win a table. It isn't `integrationCredentials` either, because
  // that table is unique on `by_user_provider` (one Linear connection, one
  // Notion connection), whereas a user can reasonably hold credentials for
  // gitlab.com, their company's self-hosted instance, and a single
  // repo-scoped token for a client's Gitea at the same time. So this is its
  // own table, reusing that one's crypto (lib/secretBox), its
  // verify-before-persist discipline, and its service-token worker channel.
  gitConnections: defineTable({
    userId: v.id('users'),
    // 'gitlab' unlocks the native API paths (project autocomplete, merge
    // requests, issues). 'generic' is clone-only: we can read the repo and
    // nothing else, which is all import and plan-grounding ever need.
    // 'github' is a GitHub personal access token (host github.com), used for
    // `repoSource.kind: 'github'` when no GitHub App installation covers the
    // repo. It is never offered to the `kind: 'git'` arm, and
    // `listConnections` leaves it out; see `lib/gitCredential.ts`.
    provider: v.union(v.literal('gitlab'), v.literal('generic'), v.literal('github')),
    // Canonical host, normalized by `lib/ssrfGuard.normalizeGitHost`:
    // lowercased, no trailing dot, `host` or `host:port` for https and
    // `http://host[:port]` for http. Always re-checked
    // against `checkGitHostForSsrf` at use time, not just at save time.
    host: v.string(),
    // Display name for the connection card (the GitLab username/instance name
    // when we could resolve one, else the host).
    label: v.string(),
    // How the token is presented to git. Decides the URL userinfo:
    //   oauth2       → `oauth2:<token>@host`        (gitlab)
    //   basic        → `<username>:<token>@host`    (bitbucket, gitea)
    //   bearer       → `x-token-auth:<token>@host`  (token-as-password hosts)
    authScheme: v.union(v.literal('oauth2'), v.literal('basic'), v.literal('bearer')),
    tokenUsername: v.optional(v.string()),
    // lib/secretBox SecretBlob. Same shape + same env secret as
    // integrationCredentials.
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
    // --- GitLab OAuth only. PAT connections leave these unset. ---
    refreshCiphertext: v.optional(v.string()),
    refreshIv: v.optional(v.string()),
    accessTokenExpiresAt: v.optional(v.number()),
    // Refresh lease (issue #207 Phase 2). GitLab access tokens live ~2h and
    // refresh tokens rotate on use: spending one invalidates it. Two runs
    // refreshing concurrently would therefore invalidate each other and leave
    // the connection dead, an intermittent failure with no obvious cause.
    //
    // A refresh is claimed before the network call rather than reconciled
    // after it. A claimant holds this lease while it talks to GitLab; anyone
    // else waits and re-reads rather than spending the same refresh token.
    // Expiring rather than releasing means a worker that dies mid-refresh
    // unblocks itself.
    refreshLeaseUntil: v.optional(v.number()),
    // What the user actually consented to, coarsely. GitLab has no
    // fine-grained OAuth scopes: the narrowest OAuth grant that can open a
    // merge request is `api`, which is account-wide read/write. So an OAuth
    // connection starts 'read' (read_api + read_repository, enough for every
    // import and every plan) and only escalates on an explicit, separate
    // re-authorization. The credential resolver refuses a write against a
    // 'read' connection rather than letting it fail as an opaque 403 mid-run.
    grantedScope: v.optional(v.union(v.literal('read'), v.literal('write'))),
    // The same question answered precisely, when the host can answer it.
    //
    // GitLab's fine-grained personal access tokens (beta 18.10, GA 19.2) grant
    // named `resource: action` permissions, and
    // `GET /personal_access_tokens/self` reports them back. When we could read
    // them, this holds the exact list and the resolver gates on the specific
    // permission an operation needs, so a refusal can say which one is
    // missing.
    //
    // Absent does not mean empty. Introspection is itself permission-gated
    // (`Personal Access Token: Read`), returns nothing on a pre-19.2 instance,
    // and doesn't exist off GitLab. Unset therefore means "unknown", and the
    // resolver falls back to the coarse `grantedScope` rather than refusing.
    grantedPermissions: v.optional(v.array(v.string())),
    externalUserId: v.optional(v.string()),
    externalUsername: v.optional(v.string()),
    // 'host' → the credential covers every repo on this host.
    // 'repo' → it covers exactly `repoPath` (a deploy/project token).
    scopeKind: v.union(v.literal('host'), v.literal('repo')),
    repoPath: v.optional(v.string()),
    // Set when a refresh failed or the host rejected the token. The Integrations
    // card renders a Reconnect CTA instead of every future run failing the same
    // way with no explanation.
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

  // Single-row watermark for `backend/storageSweep.ts`, so each `_storage` blob
  // is checked once once it passes the grace window rather than re-scanning all
  // stored files on every cron tick.
  storageSweepCursor: defineTable({
    afterCreationTime: v.number(),
    seenAtBoundary: v.array(v.id('_storage')),
  }),
});
