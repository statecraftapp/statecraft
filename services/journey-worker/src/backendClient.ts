// Thin wrapper around Backend's HTTP client, parameterized with the typed `api`
// object from the main app's _generated/ directory. Lets us call mutations and
// queries with proper typing instead of stringly-typed function names.
//
// The relative import path reaches into the sibling Backend codebase. Both
// packages must have compatible `backend` versions in their package.json (we
// pin to ^1.35.1 to match the main app).

import { BackendHttpClient } from '../../../server/runtime/browserClient.js';
import type { RepoCredential } from '../../../backend/lib/repoCredential.js';
import { api } from '../../../backend/_generated/api.js';
import type { Id } from '../../../backend/_generated/dataModel.js';
import type { OfferedSetupCommand } from './dsImport/setupCommand.js';
import type { RepoBundler } from './dsImport/detectBundler.js';

// The subset of a run module's Backend functions `ProjectMutator` writes
// through. `api.journeyImports` and `api.traceRuns` both satisfy this
// structurally (identical arg shapes), so the Trace worker reuses the mutator
// unchanged by passing its own surface. See projectMutator.ts.
export type RunMutatorApi = Pick<
  typeof api.journeyImports,
  | 'mintProjectForRun'
  | 'seedYjsForRun'
  | 'appendYjsUpdate'
  | 'flushProjectBody'
  | 'listYjsIdsForRun'
  | 'getYjsBytesForRun'
>;

export interface BackendClientWrapper {
  raw: BackendHttpClient;
  api: typeof api;

  // Sanity check the service token works against this deployment. Returns
  // the resolved scopes; throws on any failure.
  validateServiceToken(token: string): Promise<{ ok: true; scopes: Array<'journey:run' | 'prreview:run'> }>;

  // Called once at boot, before the claim loop. Fails every run the previous
  // worker process left in a worker-held status. Bounded per call; the
  // wrapper loops until the server reports nothing left.
  startSession(token: string): Promise<{ failed: number; cancelled: number }>;

  // End a run this worker can no longer finish (its processor threw outside
  // its own error handling, or ran past its time limit). Fenced on
  // `expectedAttemptId` when given.
  failRun(
    token: string,
    runId: string,
    reason: string,
    opts?: { phase?: string; expectedAttemptId?: string },
  ): Promise<{ failed: boolean }>;

  // One claim across every queue, in the priority order set in
  // `backend/workerClaims.ts`. Returns a tagged union, or null when every queue
  // is empty.
  claimAny(token: string): Promise<ClaimedAny | null>;

  // Delete a run token once its run's processor has finished.
  releaseRunToken(runToken: string): Promise<void>;

  // A run's status, or null when it does not exist. Takes the worker token.
  getAnyRunStatus(token: string, runId: string): Promise<string | null>;

  updateRun(
    token: string,
    runId: Id<'runs'>,
    patch: RunPatch,
  ): Promise<void>;

  appendTurn(
    token: string,
    runId: Id<'runs'>,
    turn: TurnInput,
  ): Promise<void>;

  getDsForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{
    yaml: string;
    framework: 'react' | 'vue';
    bundleExports: string[];
    hasFrame: boolean;
    bundleJsUrl: string | null;
    bundleCssUrl: string | null;
    manifestPath?: string | null;
  }>;

  // Resolve the run's repo credential (issue #207). For a GitHub source that's
  // a freshly-minted App installation token; for any other host it's the
  // user's stored credential, decrypted. `null` means "no credential" and is
  // not an error: public repos clone anonymously on every host.
  // `{ accessToken: null, requiresReconnect: true }` means a credential exists
  // but cannot be used (suspended install, revoked token, a read grant asked
  // to write); `reason` says which.
  getRepoCredentialForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<RepoCredential | null>;

  // Phase 3 — hydrate the worker's local Y.Doc before appending new states.
  // Split into a metadata list + a chunked bytes fetch so no single Backend
  // query exceeds the 16 MB per-execution read limit.
  listYjsIdsForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<
    Array<{ _id: Id<'yjsUpdates'>; _creationTime: number; kind: 'update' | 'snapshot' }>
  >;
  getYjsBytesForRun(
    token: string,
    runId: Id<'runs'>,
    ids: Array<Id<'yjsUpdates'>>,
  ): Promise<
    Array<{ _id: Id<'yjsUpdates'>; kind: 'update' | 'snapshot'; bytes: ArrayBuffer }>
  >;

  // Phase 3 — list a run's transcript turns from the worker side. Used to
  // pluck the latest user message (the refinement prompt) at the start of
  // a refinement run.
  listTurnsForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<Array<{
    _id: Id<'runTurns'>;
    turnIndex: number;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
    kind: 'message' | 'tool_use' | 'tool_result' | 'phase';
  }>>;

  // Phase 4 — drain queued user prompts at a turn boundary. Returns the
  // prompts and marks them consumedAt (idempotent: next call returns []).
  drainQueuedPrompts(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ drained: Array<{ id: string; text: string; ts: number }> }>;

  // Phase 4 — lightweight status check at turn boundaries (looking for
  // `cancel_requested`).
  getRunStatus(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ status: string; queuedCount: number } | null>;

  // -- Design-System Import --------------------------------------------------

  updateDsRun(
    token: string,
    runId: Id<'runs'>,
    patch: DsRunPatch,
  ): Promise<void>;

  appendDsTurn(
    token: string,
    runId: Id<'runs'>,
    turn: TurnInput,
  ): Promise<void>;

  setProposedConfig(
    token: string,
    runId: Id<'runs'>,
    patch: ProposedConfigPatch,
  ): Promise<void>;

  setProposedComponents(
    token: string,
    runId: Id<'runs'>,
    components: ProposedComponent[],
  ): Promise<void>;

  recordBuildAttempt(
    token: string,
    runId: Id<'runs'>,
    attempt: BuildAttemptInput,
    setLastSuccessfulConfig?: boolean,
  ): Promise<void>;

  // Per-component render-validation status from the last successful build's
  // headless render check. Full replacement: one entry per included
  // component. Surfaced as badges in the idle-review UI.
  recordComponentRenderStatus(
    token: string,
    runId: Id<'runs'>,
    statuses: Array<{
      name: string;
      status: 'ok' | 'error' | 'skipped';
      message?: string;
    }>,
  ): Promise<void>;

  // Phase 4: worker call when the agent's `finalize` validates cleanly.
  // Stages the manifest (and optional clean publish-ready bundle from the last
  // green `try_build`) on the run row and lands in `idle`. The user confirms
  // the actual publish via `designSystemImports.publishToWorkspace` from the
  // editor. `alreadyPublished: true` is returned only on the pathological
  // re-claim case where the user already published this run (a second finalize
  // coming in after a terminal `done` is a no-op).
  generateStagedBundleUploadUrls(
    token: string,
    runId: Id<'runs'>,
    count: number,
  ): Promise<{
    urls: string[];
    limits: {
      jsMaxBytes: number | null;
      cssMaxBytes: number | null;
      totalMaxBytes: number | null;
      maxAssetCount: number;
    };
  }>;

  markDsReadyForPublish(
    token: string,
    runId: Id<'runs'>,
    generatedManifest: { statecraftYaml: string; dsYaml: string },
    stagedBundle?: StagedBundleInput,
  ): Promise<
    | { alreadyPublished: true; designSystemId: Id<'designSystems'> }
    | { alreadyPublished: false }
  >;

  drainDsQueuedPrompts(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ drained: Array<{ id: string; text: string; ts: number }> }>;

  getDsRunStatus(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ status: string; queuedCount: number } | null>;

  getDsRepoCredentialForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<RepoCredential | null>;

  // -- Publish flow (post-idle, user-confirmed) -----------------------------
  // Worker picks up `publishing` runs after the user clicks "Publish to
  // workspace" in the editor. It spawns a full `statecraft publish` (install
  // + build + upload + attach) using a per-run minted workspace API token.

  // Pre-creates the designSystems row that `statecraft publish` will
  // rotate the bundle onto. Idempotent: it returns the existing row's id
  // on retry, so a re-publish-after-failure does not mint a second `-2`
  // slug.
  prepareImportDesignSystemRow(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ designSystemId: Id<'designSystems'>; slug: string }>;

  // Mints a short-lived (`expiresAt: now + 45min`) workspace API token
  // scoped `bundle:publish` for the run's workspace. Returns the plaintext
  // bearer, which the worker passes to `statecraft publish --token`. Caller
  // should pair every mint with a `completePublishRun` / `failPublishRun`
  // carrying the `tokenId` so the row is revoked on completion; the TTL is
  // only a backstop.
  mintPublishTokenForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ token: string; tokenId: Id<'workspaceApiTokens'> }>;

  completePublishRun(
    token: string,
    runId: Id<'runs'>,
    designSystemId: Id<'designSystems'>,
    tokenIdToRevoke?: Id<'workspaceApiTokens'>,
  ): Promise<void>;

  failPublishRun(
    token: string,
    runId: Id<'runs'>,
    lastError: string,
    classifiedHint?: string,
    tokenIdToRevoke?: Id<'workspaceApiTokens'>,
    attemptId?: string,
    setupCommand?: OfferedSetupCommand,
  ): Promise<void>;

  // -- PR-Review runs --------------------------------------------------------

  // Every write-side PR-review mutation requires `expectedAttemptId`,
  // the attemptId captured at claim time. If a newer push to the same PR
  // has bumped the row's attemptId, the mutation throws with the
  // `STALE_ATTEMPT` code and the worker is expected to exit cleanly.
  updatePrReviewRun(
    token: string,
    runId: Id<'runs'>,
    expectedAttemptId: string,
    patch: PrReviewRunPatch,
  ): Promise<void>;

  appendPrReviewTurn(
    token: string,
    runId: Id<'runs'>,
    expectedAttemptId: string,
    turn: TurnInput,
  ): Promise<void>;

  // Cascades cancellation to every non-terminal journey-import child of
  // the given PR-review run. Called by the worker in its cancel/fail
  // cleanup so spawned children do not keep rendering after their parent
  // ends. Not attempt-fenced; see `prReviewRuns.cancelChildren`.
  cancelPrReviewChildren(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ cancelled: number; total: number }>;

  // Returns status + attemptId in one round trip so the worker can fold
  // the supersession check into its existing cancel-check at turn
  // boundaries. `attemptId` will be null on rows old enough to predate the
  // field (none in practice, since every row goes through `_createFromHttp`
  // which stamps it on insert).
  //
  // Also carries the DS-build child rollup so the worker can poll
  // `building_ds` → terminal in the same round-trip it uses for the
  // supersession check.
  getPrReviewRunStatus(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{
    status: string;
    attemptId: string | null;
    queuedCount: number;
    dsBuildStatus: 'queued' | 'building' | 'done' | 'failed' | null;
    dsRowOverrideId: Id<'designSystems'> | null;
    lastError: string | null;
  } | null>;

  getRepoCredentialForPrReviewRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<RepoCredential | null>;

  // Spawns one journey-import run per surveyed-affected journey. The
  // child carries `targetedJourney.name = <projectName>` so the journey-
  // import worker (which the existing claim loop will pick up) mints the
  // project with that name. If `preexistingProjectId` is passed, the
  // journey-import worker attaches to that project and clears its content
  // instead of minting; used on PR-push re-runs to keep URLs stable.
  //
  // `designSystemIdOverride`: when present, the child renders against this
  // DS row instead of the parent's canonical `designSystemId`. Set when the
  // DS-build phase minted an ephemeral PR-scoped DS row that's about to be
  // wired up by the journey-import worker.
  spawnPrReviewJourneyChild(
    token: string,
    runId: Id<'runs'>,
    expectedAttemptId: string,
    projectName: string,
    journeySummary: string,
    journeyKeyFiles: string[] | undefined,
    prChangedFiles: string[] | undefined,
    preexistingProjectId: Id<'projects'> | undefined,
    designSystemIdOverride: Id<'designSystems'> | undefined,
  ): Promise<{ childRunId: Id<'runs'> }>;

  // Spawns the DS-build child for this PR-review run. Triggered when the
  // survey detected DS source changes (see `dsDiffCheck.ts`). The child is
  // a DS-import run inserted directly at `status: 'publishing'`:
  // the existing publish-claim worker picks it up, clones the PR at
  // headSha, runs `statecraft publish`, and on completion patches this
  // parent's `dsRowOverrideId` so the worker's poll loop can hand off to
  // the render phase.
  spawnPrReviewDsBuildChild(
    token: string,
    runId: Id<'runs'>,
    expectedAttemptId: string,
  ): Promise<{ childRunId: Id<'runs'> }>;

  // Deletes the ephemeral PR-scoped DS row (if any), after re-pointing any
  // preview projects that referenced it back at the parent's canonical DS.
  // Called by the worker in its `finally` clause on terminal. Not attempt-
  // fenced, because cleanup must succeed on supersession.
  cleanupPrReviewEphemeralDs(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ cleaned: boolean; reassignedProjects?: number; reason?: string }>;

  // Polls the status + projectId of every spawned child so the PR-review
  // worker can assemble `previewLinks` when they all complete.
  getPrReviewChildJourneyImportProjects(
    token: string,
    runId: Id<'runs'>,
    childRunIds: Array<Id<'runs'>>,
  ): Promise<
    Array<{
      runId: Id<'runs'>;
      status: string;
      projectId: Id<'projects'> | null;
      projectSlug: string | null;
      projectName: string | null;
      lastError: string | null;
    }>
  >;

  // Writes the worker's post-flight render-harness errors to
  // `stateRenderStatus`. Called after `runRenderCheckAndMaybeRefine`
  // exhausts its refinement budget so any leftover failures show up in
  // the project's `_status.md` (and any newly-opened canvas's render
  // overlay), even before a browser has rendered the broken state.
  // `parseError` and `runtimeError` mirror the existing browser/daemon
  // shapes so a later browser report can overlay the same row.
  reportStateRenderErrorFromAgent(
    token: string,
    runId: Id<'runs'>,
    projectId: Id<'projects'>,
    stateId: string,
    error: {
      parseError: { message: string; line?: number; column?: number } | null;
      runtimeError: {
        message: string;
        hintTitle?: string;
        hintSuggestion?: string;
        offendingComponent?: string;
      } | null;
    },
  ): Promise<void>;

  // The Anthropic key for one run, fetched with the run's own token: the run
  // owner's own key, or else the server's shared key. Use `fetchRunKey`.
  getAnthropicKeyForRun(
    token: string,
    runId: string,
  ): Promise<{ apiKey: string | null; byoKey: boolean }>;
}

// Worker-side usage shape (Anthropic's snake_case) plus the model and BYO
// flag. The client wrapper maps it to the Backend mutation's camelCase args.
export interface AgentUsageInput {
  model: string;
  byoKey: boolean;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
}

// PR-review attempt-fencing: the backend mutations throw a message prefixed
// with `[stale_attempt]` when the row has been re-claimed by a newer push
// (see `backend/prReviewRuns.ts` `ERROR_CODES.STALE_ATTEMPT`). The worker
// uses this to detect supersession and exit cleanly without trying to mark
// the row failed, since the new attempt owns it.
export const STALE_ATTEMPT_PREFIX = '[stale_attempt]';

const CALL_TIMEOUT_MS = 5 * 60_000;

const fetchWithTimeout: typeof globalThis.fetch = (input, init) => {
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  return globalThis.fetch(input, { ...init, signal });
};

export function isStaleAttemptError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes(STALE_ATTEMPT_PREFIX);
}

// A cancel that lands mid-run flips the row to `cancel_requested`; the next
// bare phase update (clone/read/generate, outside the agent loop) then trips
// the terminal-state guard, which throws a CONFLICT with
// `hint: 'cancel-state-transition'` (see backend/{export,proposal}Runs.ts
// `update`). The processors classify it to finalize a clean cancelled state
// rather than a raw worker_error. It matches this one hint and nothing else,
// so genuine `terminal-state` and other CONFLICTs still surface as real
// failures. The message-substring fallback covers stringified-only transport,
// same as `isStaleAttemptError`.
export function isCancelStateError(err: unknown): boolean {
  const data = (err as { data?: { hint?: string } })?.data;
  if (data?.hint === 'cancel-state-transition') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('cancel-state-transition');
}

// The row is already `done` or `failed`, so the terminal-state guard in every
// run table's `update` mutation rejected our write (CONFLICT, hint
// `terminal-state`).
//
// For a worker trying to finish up this is not an error. Something else
// terminalized the row first: the boot sweep or envelope failed it, an
// operator force-failed it, or a newer attempt closed it out. Treating it as a
// failure would log an error for a run that ended correctly, and would send a
// `fail()` down its rethrow path and take the whole processor with it.
// Distinct from `isCancelStateError`, which matches one hint only so that
// other CONFLICTs still surface.
export function isTerminalStateError(err: unknown): boolean {
  const data = (err as { data?: { hint?: string } })?.data;
  if (data?.hint === 'terminal-state') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('terminal-state');
}

// -- PR-review types -----------------------------------------------------------

export interface ClaimedPrReviewRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  repo: string;
  // Issue #207 Phase 3. Absent ⇒ github.com.
  provider?: 'github' | 'gitlab';
  host?: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  scope?: string;
  designSystemId: Id<'designSystems'>;
  framework: 'react' | 'vue';
  status: string;
  // Bumped on every `_createFromHttp` upsert and freshly minted on
  // the claim. Captured here so every subsequent worker write threads it
  // as `expectedAttemptId`; see the docstring on `updatePrReviewRun`.
  attemptId: string;
  previousJourneys: Array<{ slug: string; projectId: Id<'projects'> }>;
  surveyedJourneys: Array<{
    slug: string;
    name: string;
    summary: string;
    keyFiles: string[];
    estStateCount: number;
  }>;
  previewLinks: Array<{
    projectId: Id<'projects'>;
    slug: string;
    journeyName: string;
  }>;
  // PR-review v2 fields. When `buildMode === 'runner'`, the GitHub Action
  // runner already built an ephemeral DS and `_createFromHttp` populated
  // `dsRowOverrideId`, so the worker skips its own build branch (see
  // `processRun.ts`). Absent or `'worker'` = legacy v1 path: worker decides
  // via `dsDiffCheck` after claim and spawns `spawnDsBuildChild` if needed.
  buildMode?: 'worker' | 'runner';
  dsRowOverrideId?: Id<'designSystems'>;
  // Set on a review of a checkout on this machine (`statecraft pr-review`).
  localCheckout?: { path: string; baseRef: string };
}

export interface PrReviewRunPatch {
  status?: 'cloning_repo' | 'surveying' | 'rendering' | 'done' | 'failed';
  currentPhase?: string;
  lastError?: string;
  surveyedJourneys?: Array<{
    slug: string;
    name: string;
    summary: string;
    keyFiles: string[];
    estStateCount: number;
  }>;
  notRenderedJourneys?: Array<{ slug: string; name: string }>;
  previewLinks?: Array<{
    projectId: Id<'projects'>;
    slug: string;
    journeyName: string;
  }>;
  queuedUserPrompts?: Array<{
    id: string;
    text: string;
    ts: number;
    consumedAt?: number;
  }>;
}

// -- DS-import types -----------------------------------------------------------

export interface ClaimedDsRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  // 'github' → shallow clone; 'folder' (issue #223) → the user's daemon serves
  // files over the relay and the worker materializes them to a temp tree.
  // `repo` is only set for github; `label` is the folder's display name.
  repoSource: {
    kind: 'github' | 'folder';
    repo?: string;
    ref?: string;
    label?: string;
  };
  frameworkHint?: 'react' | 'vue';
  // Set on re-claimed (refinement) rows so the agent loop can hydrate from
  // last-good config without re-walking the repo from scratch.
  proposedConfig?: Record<string, unknown>;
  proposedComponents?: ProposedComponent[];
  lastSuccessfulConfig?: Record<string, unknown>;
  finalDesignSystemId?: Id<'designSystems'>;
  attemptId?: string;
  // Local mode only: the folder's path on this machine, recorded by the
  // daemon. Set means the worker reads the folder directly.
  folderLocalPath?: string;
  // Set when the row was spawned by a PR-review parent's `spawnDsBuildChild`.
  // `processPublishRun.ts` branches on this to read the manifest from the
  // PR's checkout (instead of the placeholder `generatedManifest`) and to
  // skip `--yaml-for-row` (let the daemon derive editor-format yaml from
  // the PR's manifest, same as a human CI publish).
  prReviewParentId?: Id<'runs'>;
  // Set with `prReviewParentId` when the manifest is not at the checkout
  // root: its path relative to the checkout.
  prReviewManifestPath?: string;
  // Surfaced by the `publish` claim so `processPublishRun` can write the
  // statecraft.yaml to disk for the spawned CLI to read. Absent on
  // the analyze claim returns (the analyze loop doesn't need it).
  generatedManifest?: {
    statecraftYaml: string;
    dsYaml: string;
  };
}

export interface DsRunPatch {
  status?: 'analyzing' | 'building' | 'idle' | 'publishing' | 'done' | 'failed';
  currentPhase?: string;
  lastError?: string;
  classifiedHint?: string;
  lastErrorCommand?: OfferedSetupCommand;
  queuedUserPrompts?: Array<{
    id: string;
    text: string;
    ts: number;
    consumedAt?: number;
  }>;
}

export interface ProposedConfigPatch {
  framework?: 'react' | 'vue';
  /**
   * Repo bundler (`build.bundler`), or `'legacy'` / omitted for Statecraft's
   * built-in Vite bundler.
   */
  bundler?: RepoBundler | 'legacy';
  /** Repo-relative path to the bundler config (`build.bundlerConfig`). */
  bundlerConfig?: string;
  /** Repo-relative directory containing the bundler config (`build.bundlerRoot`). */
  bundlerRoot?: string;
  name?: string;
  /**
   * System-level design documentation (Markdown) distilled from the repo's
   * README / DESIGN.md / Storybook docs. Rendered into the manifest's
   * top-level `docs:` block; handed to every design agent.
   */
  docs?: string;
  slug?: string;
  entry?: string;
  entrySource?: string;
  installCwd?: string;
  packageManager?: string;
  installCommand?: string;
  skipInstall?: boolean;
  runInstallScripts?: boolean;
  workspaceBuildCommand?: string;
  verifyCommand?: string;
  nodeVersion?: string;
  nodeManager?: 'nvm' | 'fnm' | 'volta';
  /** Scope → registry URL (issue #278). `default`/`*` sets the base. */
  registry?: Record<string, string>;
  tailwindMode?: 'v3' | 'v4' | 'none';
  tailwindGlobalsCss?: string[];
  tailwindConfig?: string;
  /**
   * Glob patterns appended to the user's tailwind `content:` array.
   * Agent sets these when the user's config purges utilities (typical
   * shared-preset monorepo case); daemon writes a wrapper config that
   * adds them as preset-supplement.
   */
  tailwindContent?: string[];
  cssEngine?:
    | 'vanilla-extract'
    | 'linaria'
    | 'pigment-css'
    | 'stylex'
    | 'compiled'
    | 'macaron'
    | 'panda';
  pandaConfig?: string;
  resolveConditions?: string[];
  aliases?: Array<{ name: string; path?: string; source?: string }>;
  // One path or an ordered list (issue #249), plus the load path their own
  // bare `@use`s resolve against.
  scssShared?: string | string[];
  scssLoadPaths?: string[];
  defines?: Array<{ key: string; value: string }>;
  /** Manifest `peers:` — per-design-system importmap pins. A SHARED key:
   * the build externalises the specifier, the row carries the url. */
  peers?: Array<{ specifier: string; url: string }>;
  frame?: string;
  // Inline frame wrapper source: an alternative to `frame` (a path) when
  // no single wrapper module exists. The bundler writes it into scratch
  // and re-exports its default as `frameComponent`. Mutually exclusive
  // with `frame`; relative imports resolve against the repo root.
  frameSource?: string;
  frameLanguage?: 'tsx' | 'jsx' | 'vue';
  // Vue app-install hook: the app-level half of the frame contract, for
  // libraries that install as a plugin rather than a wrapper component
  // (Vuetify, PrimeVue, vue-i18n). Path or inline, mutually exclusive.
  frameInstall?: string;
  frameInstallSource?: string;
  plugins?: string;
  pluginsSource?: string;
  extraPackages?: Record<string, string>;
  // Runtime CSS-in-JS: see backend/schema.ts and StyleCacheZ in
  // src/adapters/yamlSchema.ts for the source of truth.
  styleCache?:
    | 'none'
    | 'emotion'
    | 'antd-cssinjs'
    | 'griffel'
    | 'styled-components'
    | 'styletron';
  /**
   * Design tokens extracted from the repo's theme/tokens module. Shape:
   * category → (key → value), e.g. { colors: { bg: '#0b0c10' }, spacing:
   * { sm: '8px' } }. Rendered into the editor surface's `tokens:` block;
   * categories map to CSS variables (--color-*, --space-*, …) in the canvas.
   */
  tokens?: Record<string, Record<string, string>>;
  /**
   * Text-style presets extracted from the repo's typography components /
   * type-ramp helpers. Each entry pairs a designer-facing label with a JSX
   * snippet the canvas Text tool drops. Rendered into the editor surface's
   * `typography:` block. Keep snippets to one root element whose text is
   * "Text" (e.g. `<Heading size="7">Text</Heading>`).
   */
  typography?: Array<{ label: string; snippet: string }>;
}

export interface ProposedComponent {
  name: string;
  description: string;
  /** Longer Markdown usage prose (when to use vs. another, gotchas). */
  usage?: string;
  included: boolean;
  snippet?: string;
  category?: string;
  props?: ProposedComponentProp[];
}

export interface StagedBundleInput {
  buildConfigHash: string;
  jsStorageId: Id<'_storage'>;
  cssStorageId?: Id<'_storage'>;
  assets?: Array<{
    path: string;
    storageId: Id<'_storage'>;
    contentType: string;
    size: number;
  }>;
  entryPath?: string;
  contentHash?: string;
  jsHash: string;
  cssHash?: string;
  bundleExports: string[];
  packageExports?: Array<{ name: string; package: string }>;
  hasFrame?: boolean;
}

export interface ProposedComponentProp {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'expression' | 'color';
  label?: string;
  defaultValue?: string | number | boolean;
  description?: string;
  options?: Array<{ label: string; value: string | number | boolean }>;
  group?: 'layout' | 'typography' | 'appearance' | 'content' | 'state';
}

export interface BuildAttemptInput {
  attemptId: string;
  startedAtMs: number;
  completedAtMs?: number;
  phase: 'install' | 'build' | 'publish' | 'done';
  ok: boolean;
  classifiedError?: string;
  hint?: string;
  configHash?: string;
}

// Loosely-typed claim return: the full row shape isn't fully reflected in
// the api's return type when read this way. We narrow as we go in the
// caller via known fields.
export interface ClaimedRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  framework: 'react' | 'vue';
  designSystemId: Id<'designSystems'>;
  repoSource: {
    kind: 'github' | 'folder';
    repo?: string;
    ref?: string;
    // Display name for kind: 'folder' (issue #223). The real path stays on the
    // user's machine and is never sent to us.
    label?: string;
  };
  parentRunId?: Id<'runs'>;
  targetedJourney?: { name: string; summary: string; keyFiles?: string[] };
  // PR-review children only: the repo-relative paths the PR changed. The extract
  // agent + commit_state use this to flag the frames the PR touched. Absent on
  // plain journey-import runs. Flows through untyped by the `journey` claim
  // (whole-row spread); only this type needs it.
  prChangedFiles?: string[];
  // Set on refinement runs (the prior build minted the project; the re-claim
  // sees it via the claim's row patch return). First-build claims have this
  // undefined.
  projectId?: Id<'projects'>;
  // Set by the PR-review spawn path on a re-run for a slug that was already
  // rendered. The worker hydrates this project and clears its content rather
  // than minting a fresh one (see `index.ts`'s targeted-extract branch).
  preexistingProjectId?: Id<'projects'>;
  attemptId?: string;
  // Local mode only: the folder's path on this machine, recorded by the
  // daemon. Set means the worker reads the folder directly.
  folderLocalPath?: string;
}

// -- Outbound agent types (issue #208 proposal / #186 export) -----------------
// The mirror of journey-import: read a project out of Statecraft and hand it
// off to GitHub. The processRun functions use `client.raw` + `client.api`
// directly rather than typed wrapper methods, so only the claimed-row shapes
// live here.

export interface ClaimedProposalRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  // Absent for a collective component handoff (issue #164), which covers N
  // projects; see `coveredComponents`. Exactly one of the two is set.
  sourceProjectId?: Id<'projects'>;
  coveredComponents?: Array<{ projectId: Id<'projects'>; componentName: string }>;
  exportUnit: { kind: 'project' } | { kind: 'state'; stateId: string } | { kind: 'components' };
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  repoSource: { kind: 'github'; repo: string; ref?: string };
  // Where the plan publishes. Absent on legacy rows ⇒ 'github-issue'. Native
  // connectors carry the coords their API needs (linear: teamId).
  destination?:
    | { kind: 'github-issue' }
    | { kind: 'markdown' }
    | { kind: 'linear'; teamId: string }
    | { kind: 'notion'; parentId: string };
  // Creation-time user context from the Handoff modal / CLI --message. This is
  // user text, so wrap it untrusted before it enters a prompt.
  brief?: string;
  issueNumber?: number;
  issueUrl?: string;
  // Generic published-record coords for native connectors (externalId is
  // re-used to update the same record on refinement).
  publishResult?: { externalId?: string; url?: string };
  // The produced plan, stored on every run (all destinations). `planMarkdown`
  // being set is the "a plan exists" signal that makes a run refinable.
  planTitle?: string;
  planMarkdown?: string;
  attemptId?: string;
}

export interface ClaimedExportRun {
  // Issue #244. Absent ⇒ github, resolved from `targetRepo` as before. `folder`
  // means the tree is materialized over the #223 relay and the handoff writes
  // into the user's own working tree instead of opening a pull request.
  repoSource?: { kind: 'github' | 'folder'; repo?: string; ref?: string; label?: string };
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  // Absent for a collective component handoff (issue #164), which covers N
  // projects; see `coveredComponents`. Exactly one of the two is set.
  projectId?: Id<'projects'>;
  coveredComponents?: Array<{ projectId: Id<'projects'>; componentName: string }>;
  exportUnit: 'single' | 'feature' | 'component';
  selectedStateIds?: string[];
  // Component editing's write scope (issue #164, risk 7): the design system's
  // own source tree, resolved server-side before the run. See the schema.
  allowedPathPrefixes?: string[];
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  targetRepo: string;
  baseBranch: string;
  workBranch?: string;
  verifyCommands?: string[];
  allowDependencyChanges?: boolean;
  // The repository folder the design's images are copied into, as chosen in
  // the handoff step. See `export/handoffImages.ts`.
  assetsFolder?: string;
  // Creation-time user context from the Handoff modal / CLI --message. This is
  // user text, so wrap it untrusted before it enters a prompt.
  brief?: string;
  prNumber?: number;
  prUrl?: string;
  attemptId?: string;
  // Local mode only: the folder's path on this machine, recorded by the
  // daemon. Set means the worker reads the folder directly.
  folderLocalPath?: string;
  // Local mode folder handoffs only: where the proposed change is left for
  // the daemon to check, confirm with the user and write.
  folderApplyDir?: string;
}

// Import-from-Figma claimed row. Like the outbound agents, its processor uses
// `client.raw` + `client.api.figmaImports.*` directly rather than typed wrapper
// methods, so only the claimed-row shape lives here. The claim status decides
// the phase: 'surveying' (no projectId) enumerates frames; 'building'
// (projectId set) builds the picked frames.
export interface ClaimedFigmaRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  figmaFileKey: string;
  figmaNodeId?: string;
  figmaFileName?: string;
  figmaScopeName?: string;
  designSystemId: Id<'designSystems'>;
  framework: 'react' | 'vue';
  projectId?: Id<'projects'>;
  frames: Array<{
    nodeId: string;
    name: string;
    type: string;
    box: { x: number; y: number; w: number; h: number };
    thumbnailUrl?: string;
    picked: boolean;
  }>;
  attemptId?: string;
}

// Trace (issue #225) is the inbound sibling: capture a live web page and
// rebuild it as a frame in the user's DS. Only the claimed-row shape lives
// here; `trace/processRun.ts` drives materialization via `makeRunSurfaceClient`
// over `client.api.traceRuns`.
export interface ClaimedTraceRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  capture: {
    kind: 'url' | 'html' | 'client';
    url?: string;
    html?: string;
    // `client` (extension) kind: a computed-DOM digest built in the user's
    // browser, plus the page URL (informational, never fetched server-side).
    digest?: string;
    sourceUrl?: string;
    note?: string;
  };
  destination:
    | { kind: 'new-project' }
    | { kind: 'existing-project'; projectId: Id<'projects'> };
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  // Set on refinement re-claims (a prior build minted/attached the project).
  projectId?: Id<'projects'>;
  captureTitle?: string;
  // Present on the `client` kind: the extension uploads a screenshot before
  // dispatch, so it's already stored when the worker claims the row.
  screenshotStorageId?: Id<'_storage'>;
  attemptId?: string;
}

// Component editing (issue #164): the preview build's claimed row. It carries
// N projects where every other outbound family carries one, because the
// deliverable is a single bundle covering every pending edit.
export interface ClaimedPreviewRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  designSystemId: Id<'designSystems'>;
  repoSource: { kind: 'github' | 'folder'; repo?: string; ref?: string; label?: string };
  coveredComponents: Array<{ projectId: Id<'projects'>; componentName: string }>;
  attemptId?: string;
  // Local mode only: the folder's path on this machine, recorded by the
  // daemon. Set means the worker reads the folder directly.
  folderLocalPath?: string;
}

// Component editing (issue #164): the inline half's claimed row.
export interface ClaimedComponentImportRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  designSystemId: Id<'designSystems'>;
  componentName: string;
  framework: 'react' | 'vue';
  // Snapshotted from the DS row at create time. `folder` (issue #244) means the
  // source is served from the user's own machine over the #223 relay rather
  // than cloned; see `repoSource.kind` in componentImport/processRun.ts.
  repoSource: {
    kind: 'github' | 'folder';
    repo?: string;
    ref?: string;
    label?: string;
  };
  // Where a pull request from this edit goes, when the run reads the folder
  // connected on this computer in place of the stored repository.
  prBase?: { repo?: string; ref?: string };
  // Set on refinement re-claims (a prior build already minted the project).
  projectId?: Id<'projects'>;
  componentSourcePath?: string;
  attemptId?: string;
  // Local mode only: the folder's path on this machine, recorded by the
  // daemon. Set means the worker reads the folder directly.
  folderLocalPath?: string;
}

// Tagged union returned by `claimAny`. `kind` tells the poll loop which
// processor to route the row to. `ds` and `publish` both carry a
// `ClaimedDsRun` but flow to different processors (analyze loop vs publish
// step). `runToken` is the service token for this run. Every call a processor
// makes uses it, because the worker's own token is refused there.
export type ClaimedAny = { runToken: string } & (
  | { kind: 'journey'; run: ClaimedRun }
  | { kind: 'ds'; run: ClaimedDsRun }
  | { kind: 'publish'; run: ClaimedDsRun }
  | { kind: 'prReview'; run: ClaimedPrReviewRun }
  | { kind: 'proposal'; run: ClaimedProposalRun }
  | { kind: 'export'; run: ClaimedExportRun }
  | { kind: 'figma'; run: ClaimedFigmaRun }
  | { kind: 'trace'; run: ClaimedTraceRun }
  | { kind: 'componentImport'; run: ClaimedComponentImportRun }
  | { kind: 'previewBuild'; run: ClaimedPreviewRun }
);

export interface RunPatch {
  status?: 'building' | 'surveying' | 'awaiting_pick' | 'idle' | 'done' | 'failed';
  currentPhase?: string;
  lastError?: string;
  projectId?: Id<'projects'>;
  journeys?: Array<{
    id: string;
    name: string;
    summary: string;
    keyFiles: string[];
    estStateCount: number;
    picked: boolean;
    childRunId?: Id<'runs'>;
  }>;
  queuedUserPrompts?: Array<{
    id: string;
    text: string;
    ts: number;
    consumedAt?: number;
  }>;
}

export interface TurnInput {
  turnIndex: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  kind: 'message' | 'tool_use' | 'tool_result' | 'phase';
}

export function makeBackendClient(url: string): BackendClientWrapper {
  // One plain client. The worker runs on the same host as the backend, and a
  // worker that dies is restarted by the stack; the boot sweep ends whatever
  // it was holding.
  // A bound on every backend call. The backend is on the same host, so a call
  // that has not answered in five minutes is hung, and an unbounded one would
  // stall the claim loop with nothing to restart it.
  const raw = new BackendHttpClient(url, { fetch: fetchWithTimeout });

  return {
    raw,
    api,

    async validateServiceToken(token) {
      return raw.mutation(api.serviceTokens.validate, { serviceToken: token });
    },

    async startSession(token) {
      let failed = 0;
      let cancelled = 0;
      // The server fails up to 100 rows per call and every row it touches
      // leaves the swept statuses, so this always makes progress. The cap is a
      // guard against a server bug, not an expected limit.
      for (let i = 0; i < 100; i++) {
        const res = await raw.mutation(api.workerSession.startSession, { serviceToken: token });
        failed += res.failed;
        cancelled += res.cancelled;
        if (!res.more) break;
      }
      return { failed, cancelled };
    },

    async failRun(token, runId, reason, opts) {
      return raw.mutation(api.workerSession.failRun, {
        serviceToken: token,
        runId,
        reason,
        ...(opts?.phase ? { phase: opts.phase } : {}),
        ...(opts?.expectedAttemptId ? { expectedAttemptId: opts.expectedAttemptId } : {}),
      });
    },

    async claimAny(token) {
      const claimed = await raw.mutation(api.workerClaims.claimAny, { serviceToken: token });
      return claimed as ClaimedAny | null;
    },

    async releaseRunToken(runToken) {
      await raw.mutation(api.serviceTokens.releaseRunToken, { serviceToken: runToken });
    },

    async getAnyRunStatus(token, runId) {
      return raw.query(api.workerSession.runStatus, { serviceToken: token, runId });
    },

    async updateRun(token, runId, patch) {
      await raw.mutation(api.journeyImports.update, {
        serviceToken: token,
        runId,
        patch,
      });
    },

    async appendTurn(token, runId, turn) {
      await raw.mutation(api.journeyImports.appendTurn, {
        serviceToken: token,
        runId,
        ...turn,
      });
    },

    async getDsForRun(token, runId) {
      return raw.query(api.journeyImports.getDsForRun, {
        serviceToken: token,
        runId,
      });
    },

    async getRepoCredentialForRun(token, runId) {
      const result = await raw.action(api.journeyImports.getRepoCredentialForRun, {
        serviceToken: token,
        runId,
      });
      return result as RepoCredential | null;
    },

    async listYjsIdsForRun(token, runId) {
      return raw.query(api.journeyImports.listYjsIdsForRun, {
        serviceToken: token,
        runId,
      });
    },

    async getYjsBytesForRun(token, runId, ids) {
      return raw.query(api.journeyImports.getYjsBytesForRun, {
        serviceToken: token,
        runId,
        ids,
      });
    },

    async listTurnsForRun(token, runId) {
      return raw.query(api.journeyImports.getTurnsForRun, {
        serviceToken: token,
        runId,
      });
    },

    async drainQueuedPrompts(token, runId) {
      return raw.mutation(api.journeyImports.drainQueuedPrompts, {
        serviceToken: token,
        runId,
      });
    },

    async getRunStatus(token, runId) {
      return raw.query(api.journeyImports.getRunStatus, {
        serviceToken: token,
        runId,
      });
    },

    // -- DS-import wrappers --------------------------------------------------

    async updateDsRun(token, runId, patch) {
      await raw.mutation(api.designSystemImports.update, {
        serviceToken: token,
        runId,
        patch,
      });
    },

    async appendDsTurn(token, runId, turn) {
      await raw.mutation(api.designSystemImports.appendTurn, {
        serviceToken: token,
        runId,
        ...turn,
      });
    },

    async setProposedConfig(token, runId, patch) {
      // `bundler` / `bundlerConfig` / `bundlerRoot` are kept in worker memory
      // (`ctx.proposedConfig`) and rendered into `generatedManifest.statecraftYaml`,
      // but are not in `backend/dsImportConfig.ts` yet. Strip them so the
      // strict `v.object(proposedConfigFields)` validator accepts the patch.
      const { bundler: _b, bundlerConfig: _bc, bundlerRoot: _br, ...backendPatch } = patch;
      if (Object.keys(backendPatch).length === 0) return;
      await raw.mutation(api.designSystemImports.setProposedConfig, {
        serviceToken: token,
        runId,
        patch: backendPatch,
      });
    },

    async setProposedComponents(token, runId, components) {
      await raw.mutation(api.designSystemImports.setProposedComponents, {
        serviceToken: token,
        runId,
        components,
      });
    },

    async recordBuildAttempt(token, runId, attempt, setLastSuccessfulConfig) {
      await raw.mutation(api.designSystemImports.recordBuildAttempt, {
        serviceToken: token,
        runId,
        attempt,
        setLastSuccessfulConfig,
      });
    },

    async recordComponentRenderStatus(token, runId, statuses) {
      await raw.mutation(api.designSystemImports.recordComponentRenderStatus, {
        serviceToken: token,
        runId,
        statuses,
      });
    },

    async generateStagedBundleUploadUrls(token, runId, count) {
      return raw.mutation(api.designSystemImports.generateStagedBundleUploadUrls, {
        serviceToken: token,
        runId,
        count,
      });
    },

    async markDsReadyForPublish(token, runId, generatedManifest, stagedBundle) {
      return raw.mutation(api.designSystemImports.markReadyForPublish, {
        serviceToken: token,
        runId,
        generatedManifest,
        ...(stagedBundle ? { stagedBundle } : {}),
      });
    },

    async drainDsQueuedPrompts(token, runId) {
      return raw.mutation(api.designSystemImports.drainQueuedPrompts, {
        serviceToken: token,
        runId,
      });
    },

    async getDsRunStatus(token, runId) {
      return raw.query(api.designSystemImports.getRunStatus, {
        serviceToken: token,
        runId,
      });
    },

    async getDsRepoCredentialForRun(token, runId) {
      const result = await raw.action(api.designSystemImports.getRepoCredentialForRun, {
        serviceToken: token,
        runId,
      });
      return result as RepoCredential | null;
    },

    async prepareImportDesignSystemRow(token, runId) {
      const result = await raw.mutation(
        api.designSystemImports.prepareImportDesignSystemRow,
        { serviceToken: token, runId },
      );
      return result as {
        designSystemId: Id<'designSystems'>;
        slug: string;
      };
    },

    async mintPublishTokenForRun(token, runId) {
      const result = await raw.mutation(
        api.designSystemImports.mintPublishTokenForRun,
        { serviceToken: token, runId },
      );
      return result as {
        token: string;
        tokenId: Id<'workspaceApiTokens'>;
      };
    },

    async completePublishRun(token, runId, designSystemId, tokenIdToRevoke) {
      await raw.mutation(api.designSystemImports.completePublishRun, {
        serviceToken: token,
        runId,
        designSystemId,
        tokenIdToRevoke,
      });
    },

    async failPublishRun(
      token,
      runId,
      lastError,
      classifiedHint,
      tokenIdToRevoke,
      attemptId,
      setupCommand,
    ) {
      await raw.mutation(api.designSystemImports.failPublishRun, {
        serviceToken: token,
        runId,
        lastError,
        classifiedHint,
        setupCommand,
        tokenIdToRevoke,
        attemptId,
      });
    },

    // -- PR-review wrappers ---------------------------------------------------

    async updatePrReviewRun(token, runId, expectedAttemptId, patch) {
      await raw.mutation(api.prReviewRuns.update, {
        serviceToken: token,
        runId,
        expectedAttemptId,
        patch,
      });
    },

    async appendPrReviewTurn(token, runId, expectedAttemptId, turn) {
      await raw.mutation(api.prReviewRuns.appendTurn, {
        serviceToken: token,
        runId,
        expectedAttemptId,
        ...turn,
      });
    },

    async cancelPrReviewChildren(token, runId) {
      return raw.mutation(api.prReviewRuns.cancelChildren, {
        serviceToken: token,
        runId,
      });
    },

    async getPrReviewRunStatus(token, runId) {
      return raw.query(api.prReviewRuns.getRunStatus, {
        serviceToken: token,
        runId,
      });
    },

    async getRepoCredentialForPrReviewRun(token, runId) {
      const result = await raw.action(api.prReviewRuns.getRepoCredentialForRun, {
        serviceToken: token,
        runId,
      });
      return result as RepoCredential | null;
    },

    async spawnPrReviewJourneyChild(
      token,
      runId,
      expectedAttemptId,
      projectName,
      journeySummary,
      journeyKeyFiles,
      prChangedFiles,
      preexistingProjectId,
      designSystemIdOverride,
    ) {
      return raw.mutation(api.prReviewRuns.spawnJourneyImportChild, {
        serviceToken: token,
        runId,
        expectedAttemptId,
        journeyName: projectName,
        journeySummary,
        journeyKeyFiles,
        prChangedFiles,
        preexistingProjectId,
        designSystemIdOverride,
      });
    },

    async spawnPrReviewDsBuildChild(token, runId, expectedAttemptId) {
      return raw.mutation(api.prReviewRuns.spawnDsBuildChild, {
        serviceToken: token,
        runId,
        expectedAttemptId,
      });
    },

    async cleanupPrReviewEphemeralDs(token, runId) {
      return raw.mutation(api.prReviewRuns.cleanupEphemeralDs, {
        serviceToken: token,
        runId,
      });
    },

    async getPrReviewChildJourneyImportProjects(token, runId, childRunIds) {
      const result = await raw.query(
        api.prReviewRuns.getChildJourneyImportProjects,
        { serviceToken: token, runId, childRunIds },
      );
      return result as Array<{
        runId: Id<'runs'>;
        status: string;
        projectId: Id<'projects'> | null;
        projectSlug: string | null;
        projectName: string | null;
        lastError: string | null;
      }>;
    },

    async reportStateRenderErrorFromAgent(token, runId, projectId, stateId, error) {
      await raw.mutation(api.stateRenderStatus.reportFromAgent, {
        serviceToken: token,
        runId,
        projectId,
        stateId,
        parseError: error.parseError,
        runtimeError: error.runtimeError,
        clientVersion: 'journey-worker',
      });
    },

    async getAnthropicKeyForRun(token, runId) {
      return raw.action(api.agentKeys.getAnthropicKeyForRun, { serviceToken: token, runId });
    },
  };
}

// Run-surface adapter for the kinds that reuse journey import's agent loop and
// ProjectMutator: trace (issue #225) and component import (issue #164). Both
// modules mirror `journeyImports`' worker functions argument for argument, so
// the loop is reused verbatim; only the module the run lifecycle writes to
// changes. The returned wrapper routes `appendTurn` / `updateRun` /
// `getRunStatus` / `drainQueuedPrompts` / `getDsForRun` / `listTurnsForRun` to
// that module and inherits everything else from `base`.
//
// Every kind is a `runs` row, so the run id passes straight through. The
// routing stays, because each module checks that the id is its own kind.
export type RunSurfaceModule = typeof api.traceRuns | typeof api.componentImports;

export function makeRunSurfaceClient(
  base: BackendClientWrapper,
  mod: RunSurfaceModule,
): BackendClientWrapper {
  // The two modules' functions differ only in their `update` patch and their
  // `getDsForRun` result, neither of which this adapter reads, so it calls
  // through one of them.
  const m = mod as typeof api.traceRuns;
  return {
    ...base,

    async appendTurn(token, runId, turn) {
      await base.raw.mutation(m.appendTurn, { serviceToken: token, runId: runId, ...turn });
    },

    async updateRun(token, runId, patch) {
      // journeyImports' RunPatch carries statuses and fields these kinds do not
      // have ('surveying', 'awaiting_pick', `journeys`). The worker never sends
      // them for these kinds, so the intersecting fields pass through.
      await base.raw.mutation(m.update, {
        serviceToken: token,
        runId: runId,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        patch: patch as any,
      });
    },

    async getRunStatus(token, runId) {
      return base.raw.query(m.getRunStatus, { serviceToken: token, runId: runId });
    },

    async drainQueuedPrompts(token, runId) {
      return base.raw.mutation(m.drainQueuedPrompts, { serviceToken: token, runId: runId });
    },

    async getDsForRun(token, runId) {
      return base.raw.query(m.getDsForRun, { serviceToken: token, runId: runId });
    },

    async listTurnsForRun(token, runId) {
      // The loop reads only role/kind/content/turnIndex.
      const rows = await base.raw.query(m.getTurnsForRun, {
        serviceToken: token,
        runId: runId,
      });
      return rows as unknown as Awaited<ReturnType<BackendClientWrapper['listTurnsForRun']>>;
    },
  };
}

// The module's mint/seed/append/flush/list/get functions, cast to
// `RunMutatorApi` for `new ProjectMutator(client, token, runId, ...)`.
export function runSurfaceMutatorApi(mod: RunSurfaceModule): RunMutatorApi {
  return mod as unknown as RunMutatorApi;
}
