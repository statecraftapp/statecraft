// Validators for the unified `runs` table, one arm per run kind.
//
// `runs` is a union table: `defineTable(v.union(arm, arm, ...))`, discriminated
// on `kind`. A flat table does not work, because several fields share a name
// across kinds but not a type or a meaning (`exportUnit`, `destination`,
// `coveredComponents`, `projectId`).
//
// Each arm is `v.object({ kind: v.literal(...), ...runSharedFields, ...own })`.
// `status` is per arm, because each kind has its own status vocabulary.
//
// Adding an arm means:
//   1. an arm validator below, added to `runsTableValidator`;
//   2. an entry in every `Record<RunKind, ...>` in `backend/lib/runs.ts`, which
//      TypeScript enforces.

import { v } from '../server/runtime/values';
import { gitRepoSourceFields } from './repoSourceFields';
import { proposedConfigFields } from './dsImportConfig';

// A command a build offers the user to run before building again, such as
// the folder's install command. Written by the daemon
// (`daemon/core/src/setup_command.rs`). Never run without a click.
export const setupCommandValidator = v.object({
  command: v.string(),
  cwd: v.string(),
  reason: v.string(),
  source: v.union(
    v.literal('installCommand'),
    v.literal('packageManager'),
    v.literal('nodeVersionManager'),
    v.literal('corepack'),
  ),
});

// A command export verify needs run before it can check the change, such as
// `npm install -g corepack`. `folder` is the install folder relative to the
// repository root. Verify never runs it, and nor does the editor: verify runs
// in a temporary copy that no allow-list on this computer covers, so the page
// shows the command as text.
export const verifySetupCommandValidator = v.object({
  command: v.string(),
  reason: v.string(),
  folder: v.optional(v.string()),
});

// Fields every run kind carries.
export const runSharedFields = {
  workspaceId: v.id('workspaces'),
  userId: v.id('users'),
  // Human-readable current step, `slug` or `slug:detail`.
  currentPhase: v.optional(v.string()),
  lastError: v.optional(v.string()),
  // Stamped fresh on every claim. Worker writes are fenced on it.
  attemptId: v.optional(v.string()),
  createdAt: v.number(),
  updatedAt: v.number(),
};

// ── Figma import ─────────────────────────────────────────────────────────────
// Read a Figma file instead of a repo. The survey enumerates the file's frames;
// after the user picks, the same run builds all of them into one project. See
// `ARCHITECTURE.md`.

export const figmaFrameValidator = v.object({
  nodeId: v.string(),
  name: v.string(),
  type: v.string(),
  // Figma absolute bounding box, used to pin the state on the canvas.
  box: v.object({ x: v.number(), y: v.number(), w: v.number(), h: v.number() }),
  // Short-lived rendered-PNG URL for the picker thumbnail (best-effort).
  thumbnailUrl: v.optional(v.string()),
  picked: v.boolean(),
});

export const figmaImportStatusValidator = v.union(
  v.literal('queued'),
  // Fetching the file and enumerating frames.
  v.literal('surveying'),
  // Frames enumerated; waiting for the user to pick which to import.
  v.literal('awaiting_pick'),
  // Building picked frames into the project.
  v.literal('building'),
  // Build finished.
  v.literal('idle'),
  v.literal('cancel_requested'),
  v.literal('failed'),
  v.literal('done'),
);

export const figmaImportRunValidator = v.object({
  kind: v.literal('figmaImport'),
  ...runSharedFields,
  status: figmaImportStatusValidator,
  // Set once the pick step mints the project, before the build phase.
  projectId: v.optional(v.id('projects')),
  // `figmaFileKey` is parsed from the pasted URL server side; `figmaNodeId` is
  // an optional page/section scope (absent = whole file).
  figmaFileKey: v.string(),
  figmaNodeId: v.optional(v.string()),
  figmaFileName: v.optional(v.string()),
  // The name of the page/section `figmaNodeId` points at. Separate from
  // `figmaFileName`, which is rendered under the label "Figma file:" and as the
  // Activity title. Both feed `deriveFigmaProjectName`.
  figmaScopeName: v.optional(v.string()),
  designSystemId: v.id('designSystems'),
  framework: v.union(v.literal('react'), v.literal('vue')),
  // Survey output. Each picked frame becomes one canvas state.
  frames: v.array(figmaFrameValidator),
});

// A prompt the user typed while the agent was working. The worker drains them
// between turns.
export const queuedUserPromptValidator = v.object({
  id: v.string(),
  text: v.string(),
  ts: v.number(),
  consumedAt: v.optional(v.number()),
});

// Set on a design-system or journey import that the user's own coding agent
// (Claude Code, Codex, Cursor, ...) carries out through `statecraft mcp`,
// in place of the worker. The worker never claims or sweeps such a run; the
// agent reads the user's decisions from the same fields the worker would.
// See `backend/agentRuns.ts`.
export const codingAgentValidator = v.object({
  // The name the agent gave, for example "Claude Code".
  name: v.string(),
  // When the agent last called a Statecraft tool for this run. The run page
  // uses it to tell the user when the agent has stopped.
  lastSeenAt: v.number(),
});

// ── Trace ────────────────────────────────────────────────────────────────────
// Capture a live web page and rebuild it as a frame in the user's design
// system. See `ARCHITECTURE.md`.

export const traceCaptureValidator = v.object({
  // `url` runs a server-side headless render; `html` parses pasted markup with
  // jsdom (no screenshot); `client` carries a digest the browser extension
  // built in the user's own browser, so the server fetches nothing.
  kind: v.union(v.literal('url'), v.literal('html'), v.literal('client')),
  url: v.optional(v.string()),
  html: v.optional(v.string()),
  // The `client` kind's computed-DOM digest, the direct input to the agent.
  digest: v.optional(v.string()),
  // The `client` kind's page URL. Shown in the run header, never fetched.
  sourceUrl: v.optional(v.string()),
  // Optional hint from the user ("just the pricing table").
  note: v.optional(v.string()),
});

export const traceDestinationValidator = v.union(
  v.object({ kind: v.literal('new-project') }),
  v.object({ kind: v.literal('existing-project'), projectId: v.id('projects') }),
);

export const traceStatusValidator = v.union(
  v.literal('queued'),
  // Capturing the page (headless render or jsdom parse, then the digest).
  v.literal('capturing'),
  v.literal('building'),
  // Frame materialized; the agent is ready for refinement.
  v.literal('idle'),
  v.literal('cancel_requested'),
  v.literal('failed'),
  v.literal('done'),
);

export const traceRunValidator = v.object({
  kind: v.literal('trace'),
  ...runSharedFields,
  status: traceStatusValidator,
  // Set once the worker mints (new-project) or attaches to (existing-project)
  // the project.
  projectId: v.optional(v.id('projects')),
  capture: traceCaptureValidator,
  destination: traceDestinationValidator,
  // Stamped server-side at create, from the chosen DS or the target project's.
  // Absent for a plain-HTML project.
  designSystemId: v.optional(v.id('designSystems')),
  framework: v.union(v.literal('react'), v.literal('vue')),
  // The page screenshot. The extension uploads it before dispatch; the url
  // path stores it after capture; pasted HTML has none.
  screenshotStorageId: v.optional(v.id('_storage')),
  // The captured page's <title>. Names a new project.
  captureTitle: v.optional(v.string()),
  queuedUserPrompts: v.array(queuedUserPromptValidator),
  // When the row became claimable. Set at create, except for an extension
  // capture that uploads a screenshot first: that row stays unclaimable until
  // `dispatchClientRun` attaches the screenshot and sets it.
  dispatchedAt: v.optional(v.number()),
});

// ── Shared by the repo-reading kinds ─────────────────────────────────────────

// Where a run reads its source from. Snapshotted from the design system at
// create time, so a re-import mid-flight cannot redirect an in-flight clone.
export const runRepoSourceValidator = v.object({
  kind: v.union(v.literal('github'), v.literal('git'), v.literal('folder')),
  ...gitRepoSourceFields,
  repo: v.optional(v.string()),
  ref: v.optional(v.string()),
  label: v.optional(v.string()),
});

// Set only for `repoSource.kind: 'folder'` (issue #244). Minted by the
// module's `authorizeFolderServe`, hashed at rest, verified by the relay. See
// `lib/folderRelay.ts`.
export const folderRendezvousValidator = v.object({
  secretHash: v.string(),
  expiresAt: v.number(),
  mode: v.optional(v.union(v.literal('read'), v.literal('apply'))),
});

// Local mode only. The canonical absolute path of the folder the user chose,
// recorded by the daemon on this machine. The worker reads the folder
// directly from this path instead of over the relay. Team servers never set
// it. See `lib/folderRelay.ts:recordLocalFolder`.
export const folderLocalFields = {
  folderLocalPath: v.optional(v.string()),
};

// ── Component import (issue #164) ────────────────────────────────────────────
// Read one design-system component's source out of its repo and re-express it
// as variant frames. The project it mints is the component's pending edit. See
// `ARCHITECTURE.md`.

export const componentImportStatusValidator = v.union(
  v.literal('queued'),
  v.literal('building'),
  v.literal('idle'),
  v.literal('cancel_requested'),
  v.literal('failed'),
  v.literal('done'),
);

export const componentImportRunValidator = v.object({
  kind: v.literal('componentImport'),
  ...runSharedFields,
  status: componentImportStatusValidator,
  designSystemId: v.id('designSystems'),
  componentName: v.string(),
  framework: v.union(v.literal('react'), v.literal('vue')),
  repoSource: runRepoSourceValidator,
  folderRendezvous: v.optional(folderRendezvousValidator),
  ...folderLocalFields,
  projectId: v.optional(v.id('projects')),
  // Resolved by the worker once it has located the component in the tree. The
  // write scope of a later handoff is re-derived from the manifest, not from
  // this field.
  componentSourcePath: v.optional(v.string()),
  // The component's file text at inline time, the "before" side handed to the
  // export agent. Not a staleness baseline.
  baseSource: v.optional(v.string()),
  // Set when the run reads the folder connected on this computer in place of
  // the design system's stored repository: where a pull request from this
  // edit goes. The worker notes on the run when the folder is on another
  // branch or has changes that are not committed.
  prBase: v.optional(v.object({ repo: v.optional(v.string()), ref: v.optional(v.string()) })),
  queuedUserPrompts: v.array(queuedUserPromptValidator),
});

// ── Preview build (issue #164) ───────────────────────────────────────────────
// One build per design system, covering every component with pending edits:
// the export agent writes them into one tree, which is built and published onto
// a preview design-system row. Not refinable.

export const previewBuildStatusValidator = componentImportStatusValidator;

export const coveredComponentValidator = v.object({
  projectId: v.id('projects'),
  componentName: v.string(),
});

export const previewBuildRunValidator = v.object({
  kind: v.literal('previewBuild'),
  ...runSharedFields,
  status: previewBuildStatusValidator,
  // The parent (canonical) design system whose pending edits this builds.
  designSystemId: v.id('designSystems'),
  repoSource: runRepoSourceValidator,
  folderRendezvous: v.optional(folderRendezvousValidator),
  ...folderLocalFields,
  // The `previewOfDesignSystemId` row the bundle publishes onto. Absent until
  // the first successful mint; reused in place across rebuilds.
  previewDesignSystemId: v.optional(v.id('designSystems')),
  // The component projects this build covers, resolved at create time, so the
  // run records what it built rather than what is pending now.
  coveredComponents: v.array(coveredComponentValidator),
  previewBundleHash: v.optional(v.string()),
});

// ── Proposal (issue #208) ────────────────────────────────────────────────────
// Read a project out of its Y.Doc, clone the repo read-only for grounding, and
// publish an implementation plan to a destination. See
// `ARCHITECTURE.md`.

export const proposalStatusValidator = v.union(
  v.literal('queued'),
  v.literal('cloning_repo'),
  v.literal('reading_project'),
  v.literal('generating'),
  v.literal('publishing_issue'),
  // Plan published; the agent is ready for refinement.
  v.literal('idle'),
  v.literal('cancel_requested'),
  v.literal('failed'),
  // The user closed the refinement window.
  v.literal('done'),
);

// What a plan covers: the whole project, one frame, or every pending edit
// against one design system (paired with `coveredComponents`).
export const proposalExportUnitValidator = v.union(
  v.object({ kind: v.literal('project') }),
  v.object({ kind: v.literal('state'), stateId: v.string() }),
  v.object({ kind: v.literal('components') }),
);

// The repo the plan is grounded in. GitHub or another git host; never a folder.
export const proposalRepoSourceValidator = v.object({
  kind: v.union(v.literal('github'), v.literal('git')),
  repo: v.optional(v.string()),
  ref: v.optional(v.string()),
  ...gitRepoSourceFields,
});

// Where the plan is published. The repo is cloned for grounding whatever this
// is.
export const proposalDestinationValidator = v.union(
  v.object({ kind: v.literal('github-issue') }),
  v.object({ kind: v.literal('markdown') }),
  v.object({ kind: v.literal('linear'), teamId: v.string() }),
  // `parentId` is the Notion page the plan sub-page is created under.
  v.object({ kind: v.literal('notion'), parentId: v.string() }),
);

export const proposalRunValidator = v.object({
  kind: v.literal('proposal'),
  ...runSharedFields,
  status: proposalStatusValidator,
  // The project read out of its Y.Doc. Absent for a collective component
  // handoff. Exactly one of `sourceProjectId` / `coveredComponents` is set.
  sourceProjectId: v.optional(v.id('projects')),
  coveredComponents: v.optional(v.array(coveredComponentValidator)),
  exportUnit: proposalExportUnitValidator,
  // Stamped from the source project at create time. Absent for plain HTML.
  designSystemId: v.optional(v.id('designSystems')),
  framework: v.union(v.literal('react'), v.literal('vue')),
  repoSource: proposalRepoSourceValidator,
  // Context the user typed into the Handoff modal. Wrapped as untrusted before
  // it reaches a prompt.
  brief: v.optional(v.string()),
  // Absent means 'github-issue'.
  destination: v.optional(proposalDestinationValidator),
  // Set on the first publish to a GitHub issue; refinement updates the same
  // issue.
  issueNumber: v.optional(v.number()),
  issueUrl: v.optional(v.string()),
  // The published record for the native connectors (Linear, Notion).
  publishResult: v.optional(
    v.object({ externalId: v.optional(v.string()), url: v.optional(v.string()) }),
  ),
  // The plan itself, stored for every destination so the run page can offer
  // copy and download.
  planTitle: v.optional(v.string()),
  planMarkdown: v.optional(v.string()),
  queuedUserPrompts: v.array(queuedUserPromptValidator),
});

// ── Export (issue #186) ──────────────────────────────────────────────────────
// Write production code into the repo and open a pull request, or, for a
// folder-served design system, write it into the user's working tree. See
// `ARCHITECTURE.md`.

export const exportStatusValidator = v.union(
  v.literal('queued'),
  v.literal('cloning_repo'),
  v.literal('reading_project'),
  v.literal('generating'),
  v.literal('verifying'),
  v.literal('opening_pr'),
  // Change published; the agent is ready for refinement onto the same PR.
  v.literal('idle'),
  v.literal('cancel_requested'),
  v.literal('failed'),
  v.literal('done'),
);

export const exportRunValidator = v.object({
  kind: v.literal('export'),
  ...runSharedFields,
  status: exportStatusValidator,
  // The project read out of its Y.Doc. Absent for a collective component
  // handoff. A handoff of one component project sets both: `projectId` names
  // the project and `coveredComponents` names its 1 component.
  projectId: v.optional(v.id('projects')),
  coveredComponents: v.optional(v.array(coveredComponentValidator)),
  // 'single' = one component file; 'feature' = every frame assembled into a
  // route; 'component' = a change to a design-system component's own source.
  exportUnit: v.union(v.literal('single'), v.literal('feature'), v.literal('component')),
  // For 'single', exactly one id; for 'feature', absent means the whole project.
  selectedStateIds: v.optional(v.array(v.string())),
  designSystemId: v.optional(v.id('designSystems')),
  framework: v.union(v.literal('react'), v.literal('vue')),
  // The repo as typed, or the folder's label for a folder handoff. Display only
  // when `repoSource` is set.
  targetRepo: v.string(),
  baseBranch: v.string(),
  // `statecraft/export-<slug>-<runId slice>`, reused on refinement.
  workBranch: v.optional(v.string()),
  // Per-run verify commands. Absent means discover them from package.json.
  verifyCommands: v.optional(v.array(v.string())),
  // Lets the agent touch lockfiles and package.json.
  allowDependencyChanges: v.optional(v.boolean()),
  // The repository folder the design's images are copied into, as the user
  // chose it in the handoff step. Absent means statecraft.yaml's
  // `handoff.assetsFolder`, then `DEFAULT_ASSETS_FOLDER`.
  assetsFolder: v.optional(v.string()),
  brief: v.optional(v.string()),
  // Repo-relative locations this run may write to (issue #164, risk 7). Absent
  // means unscoped. Server-resolved, never agent-settable.
  allowedPathPrefixes: v.optional(v.array(v.string())),
  // Where the tree comes from. `folder` is materialized over the #223 relay and
  // the run ends by writing into that working tree instead of opening a PR.
  repoSource: v.optional(runRepoSourceValidator),
  // Folder handoffs only. May carry `mode: 'apply'`, minted by
  // `componentEdits.authorizeFolderApply`.
  folderRendezvous: v.optional(folderRendezvousValidator),
  ...folderLocalFields,
  // Local mode folder handoffs only. A directory the daemon owns, outside the
  // user's folder. The worker writes the proposed change there and the daemon
  // checks it, asks the user, and writes it into the folder.
  folderApplyDir: v.optional(v.string()),
  prNumber: v.optional(v.number()),
  prUrl: v.optional(v.string()),
  writtenFiles: v.optional(v.array(v.string())),
  // Set while the last verify needs a command run first. Cleared by the next
  // verify that does not.
  verifySetupCommand: v.optional(verifySetupCommandValidator),
  queuedUserPrompts: v.array(queuedUserPromptValidator),
});

// ── Journey import ───────────────────────────────────────────────────────────
// Read a repo and rebuild its user journeys as projects. A survey parent lists
// candidate journeys (`awaiting_pick`) and spawns one child run per pick
// (`parentRunId`). A targeted run skips the survey. See
// `ARCHITECTURE.md`.

export const journeyImportRunValidator = v.object({
  kind: v.literal('journeyImport'),
  ...runSharedFields,
  // Set when the child run mints its project. The frontend renders the
  // canvas inline once this is populated; before then, only the transcript
  // panel is visible. Survey-only parents never set this.
  projectId: v.optional(v.id('projects')),
  // Set on child runs created from a survey pick. Survey parents and
  // single-shot targeted runs leave this absent.
  parentRunId: v.optional(v.id('runs')),
  status: v.union(
    v.literal('queued'),
    v.literal('surveying'),
    v.literal('awaiting_pick'),
    v.literal('building'),
    // Project built, agent idle and ready for post-build refinement chat
    // (Phase 3). Differs from `done` in that the conversation is still open.
    v.literal('idle'),
    // Frontend wrote this; the worker checks at each turn boundary and exits
    // cleanly. Phase 4.
    v.literal('cancel_requested'),
    v.literal('failed'),
    // Terminal: refinement window closed (or single-shot finished).
    v.literal('done'),
  ),
  repoSource: runRepoSourceValidator,
  // Set only for kind: 'folder' (issue #223). A run-scoped rendezvous secret
  // (stored hashed) that the user's daemon presents to the relay to prove it
  // owns this run's serve side, plus its expiry. Minted by
  // `authorizeFolderServe` (user-JWT gated); verified by the relay via
  // `POST /api/folder-relay/verify`. The plaintext is returned to the daemon
  // exactly once and never stored.
  folderRendezvous: v.optional(folderRendezvousValidator),
  ...folderLocalFields,
  designSystemId: v.id('designSystems'),
  framework: v.union(v.literal('react'), v.literal('vue')),
  // Survey output (parent only). Each entry is a candidate journey the
  // user picks (or skips) before child runs are spawned.
  journeys: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      summary: v.string(),
      keyFiles: v.array(v.string()),
      estStateCount: v.number(),
      picked: v.boolean(),
      // Set once a child run is created for this picked journey.
      childRunId: v.optional(v.id('runs')),
    }),
  ),
  // The journey this run is building (child runs and single-shot targeted
  // runs). Absent on survey-only parents.
  targetedJourney: v.optional(
    v.object({
      name: v.string(),
      summary: v.string(),
      // Optional: files the upstream survey identified as central to
      // this journey (PR-review's `propose_affected_journey.keyFiles`
      // — route components, the layout/chrome files that wrap them).
      // The worker pre-reads these into the extract agent's user
      // message so it doesn't have to re-discover them via file-system
      // tools. Absent on direct (non-PR-review) journey-import runs.
      keyFiles: v.optional(v.array(v.string())),
    }),
  ),
  // Set by the PR-review spawn path when a previous push for the same PR
  // already rendered this journey slug into a project — slug → projectId
  // mapping lives on `prReviewRuns.previousJourneys`. When present, the
  // journey-import worker hydrates this project (via ProjectMutator.
  // attachExistingProject) and clears its existing states + transitions
  // in a single Y.Doc transaction rather than minting a fresh project, so
  // the PR comment's preview URLs stay stable across pushes.
  preexistingProjectId: v.optional(v.id('projects')),
  // Set by `prReviewRuns.spawnJourneyImportChild` so `mintProjectForRun`
  // can stamp the resulting project with `source: 'pr-review'` + the PR
  // coordinates. Absent on plain journey-import runs (those get
  // `source: 'journey-import'`).
  prReviewParentId: v.optional(v.id('runs')),
  // Set by the PR-review spawn path: the repo-relative paths the pull request
  // changed. The extract agent reports which files each frame was built from,
  // and the worker intersects them against this set to stamp `state.prChange`
  // — the canvas then highlights the frames the PR touched. Absent on plain
  // journey-import runs (those never flag frames).
  prChangedFiles: v.optional(v.array(v.string())),
  // User-typed prompts queued while the agent is running. Drained at each
  // turn boundary by the worker. Idempotent via per-prompt `consumedAt`.
  // Phase 4 surface.
  queuedUserPrompts: v.array(queuedUserPromptValidator),
  codingAgent: v.optional(codingAgentValidator),
});

// ── Design-system import ─────────────────────────────────────────────────────
// Read a repo and work out the manifest that builds it as a design system,
// then publish. `publishing` without `publishingClaimedAtMs` is waiting for a
// worker; with it, a worker is publishing. See
// `ARCHITECTURE.md`.

export const stagedBundleAssetValidator = v.object({
  path: v.string(),
  storageId: v.id('_storage'),
  contentType: v.string(),
  size: v.number(),
});

export const stagedBundleValidator = v.object({
  buildConfigHash: v.string(),
  jsStorageId: v.id('_storage'),
  cssStorageId: v.optional(v.id('_storage')),
  assets: v.optional(v.array(stagedBundleAssetValidator)),
  entryPath: v.optional(v.string()),
  contentHash: v.optional(v.string()),
  jsHash: v.string(),
  cssHash: v.optional(v.string()),
  bundleExports: v.array(v.string()),
  packageExports: v.optional(
    v.array(v.object({ name: v.string(), package: v.string() })),
  ),
  hasFrame: v.optional(v.boolean()),
});

export const dsImportRunValidator = v.object({
  kind: v.literal('dsImport'),
  ...runSharedFields,
  status: v.union(
    v.literal('queued'),
    v.literal('analyzing'),
    v.literal('building'),
    // Agent finished a successful build (or stopped after static analysis
    // in Phase 1) and is waiting for the user to refine or publish.
    v.literal('idle'),
    // Final-publish in flight: agent called finalize(), worker is creating
    // the designSystems row + attaching the bundle.
    v.literal('publishing'),
    // Frontend wrote this; the worker exits cleanly at the next turn
    // boundary.
    v.literal('cancel_requested'),
    v.literal('failed'),
    v.literal('done'),
  ),
  repoSource: runRepoSourceValidator,
  // Set only for kind: 'folder' (issue #223). A run-scoped rendezvous secret
  // (stored hashed) the user's daemon presents to the relay to prove it owns
  // this run's serve side, plus its expiry. Minted by `authorizeFolderServe`
  // (user-JWT gated); verified by the relay via `POST /api/folder-relay/verify`.
  // The plaintext is returned to the daemon exactly once and never stored.
  folderRendezvous: v.optional(folderRendezvousValidator),
  ...folderLocalFields,
  // A publish or refinement of a folder run that arrived before the folder
  // was being served. The worker is not dispatched until it is: the next
  // `authorizeFolderServe` performs the dispatch, and if none arrives within
  // FOLDER_DISPATCH_WAIT_MS the run fails with a message naming the desktop
  // app. Dispatching unconditionally made a publish from a plain browser
  // wait 90 s at the relay for a peer that could never arrive (25 Sep 2026).
  pendingFolderDispatch: v.optional(
    v.object({
      kind: v.union(v.literal('publish'), v.literal('refine')),
      requestedAt: v.number(),
    }),
  ),
  // Optional pre-pick — when set, the agent skips framework detection. When
  // absent, the agent picks (React vs Vue) based on package.json deps and
  // file extensions.
  frameworkHint: v.optional(v.union(v.literal('react'), v.literal('vue'))),
  // Agent's running best-guess at the import configuration. Written via
  // `propose_config` partial-merge mutations. The UI's "Detected config"
  // card reads from here and re-renders on each update.
  // Field set lives in ./dsImportConfig so the `setProposedConfig`
  // mutation's `patch` validator stays byte-identical to this column.
  proposedConfig: v.optional(v.object(proposedConfigFields)),
  // Per-component metadata the agent curates from the bundle's exports.
  // The UI renders this as a grid; `included: false` entries are hidden
  // from the final DS YAML's `scope:` + `components:` blocks.
  //
  // `props` mirrors a subset of `PropSchemaZ` in src/adapters/yamlSchema.ts
  // — the agent emits the shape it can derive from source; the manifest
  // renderer fills in baseline props (children / className / style) on
  // every component so the Properties panel is never empty.
  proposedComponents: v.optional(
    v.array(
      v.object({
        name: v.string(),
        description: v.string(),
        // Longer Markdown usage prose the agent distils per component
        // (when to use it vs. another, gotchas). Rendered into the
        // manifest component's `usage:` field.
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
  ),
  // Each call to `try_build` records an attempt here, with phase + ok flag
  // + classified error info on failure. The UI's "Build attempts" panel
  // lists these in order. Hard-capped at MAX_BUILD_ATTEMPTS in the worker
  // to keep cost bounded; see daemon/core/src/live_source/build_loop.rs
  // for the classifier the worker reuses.
  buildAttempts: v.optional(
    v.array(
      v.object({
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
    ),
  ),
  // Snapshot of `proposedConfig` from the most recent successful build,
  // used as the canonical input to the final publish. Lets the user keep
  // iterating without losing the last-known-good config.
  lastSuccessfulConfig: v.optional(v.any()),
  // Rendered config files served to the user via the "Download config
  // files" CTA. Populated once at least one successful build has landed.
  // statecraftYaml: the CI-publish manifest (committable to the repo);
  // dsYaml: the workspace's design-system YAML (`<slug>.yaml`).
  generatedManifest: v.optional(
    v.object({
      statecraftYaml: v.string(),
      dsYaml: v.string(),
    }),
  ),
  // Clean publish-ready bundle uploaded by the worker at `finalize` time from
  // the last green `try_build`. When `publishToWorkspace` sees a matching
  // `buildConfigHash` and every `scope:` component in `bundleExports`, it
  // attaches these storage IDs directly to the new `designSystems` row and
  // finishes in <1s without claiming a publish worker or re-reading a folder.
  stagedBundle: v.optional(stagedBundleValidator),
  // Per-component render-validation status from the last successful
  // try_build's headless render check (worker mounts each included
  // component against the built bundle inside the frame wrapper). The
  // idle-review UI badges each component green/amber from this. Written
  // independently of `proposedComponents` (which the agent fully replaces
  // on every edit) so render status survives the agent's component edits.
  // `status: 'error'` carries the render exception in `message`; 'skipped'
  // means the check couldn't run (Vue / old CLI / harness fault).
  componentRenderStatus: v.optional(
    v.array(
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
  ),
  queuedUserPrompts: v.array(queuedUserPromptValidator),
  codingAgent: v.optional(codingAgentValidator),
  // Set on finalize() — the `designSystems` row the import minted.
  finalDesignSystemId: v.optional(v.id('designSystems')),
  classifiedHint: v.optional(v.string()),
  // A command the failed build offers the user to run, such as the folder's
  // install command. Set only with `lastError`, and cleared with it. The run
  // page shows it with a button in Local mode, and as text on a team server.
  lastErrorCommand: v.optional(setupCommandValidator),
  // The `currentPhase` we last told the user about, via
  // `dsImportNotify.reconcile`. Terminal writes on this table are scattered
  // across five files with no shared writer beneath them, and two of the
  // failure paths (boot sweep + envelope failure) can fire against the same
  // row, so the notifier is idempotent by comparing this rather than by
  // trusting its call sites to fire once.
  notifiedPhase: v.optional(v.string()),
  // Set by the `publish` claim (`workerClaims.ts`) when the worker takes a
  // run in `publishing`, so the real publish (install, build, upload, attach
  // via `publishLiveManifestViaToken`) can proceed. Until it is set the row is
  // waiting to be claimed; once set the worker holds it. Cleared on terminal
  // transitions (`completePublishRun` / `failPublishRun`) so a retry can
  // re-claim. A publish the worker held when it stopped is failed by the boot
  // sweep.
  publishingClaimedAtMs: v.optional(v.number()),
  // Set only on rows minted by `prReviewRuns.spawnDsBuildChild`. When set,
  // (a) `prepareImportDesignSystemRow` stamps the new `designSystems` row
  // with `prReviewRunId` (the ephemeral marker) and uses a unique slug so
  // the canonical workspace slug isn't disturbed; (b) `completePublishRun`
  // and `failPublishRun` additionally patch the parent `prReviewRuns` row's
  // `dsBuildStatus` + `dsRowOverrideId` so the parent worker's poll loop
  // advances; (c) `cancelChildren` on the parent cascades cancellation to
  // this row.
  prReviewParentId: v.optional(v.id('runs')),
  // Set with `prReviewParentId` when the review is of a checkout on this
  // machine and its manifest is not at the checkout root: the manifest's path
  // relative to the checkout, such as `packages/ui/statecraft.yaml`.
  prReviewManifestPath: v.optional(v.string()),
});

// ── PR review ────────────────────────────────────────────────────────────────
// Created by the GitHub Action. Clones the PR head, surveys the journeys the
// diff touches and renders each as a preview project through journey-import
// children. Upserts on (workspace, provider, repo, prNumber). See
// `ARCHITECTURE.md`.

export const prReviewRunValidator = v.object({
  kind: v.literal('prReview'),
  ...runSharedFields,
  // `userId` (shared) is the user whose credentials the worker uses for
  // clones and PR API fetches. Derived from the API token's `createdBy` at
  // create time; the GitHub Action does not pass it. Absent on a review
  // started by `statecraft pr-review`, which is signed in as the user.
  createdByTokenId: v.optional(v.id('workspaceApiTokens')),
  // Set on a review of a checkout on this machine (`statecraft pr-review`,
  // Local mode only). The worker reads the change from this folder instead of
  // the host: the diff is the working tree against `baseSha`, and the render
  // runs read the same folder. `baseRef` is the ref the user gave, for display.
  // `manifestPath` is the design system's `statecraft.yaml`, relative to the
  // checkout, when it is not at the root. The design system build reads it.
  localCheckout: v.optional(
    v.object({ path: v.string(), baseRef: v.string(), manifestPath: v.optional(v.string()) }),
  ),
  // The repo, as its host addresses it: `owner/name` on GitHub, a possibly
  // nested path on GitLab. Indexed alongside workspaceId + provider +
  // prNumber for upsert.
  repo: v.string(),
  // Issue #207 Phase 3. Absent ⇒ 'github', so every pre-existing row is
  // unchanged.
  //
  // This field is part of the upsert index. `repo` was the only namespace, so
  // a GitHub PR #42 on `acme/web` and a GitLab MR !42 on `acme/web` would
  // upsert onto the same row, one review overwriting the other. The original
  // issue proposed reusing the prNumber slot for the MR iid to preserve the
  // index, which would not have fixed this.
  provider: v.optional(v.union(v.literal('github'), v.literal('gitlab'))),
  // Set with provider 'gitlab'. Absent ⇒ github.com.
  host: v.optional(v.string()),
  // The PR number, or the merge-request iid: the host's own identifier for
  // this change. The sticky comment and the upsert both key on it.
  prNumber: v.number(),
  baseSha: v.string(),
  headSha: v.string(),
  // Optional scope hint from the Action's `with: scope: …` input. Free-
  // text passed into the survey agent's system prompt to narrow what
  // journeys it bothers enumerating.
  scope: v.optional(v.string()),
  // Workspace's DS (same `framework` rule as journey-import — DS picks
  // the project framework). Pinned at create time so a workspace adding
  // a new DS mid-PR doesn't change rendering.
  designSystemId: v.id('designSystems'),
  framework: v.union(v.literal('react'), v.literal('vue')),
  status: v.union(
    v.literal('queued'),
    v.literal('cloning_repo'),
    v.literal('surveying'),
    // `building_ds` is only entered when the diff touched DS source files
    // (see `services/journey-worker/src/prReview/dsDiffCheck.ts`). Sits
    // between `surveying` and `rendering`; on `done` the parent transitions
    // forward, on `failed` the whole run fails before any journey-import
    // child is spawned.
    v.literal('building_ds'),
    v.literal('rendering'),
    v.literal('cancel_requested'),
    v.literal('failed'),
    v.literal('done'),
  ),
  // DS-build child id, set when the survey detected DS source changes and
  // `spawnDsBuildChild` ran. Points at the DS-import run that
  // the existing publish-claim worker picks up and runs as if it were a
  // normal DS-import publish — the only difference is the row carries
  // `prReviewParentId` so its terminal handlers patch this row.
  dsBuildChildId: v.optional(v.id('runs')),
  // Coarse rollup of the DS-build child's status — surfaced via
  // `pollStatusByToken` so the GitHub Action's sticky-comment writer can
  // distinguish "DS build failed" from "journey render failed". Patched by
  // `completePublishRun` / `failPublishRun` on the child's terminal.
  dsBuildStatus: v.optional(
    v.union(
      v.literal('queued'),
      v.literal('building'),
      v.literal('done'),
      v.literal('failed'),
    ),
  ),
  // The ephemeral `designSystems` row the DS-build child minted, when
  // applicable. Journey-import children spawned by this run carry this id
  // as `designSystemId` instead of the canonical `designSystemId` above, so
  // the agent's component palette + render bundle both come from the PR's
  // checkout. Cleared by `cleanupEphemeralDs` on parent terminal; the
  // underlying row is deleted in the same mutation. Absent when the diff
  // didn't touch DS source.
  dsRowOverrideId: v.optional(v.id('designSystems')),
  // Which side built (or will build) the ephemeral DS for this run.
  //   - 'worker' (default, v1): the journey-worker decides via
  //     `dsDiffCheck` post-survey and spawns `spawnDsBuildChild` if needed.
  //   - 'runner' (v2): the GitHub Action runner did the build before
  //     posting `/api/pr-reviews/run` and supplied `dsRowOverrideId` via
  //     the create call. The worker skips its own build branch.
  // Set by `_createFromHttp` from the action's request body; absent on
  // rows created before v2 shipped, treated as 'worker' for compat.
  buildMode: v.optional(v.union(v.literal('worker'), v.literal('runner'))),
  // Journeys the survey agent identified as touched by the diff. Each
  // entry persists across re-runs so the next push's survey can re-use
  // the same slug → projectId mapping.
  surveyedJourneys: v.array(
    v.object({
      slug: v.string(),
      name: v.string(),
      summary: v.string(),
      keyFiles: v.array(v.string()),
      estStateCount: v.number(),
    }),
  ),
  // Affected journeys the review did not render, because the component-use
  // check found more than it renders. They are also in `surveyedJourneys`.
  notRenderedJourneys: v.optional(
    v.array(
      v.object({
        slug: v.string(),
        name: v.string(),
      }),
    ),
  ),
  // Slug → projectId from the most recent successful run. The survey
  // agent gets these slugs as a hint so it can re-use them where the
  // journey still applies; the render phase reuses the existing project
  // (clear + re-extract) rather than minting a duplicate.
  previousJourneys: v.array(
    v.object({
      slug: v.string(),
      projectId: v.id('projects'),
    }),
  ),
  // Final preview links posted to the PR comment. One entry per
  // affected journey; populated by `recordPreviewLinks` when the worker
  // finishes rendering.
  previewLinks: v.array(
    v.object({
      projectId: v.id('projects'),
      slug: v.string(),
      journeyName: v.string(),
    }),
  ),
  // Live-intervention queue (currently unused for PR-review since runs
  // are short-lived and triggered by CI, but kept for parity with the
  // journey-import shape — and for future "kick the agent" surfaces).
  queuedUserPrompts: v.array(queuedUserPromptValidator),
});

export const runsTableValidator = v.union(
  figmaImportRunValidator,
  traceRunValidator,
  componentImportRunValidator,
  previewBuildRunValidator,
  proposalRunValidator,
  exportRunValidator,
  journeyImportRunValidator,
  dsImportRunValidator,
  prReviewRunValidator,
);

// Transcript for any run. Split off the run row to stay under the per-document
// size cap.
export const runTurnFields = {
  runId: v.id('runs'),
  turnIndex: v.number(),
  role: v.union(v.literal('user'), v.literal('assistant'), v.literal('system'), v.literal('tool')),
  content: v.string(),
  kind: v.union(
    v.literal('message'),
    v.literal('tool_use'),
    v.literal('tool_result'),
    v.literal('phase'),
  ),
  ts: v.number(),
};
