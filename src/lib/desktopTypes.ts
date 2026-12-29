// Wire types for the native daemon commands called through `desktopBridge.ts`.
// Keep these in sync with the Rust `#[serde(rename_all = "camelCase")]`
// structs in `daemon/tray/src-tauri/src/`.

import type { LastBuildLike } from '../../backend/lib/buildFailure'

/** This computer's own last build of a design system, as the daemon keeps it.
 * Paths in it are this computer's own. */
export type OwnLastBuild = LastBuildLike & {
  error?: NonNullable<LastBuildLike['error']> & { command?: SetupCommand | null }
}

export interface DesignSystemStatusError {
  path: string
  message: string
  /** Short headline produced by `bundler::classify_install_error`, such as
   * "Catalog deps detected" or "pnpm not installed". */
  hintTitle?: string | null
  hintSuggestion?: string | null
  /** A command the user can choose to run before building again. */
  command?: SetupCommand | null
}

/** A command a build needs run first (`daemon/core/src/setup_command.rs`).
 * Its text comes only from `install.installCommand`, the declared package
 * manager, the `node:` version manager, or `npm install -g corepack`. */
export interface SetupCommand {
  command: string
  cwd: string
  reason: string
  source: 'installCommand' | 'packageManager' | 'nodeVersionManager' | 'corepack'
}

/** What a setup command is run for: a design system registered on this
 * computer, or a folder import that is not registered yet. */
export type SetupCommandTarget =
  | { workspaceId: string; slug: string }
  | { importRunId: string; repoRoot: string }

/** Progress of a setup command the user chose to run. */
export interface SetupCommandRun {
  runId: string
  state: 'running' | 'succeeded' | 'failed' | 'cancelled'
  /** The command's output so far, one line per entry. */
  output: string[]
  /** Set when the command could not start or was refused. */
  error?: string | null
}

export interface DesignSystemStatus {
  ok: boolean
  phase: string
  errors: DesignSystemStatusError[]
  checkedAt: number
  source: string
  writerVersion?: string | null
}

/** Last-published bundle metadata for a `kind: live` row. */
export interface PublishedBundle {
  jsHash: string
  cssHash?: string | null
  publishedAt: number
  publishedBy: string
  publisherKind?: 'desktop' | 'ci' | null
}

export interface BuildPhaseInfo {
  /** Short token: `"install"`, `"workspace-build"`, `"vite"`, `"publish"`. */
  phase: string
  startedAtMs: number
}

export interface LiveAliasEntry {
  name: string
  path: string
}

export interface LiveInstallSnapshot {
  installCwd: string | null
  installCommand: string | null
  packageManager: string | null
  skipInstall: boolean
  runInstallScripts: boolean
  workspaceBuildCommand: string | null
  scssShared: string[]
  scssLoadPaths: string[]
  aliases: LiveAliasEntry[]
  tailwindMode?: 'v3' | 'v4' | null
  tailwindGlobalsCss?: string[]
  tailwindConfig?: string | null
  cssEngine?: string | null
  pandaConfig?: string | null
}

/** Per-machine view of a workspace design system. `category` tells the UI
 * which controls to mount. Only `liveOnThisMachine` rows are actionable in
 * the editor's "On this Mac" shelf. */
export type WorkspaceDsCategory =
  | 'liveOnThisMachine'
  | 'liveBuiltElsewhere'
  | 'external'

export interface LiveDsRow {
  designSystemId: string
  workspaceId: string
  workspaceSlug: string
  workspaceName: string
  slug: string
  displayName: string
  category: WorkspaceDsCategory
  sourceKind: 'live' | 'npm' | 'css' | 'none' | 'host' | 'unknown' | string
  /** Populated only when `category === 'liveOnThisMachine'`. */
  framework: 'react' | 'vue' | string | null
  repoRoot: string | null
  repoRootExists: boolean | null
  entry: string | null
  frameComponent: string | null
  install: LiveInstallSnapshot | null
  status: DesignSystemStatus | null
  publishedBundle: PublishedBundle | null
  foreignPublishObservedAt: number | null
  buildPhase: BuildPhaseInfo | null
  /** This computer's own last build, with a failure's title, detail,
   * suggestion and setup command. Read through `currentBuildFailure`. The
   * daemon keeps it across restarts. Absent until this computer has built the
   * design system. */
  lastBuild?: OwnLastBuild | null
  yamlPath: string
  statusMdPath: string
  /** Absolute path to the design system's `statecraft.yaml`, from the
   * per-machine registry. */
  manifestPath: string | null
  createdAt: number | null
  updatedAt: number
}

export interface LocalUnregisterResult {
  registryRemoved: boolean
  repoRoot: string
}

/** Result of registering a live design system (`register_live_manifest`). */
export interface LiveInitResult {
  designSystemId: string
  slug: string
  alreadyInitialised: boolean
  /** Repo-relative path to the registered `statecraft.yaml`. */
  manifestPath: string
  generatedManifest: boolean
}

/** State of the CLI symlink (`cli_install_path()`, or a Homebrew-managed link). */
export interface CliInstallStatus {
  targetPath: string
  sourcePath: string | null
  installed: boolean
  otherTarget: string | null
  managedBy?: string
}

/** Per-client MCP registration state (`statecraft mcp status --json`). */
export interface McpClientStatus {
  id: 'claude-code' | 'cursor' | 'claude-desktop' | 'codex' | string
  label: string
  configPath: string
  detected: boolean
  installed: boolean
  configuredCommand: string | null
  canRunInApp?: boolean
  canOpenApp?: boolean
}

/** Overall MCP registration status across supported coding agents. */
export interface McpSetupStatus {
  command: string
  clients: McpClientStatus[]
}

export type LocalAgentTaskKind =
  | 'design_system_import'
  | 'journey_import'
  | 'handoff_plan'
  | 'handoff_code'
  | 'component_edits'
  | 'editor_chat'
  // Worker runs whose model part the agent carries out (`backend/localAgentTasks.ts`).
  | 'component_import'
  | 'trace'
  | 'figma_import'
  | 'proposal'
  | 'export'
  | 'pr_review'
  | 'journey_run'

export interface LocalAgentTaskOptions {
  kind?: LocalAgentTaskKind
  designSystemId?: string
  projectId?: string
  projectName?: string
  selectedStateIds?: string[]
  prompt?: string
  clearPendingEdits?: boolean
  /** Design-system import from a repository: its full https address. It is
   * cloned to `~/.statecraft/repos/` before the agent starts. */
  repoUrl?: string
  /** Branch of `repoUrl`. Absent uses the repository's default branch. */
  repoBranch?: string
  /** The Statecraft run whose model part the agent carries out, for the worker kinds. */
  statecraftRunId?: string
  /**
   * `handoff_code` only: commit the change to a new branch in the chosen
   * folder, push it with the user's own git credentials, and open a pull
   * request (`gh`) or merge request (`glab`).
   */
  changeRequest?: ChangeRequestTask
  /**
   * `handoff_code` only: the repository folder the design's images are copied
   * into. Absent means `handoff.assetsFolder` in statecraft.yaml.
   */
  assetsFolder?: string
  /**
   * Handoff only: the journey's transitions, one line each. The agent builds
   * only these. An empty list means the journey has none.
   */
  transitions?: string[]
  /**
   * `handoff_code` only: the command that checks the agent's change. Absent
   * means `install.verifyCommand` in statecraft.yaml.
   */
  verifyCommand?: string
}

/** The git hosts whose command-line tool can open a change request. */
export type ChangeRequestHost = 'github' | 'gitlab'

export interface ChangeRequestTask {
  host: ChangeRequestHost
  /** The branch the request targets. Absent uses the repository's default branch. */
  baseBranch?: string
  /** Open the request with `gh` or `glab`. When false, the agent pushes the branch only. */
  openRequest: boolean
}

/** Whether `gh` or `glab` is installed and signed in on this computer. */
export interface ChangeRequestCliStatus {
  host: ChangeRequestHost
  /** `gh` or `glab`. */
  tool: string
  installed: boolean
  signedIn: boolean
  /** The command that fixes the first problem, when there is one. */
  fixCommand?: string | null
  /** Where to read how to install the tool. */
  installUrl: string
}

export type LocalAgentRunState =
  | 'running'
  | 'launched_external'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type LocalAgentPhase = 'fetch' | 'survey' | 'manifest' | 'check' | 'publish'

export interface LocalAgentActivity {
  id: string
  kind: 'phase' | 'tool' | 'message' | string
  at: number
  text: string
  detail?: string
  icon?: string
}

export interface LocalAgentRunSnapshot {
  runId: string
  taskKind?: LocalAgentTaskKind
  clientId: string
  clientLabel: string
  folder: string
  repoName: string
  startedAtMs: number
  updatedAtMs: number
  state: LocalAgentRunState
  /** The repository address the run fetches first, when it was given one. */
  repoUrl?: string
  phase: LocalAgentPhase
  headline: string
  detail?: string
  error?: string
  createdProjectId?: string
  resultText?: string
  /** The import's run in Statecraft, once the agent has started one. */
  importRunId?: string
  /** The run page's address, where the user reviews and publishes. */
  importRunUrl?: string
  /**
   * A code handoff to a local folder: the agent's changes in its copy of the
   * folder, waiting for the user to approve or decline. Present only while
   * the run waits.
   */
  writeBack?: LocalAgentWriteBack
  /** The user declined a code handoff's changes. Set with state `cancelled`. */
  declined?: boolean
  /**
   * A code handoff ended because the agent changed no files, so nothing was
   * written or committed. Set with state `failed`.
   */
  noChanges?: boolean
  /**
   * A code handoff's build check did not run, and `reason` says why.
   * `command` is the check: the verify command passed with the handoff, or
   * `install.verifyCommand` from the folder's statecraft.yaml, run in `cwd`.
   * Without one, `cwd` is the user's folder.
   */
  buildCheckSkipped?: LocalAgentBuildCheckSkip
  /** A code handoff's build check that ran in the agent's copy. */
  buildCheck?: LocalAgentBuildCheckRun
  activities: LocalAgentActivity[]
}

export interface LocalAgentBuildCheckSkip {
  reason: string
  command?: string
  cwd: string
  /**
   * Statecraft could not run the command in the agent's copy without it
   * writing outside the copy. The user runs it after they approve the changes.
   */
  afterApproval?: boolean
}

export interface LocalAgentBuildCheckRun {
  /** True when the command exited with status 0. */
  passed: boolean
  command: string
  /** The folder it ran in, as the user's folder names it. */
  cwd: string
  /** The end of the command's output, when it failed. */
  output?: string
}

export interface LocalAgentWriteBackFile {
  /** Path inside the user's folder. */
  rel: string
  /** The agent added this file. */
  newFile: boolean
  /** The user changed this file, or added one at this path, after the copy was made. */
  conflict: boolean
  bytes: number
}

export interface LocalAgentWriteBack {
  files: LocalAgentWriteBackFile[]
  /** Files the agent changed that Statecraft will not write, with the reason. */
  rejected: { rel: string; reason: string }[]
}

/** On-demand before/after text preview for a single file in a write-back plan. */
export interface LocalAgentWriteBackFileDiff {
  rel: string
  newFile: boolean
  conflict: boolean
  binary: boolean
  truncated: boolean
  before?: string | null
  after?: string | null
  beforeBytes: number
  afterBytes: number
}

/** The answer to a code handoff's approval screen. */
export type LocalAgentWriteBackDecision = 'approve' | 'approve-overwrite' | 'decline'

/** Allow-listed local IDE/editor identifiers matching `daemon/core/src/open_path.rs`. */
export type LocalEditorApp = 'cursor' | 'vscode' | 'zed' | 'windsurf' | 'default'

export interface DetectedEditor {
  id: LocalEditorApp
  label: string
}

/** A project folder on this computer. Mirror of `FoundFolder` in
 * `daemon/core/src/project_import.rs`. */
export interface ProjectFolder {
  path: string
  /** The path from the sync folder, such as `acme/checkout`. */
  folder: string
  name: string
  framework: 'react' | 'vue'
  frames: number
  lastChangedMs: number
  linkedServerId: string | null
  linkedProjectId: string | null
  /** A copy of the folder that `linkedProjectId` uses. */
  isCopy: boolean
  /** Sync may still change it, or remove it if its project was deleted. */
  inUse: boolean
  /** Why it cannot be imported as it is. */
  problem: string | null
}

/** A project folder's content. Mirror of `ImportedProject` in the same file. */
export interface ImportedProject {
  name: string
  goal: string
  description: string
  framework: 'react' | 'vue'
  body: string
  frames: number
  missing: string[]
}
