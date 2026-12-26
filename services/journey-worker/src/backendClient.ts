// Typed wrapper around BackendHttpClient using the main app's generated api.
// Both packages must pin compatible `backend` versions in package.json.

import { BackendHttpClient } from '../../../server/runtime/browserClient.js';
import type { RepoCredential } from '../../../backend/lib/repoCredential.js';
import { api } from '../../../backend/_generated/api.js';
import type { Id } from '../../../backend/_generated/dataModel.js';
import type { OfferedSetupCommand } from './dsImport/setupCommand.js';
import type { RepoBundler } from './dsImport/detectBundler.js';

// Subset of Backend functions used by ProjectMutator (satisfied by
// journeyImports, traceRuns, and componentImports).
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

  // Verify the service token against this deployment and return its scopes.
  validateServiceToken(token: string): Promise<{ ok: true; scopes: Array<'journey:run' | 'prreview:run'> }>;

  // Called once at boot to fail any runs left in a worker-held status by a
  // prior process (loops until drained).
  startSession(token: string): Promise<{ failed: number; cancelled: number }>;

  // Fail a run on unhandled error or timeout; fenced on expectedAttemptId when given.
  failRun(
    token: string,
    runId: string,
    reason: string,
    opts?: { phase?: string; expectedAttemptId?: string },
  ): Promise<{ failed: boolean }>;

  // Claim the next queued run in the priority order defined in backend/workerClaims.ts.
  claimAny(token: string): Promise<ClaimedAny | null>;

  releaseRunToken(runToken: string): Promise<void>;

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

  // Resolve the run's repo credential (null = anonymous public clone;
  // requiresReconnect = credential exists but cannot be used).
  getRepoCredentialForRun(
    token: string,
    runId: Id<'runs'>,
  ): Promise<RepoCredential | null>;

  // Hydrate the worker's local Y.Doc via metadata list + chunked byte fetches.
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

  // List transcript turns (used to read the latest user message on refinement runs).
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

  // Drain queued user prompts at a turn boundary and mark them consumed.
  drainQueuedPrompts(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ drained: Array<{ id: string; text: string; ts: number }> }>;

  // Status check at turn boundaries (for cancel_requested).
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

  // Full replacement of per-component render-validation statuses from the last
  // successful build.
  recordComponentRenderStatus(
    token: string,
    runId: Id<'runs'>,
    statuses: Array<{
      name: string;
      status: 'ok' | 'error' | 'skipped';
      message?: string;
    }>,
  ): Promise<void>;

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

  // Stage the validated manifest (and optional bundle) on the run row and move
  // to idle. Returns alreadyPublished: true on duplicate finalize after done.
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

  // Idempotently pre-create the designSystems row before statecraft publish.
  prepareImportDesignSystemRow(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ designSystemId: Id<'designSystems'>; slug: string }>;

  // Mint a short-lived (45min) bundle:publish workspace API token; revoke via
  // completePublishRun or failPublishRun.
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

  // Write-side PR-review mutations require expectedAttemptId and throw
  // STALE_ATTEMPT if superseded by a newer push.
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

  // Cancel all non-terminal journey-import children of this PR-review run
  // (not attempt-fenced).
  cancelPrReviewChildren(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ cancelled: number; total: number }>;

  // Returns status, attemptId (for supersession checks), and DS-build child
  // status in one query.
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

  // Spawn a journey-import child run. Reuses preexistingProjectId when set to
  // keep URLs stable across PR pushes; designSystemIdOverride points the child
  // at an ephemeral PR-scoped DS row.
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

  // Spawn a DS-import publish child when the PR modifies DS sources (see dsDiffCheck.ts).
  spawnPrReviewDsBuildChild(
    token: string,
    runId: Id<'runs'>,
    expectedAttemptId: string,
  ): Promise<{ childRunId: Id<'runs'> }>;

  // Delete the ephemeral PR-scoped DS row after repointing preview projects
  // back to the canonical DS (not attempt-fenced).
  cleanupPrReviewEphemeralDs(
    token: string,
    runId: Id<'runs'>,
  ): Promise<{ cleaned: boolean; reassignedProjects?: number; reason?: string }>;

  // Poll status and project info for spawned journey-import children.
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

  // Persist post-flight render-harness errors to stateRenderStatus (mirrors
  // browser/daemon error shapes).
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

  // Fetch the resolved LLM config for a run (owner BYO config or shared server config); use fetchRunKey.
  getAnthropicKeyForRun(
    token: string,
    runId: string,
  ): Promise<{
    apiKey: string | null;
    byoKey: boolean;
    provider?: 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'ollama' | 'custom';
    model?: string;
    explicitModel?: boolean;
    baseUrl?: string;
    requiresApiKey?: boolean;
    configured?: boolean;
    userSuppliedBaseUrl?: boolean;
  }>;
}

// Anthropic snake_case usage shape plus model and BYO flag.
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

// Error prefix thrown by backend/prReviewRuns.ts when a run has been superseded.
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

// True when a mid-run cancel caused a phase update to fail with CONFLICT
// (hint: 'cancel-state-transition'). Matches only this hint so other CONFLICT
// errors still surface as failures.
export function isCancelStateError(err: unknown): boolean {
  const data = (err as { data?: { hint?: string } })?.data;
  if (data?.hint === 'cancel-state-transition') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('cancel-state-transition');
}

// True when the row is already terminal (CONFLICT, hint: 'terminal-state').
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
  // Defaults to github.com when absent.
  provider?: 'github' | 'gitlab';
  host?: string;
  prNumber: number;
  baseSha: string;
  headSha: string;
  scope?: string;
  designSystemId: Id<'designSystems'>;
  framework: 'react' | 'vue';
  status: string;
  // Captured at claim time and passed as expectedAttemptId on subsequent writes.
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
  // When buildMode === 'runner', the CI runner already built an ephemeral DS
  // and populated dsRowOverrideId.
  buildMode?: 'worker' | 'runner';
  dsRowOverrideId?: Id<'designSystems'>;
  // Set for local checkouts (`statecraft pr-review`).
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
  // 'github' clones a remote repo; 'folder' reads via local path or relay.
  repoSource: {
    kind: 'github' | 'folder';
    repo?: string;
    ref?: string;
    label?: string;
  };
  frameworkHint?: 'react' | 'vue';
  // Populated on refinement re-claims.
  proposedConfig?: Record<string, unknown>;
  proposedComponents?: ProposedComponent[];
  lastSuccessfulConfig?: Record<string, unknown>;
  finalDesignSystemId?: Id<'designSystems'>;
  attemptId?: string;
  // Local mode only: folder path on this machine.
  folderLocalPath?: string;
  // Set when spawned by a PR-review parent; processPublishRun reads the
  // manifest from the PR checkout.
  prReviewParentId?: Id<'runs'>;
  // Manifest path relative to checkout root (set with prReviewParentId when not at root).
  prReviewManifestPath?: string;
  // Populated on publish claims for processPublishRun.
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
  /** Repo bundler (`build.bundler`), or `'legacy'`/omitted for built-in Vite. */
  bundler?: RepoBundler | 'legacy';
  /** Repo-relative path to the bundler config (`build.bundlerConfig`). */
  bundlerConfig?: string;
  /** Repo-relative directory containing the bundler config (`build.bundlerRoot`). */
  bundlerRoot?: string;
  name?: string;
  /** System-level Markdown docs rendered into the manifest's top-level `docs:` block. */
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
  /** Scope -> registry URL (`default`/`*` sets the base). */
  registry?: Record<string, string>;
  tailwindMode?: 'v3' | 'v4' | 'none';
  tailwindGlobalsCss?: string[];
  tailwindConfig?: string;
  /** Extra globs appended to the repo's Tailwind `content:` array when a shared preset purges utilities. */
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
  // Single path or ordered list of SCSS files, plus load paths for bare `@use`.
  scssShared?: string | string[];
  scssLoadPaths?: string[];
  defines?: Array<{ key: string; value: string }>;
  /** Per-design-system importmap pins (build externalizes specifier, row stores url). */
  peers?: Array<{ specifier: string; url: string }>;
  frame?: string;
  // Inline frame wrapper source (mutually exclusive with `frame`; relative imports resolve from repo root).
  frameSource?: string;
  frameLanguage?: 'tsx' | 'jsx' | 'vue';
  // Vue app-install hook (path or inline, mutually exclusive) for plugin-based libraries.
  frameInstall?: string;
  frameInstallSource?: string;
  plugins?: string;
  pluginsSource?: string;
  extraPackages?: Record<string, string>;
  // Runtime CSS-in-JS cache kind (see backend/schema.ts and StyleCacheZ).
  styleCache?:
    | 'none'
    | 'emotion'
    | 'antd-cssinjs'
    | 'griffel'
    | 'styled-components'
    | 'styletron';
  /** Extracted design tokens (category -> key -> value), mapped to CSS variables in the canvas. */
  tokens?: Record<string, Record<string, string>>;
  /** Text-style presets for the canvas Text tool (one root element with text "Text"). */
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
    label?: string;
  };
  parentRunId?: Id<'runs'>;
  targetedJourney?: { name: string; summary: string; keyFiles?: string[] };
  // PR-review children only: repo-relative paths changed in the PR.
  prChangedFiles?: string[];
  // Set on refinement runs (undefined on first build).
  projectId?: Id<'projects'>;
  // Set on PR-review re-runs to reuse and clear an existing project.
  preexistingProjectId?: Id<'projects'>;
  attemptId?: string;
  // Local mode only: folder path on this machine.
  folderLocalPath?: string;
}

// -- Outbound agent types -----------------------------------------------------

export interface ClaimedProposalRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  // Absent for collective component handoffs (which set coveredComponents instead).
  sourceProjectId?: Id<'projects'>;
  coveredComponents?: Array<{ projectId: Id<'projects'>; componentName: string }>;
  exportUnit: { kind: 'project' } | { kind: 'state'; stateId: string } | { kind: 'components' };
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  repoSource: { kind: 'github'; repo: string; ref?: string };
  // Defaults to 'github-issue' when absent.
  destination?:
    | { kind: 'github-issue' }
    | { kind: 'markdown' }
    | { kind: 'linear'; teamId: string }
    | { kind: 'notion'; parentId: string };
  // User-supplied handoff context (treat as untrusted in prompts).
  brief?: string;
  issueNumber?: number;
  issueUrl?: string;
  // Published external record ID/URL for native connectors (reused on refinement).
  publishResult?: { externalId?: string; url?: string };
  // Generated plan stored on the run row; planMarkdown marks the run refinable.
  planTitle?: string;
  planMarkdown?: string;
  attemptId?: string;
}

export interface ClaimedExportRun {
  // Absent defaults to github (via targetRepo); 'folder' applies changes to a local working tree.
  repoSource?: { kind: 'github' | 'folder'; repo?: string; ref?: string; label?: string };
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  // Absent for collective component handoffs (which set coveredComponents instead).
  projectId?: Id<'projects'>;
  coveredComponents?: Array<{ projectId: Id<'projects'>; componentName: string }>;
  exportUnit: 'single' | 'feature' | 'component';
  selectedStateIds?: string[];
  // Server-resolved write scope for component editing.
  allowedPathPrefixes?: string[];
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  targetRepo: string;
  baseBranch: string;
  workBranch?: string;
  verifyCommands?: string[];
  allowDependencyChanges?: boolean;
  // Target repo folder for exported design images (see export/handoffImages.ts).
  assetsFolder?: string;
  // User-supplied handoff context (treat as untrusted in prompts).
  brief?: string;
  prNumber?: number;
  prUrl?: string;
  attemptId?: string;
  // Local mode only: folder path on this machine.
  folderLocalPath?: string;
  // Local mode folder handoffs: directory holding proposed changes for daemon confirmation.
  folderApplyDir?: string;
}

// Claimed Figma import row. status 'surveying' enumerates frames; 'building' builds picked frames.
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

// Claimed Trace run row (capture a live web page as a DS frame).
export interface ClaimedTraceRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  capture: {
    kind: 'url' | 'html' | 'client';
    url?: string;
    html?: string;
    // Browser extension capture: computed DOM digest + informational sourceUrl.
    digest?: string;
    sourceUrl?: string;
    note?: string;
  };
  destination:
    | { kind: 'new-project' }
    | { kind: 'existing-project'; projectId: Id<'projects'> };
  designSystemId?: Id<'designSystems'>;
  framework: 'react' | 'vue';
  // Set on refinement re-claims.
  projectId?: Id<'projects'>;
  captureTitle?: string;
  // Pre-uploaded screenshot for extension captures.
  screenshotStorageId?: Id<'_storage'>;
  attemptId?: string;
}

// Claimed preview-build row covering one or more pending component edits.
export interface ClaimedPreviewRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  designSystemId: Id<'designSystems'>;
  repoSource: { kind: 'github' | 'folder'; repo?: string; ref?: string; label?: string };
  coveredComponents: Array<{ projectId: Id<'projects'>; componentName: string }>;
  attemptId?: string;
  // Local mode only: folder path on this machine.
  folderLocalPath?: string;
}

// Claimed component-import row.
export interface ClaimedComponentImportRun {
  _id: Id<'runs'>;
  workspaceId: Id<'workspaces'>;
  userId: Id<'users'>;
  status: string;
  designSystemId: Id<'designSystems'>;
  componentName: string;
  framework: 'react' | 'vue';
  // Snapshotted from the DS row at create time.
  repoSource: {
    kind: 'github' | 'folder';
    repo?: string;
    ref?: string;
    label?: string;
  };
  // PR target when reading a local folder in place of the stored repo.
  prBase?: { repo?: string; ref?: string };
  // Set on refinement re-claims.
  projectId?: Id<'projects'>;
  componentSourcePath?: string;
  attemptId?: string;
  // Local mode only: folder path on this machine.
  folderLocalPath?: string;
}

// Tagged union returned by claimAny; runToken scopes all subsequent processor calls to this run.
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
  // 5-minute timeout on backend calls prevents a hung request from stalling the claim loop.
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
      // Server fails up to 100 rows per call; cap iterations as a safety bound.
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
      // Strip worker-only bundler fields until backend/dsImportConfig.ts accepts them.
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

// Adapts traceRuns / componentImports modules to the BackendClientWrapper interface.
export type RunSurfaceModule = typeof api.traceRuns | typeof api.componentImports;

export function makeRunSurfaceClient(
  base: BackendClientWrapper,
  mod: RunSurfaceModule,
): BackendClientWrapper {
  // Both modules share the same signatures for the methods wrapped below.
  const m = mod as typeof api.traceRuns;
  return {
    ...base,

    async appendTurn(token, runId, turn) {
      await base.raw.mutation(m.appendTurn, { serviceToken: token, runId: runId, ...turn });
    },

    async updateRun(token, runId, patch) {
      // RunPatch includes journey-only fields that trace/component runs never pass.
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
      const rows = await base.raw.query(m.getTurnsForRun, {
        serviceToken: token,
        runId: runId,
      });
      return rows as unknown as Awaited<ReturnType<BackendClientWrapper['listTurnsForRun']>>;
    },
  };
}

export function runSurfaceMutatorApi(mod: RunSurfaceModule): RunMutatorApi {
  return mod as unknown as RunMutatorApi;
}
