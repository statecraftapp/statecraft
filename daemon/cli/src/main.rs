//! statecraft — Rust CLI for the local sync daemon + importer.
//!
//! Usage:
//!   statecraft login [--url <deploymentUrl>] [--signup]
//!   statecraft logout
//!   statecraft sync <folder>
//!   statecraft live register --slug <s> --entry <p> --framework <react|vue> --repo-root <p> [--frame <p>] [--workspace <s>]
//!   statecraft workspace     create|list|rename|rm ...
//!   statecraft project       create|list|update|rm ...
//!   statecraft design-system create|list|rename|rm ...
//!   statecraft live list|rm

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

mod mcp_local;
mod pr_review;

use anyhow::{bail, Context, Result};
use clap::{Args, Parser, Subcommand, ValueEnum};

use statecraft_sync_core::auth::{self, StoredAuth};
use statecraft_sync_core::convex_client::{
    AgentImportSource, ComponentEditRow, ConvexHttpClient, DesignSystemImportRun, DesignSystemRow,
    DsImportProposedComponent, JourneyImportRun, OutboundRun, ProjectSummary, SignInFlow,
    WorkspaceSummary,
};
use statecraft_sync_core::live_source::{
    init::{init_live, InitLiveArgs, InstallConfig},
    manage,
    manual_trigger,
    registry,
};
use statecraft_sync_core::session;
use statecraft_sync_core::sync_engine::SyncEngine;
use tracing::{info, warn};

mod browser_login;
mod wait;

#[derive(Parser)]
#[command(name = "statecraft", version, about)]
struct Cli {
    /// Suppress all interactive prompts. Equivalent to setting
    /// `STATECRAFT_NON_INTERACTIVE=1`. When set, any command that would
    /// otherwise prompt (workspace picker, destructive confirm, install
    /// config, login email/password, repo-root / framework on live register)
    /// errors with a message naming the flag you should pass instead.
    /// `dialoguer` is also disabled when stdin is not a TTY, so this flag
    /// is only needed in interactive shells (e.g. ssh sessions where you
    /// want to script the daemon).
    #[arg(long, global = true)]
    non_interactive: bool,
    #[command(subcommand)]
    command: Cmd,
}

/// Global non-interactive switch — set from the `--non-interactive` flag
/// or `STATECRAFT_NON_INTERACTIVE` env var at startup. Read by
/// [`can_prompt`] and the dialoguer call sites.
static NON_INTERACTIVE: AtomicBool = AtomicBool::new(false);

fn set_non_interactive(v: bool) {
    NON_INTERACTIVE.store(v, Ordering::Relaxed);
}

fn is_non_interactive() -> bool {
    if NON_INTERACTIVE.load(Ordering::Relaxed) {
        return true;
    }
    matches!(
        std::env::var("STATECRAFT_NON_INTERACTIVE")
            .ok()
            .as_deref()
            .map(str::trim),
        Some("1") | Some("true") | Some("yes")
    )
}

fn is_tty() -> bool {
    use std::io::IsTerminal;
    std::io::stdin().is_terminal()
}

/// True when we may legitimately call dialoguer (`Input` / `Select` /
/// `Confirm`). Off-TTY or `--non-interactive` → false; callers must
/// instead error with a helpful "pass --foo" message.
fn can_prompt() -> bool {
    !is_non_interactive() && is_tty()
}

#[derive(Subcommand)]
enum Cmd {
    /// Sign in through your browser and store a session locally.
    ///
    /// Opens the Statecraft sign-in page, which covers Google and GitHub as
    /// well as email and password. Pass `--email` to sign in with a password in
    /// the terminal instead, with the password in `STATECRAFT_PASSWORD`. That
    /// is also the automatic path when there is no TTY.
    Login {
        /// A team server's editor URL, such as https://editor.example.com.
        /// Saved for this machine, so `sync`, `live` and the rest use that
        /// server from then on. `statecraft local start` switches back.
        #[arg(long, conflicts_with_all = ["url", "site_url"])]
        server: Option<String>,
        #[arg(long)]
        url: Option<String>,
        /// Sign in with this email + password instead of opening a browser.
        #[arg(long)]
        email: Option<String>,
        /// Create a new account instead of signing in. Password flow only;
        /// the browser page has its own sign-up.
        #[arg(long)]
        signup: bool,
        /// Host serving the sign-in page (or `STATECRAFT_SITE_URL`). Only
        /// needed alongside a `--url` pointing at a non-default deployment;
        /// the page must live on the host that owns that deployment.
        #[arg(long)]
        site_url: Option<String>,
        /// Print the sign-in URL instead of opening a browser. Use this when
        /// the default browser is not the one you are signed in to, or when you
        /// are on a remote host with the callback port forwarded.
        #[arg(long)]
        no_browser: bool,
        /// Fix the local port the browser hands the ticket back on, instead of
        /// letting the OS pick. Pair with `--no-browser` to sign in over SSH:
        /// `ssh -L 8976:127.0.0.1:8976 host`, then open the printed URL in
        /// your own browser.
        #[arg(long)]
        port: Option<u16>,
    },
    /// Serve Statecraft's MCP tools over stdio, or configure local coding agents
    /// (`statecraft mcp install`).
    ///
    /// With no subcommand, runs the stdio JSON-RPC server for Claude Code,
    /// Cursor, Claude Desktop, Codex, or any MCP client. Exposes both project
    /// tools on the active server and local design-system tools for building
    /// and publishing components directly from a checked-out repository.
    Mcp {
        #[command(subcommand)]
        command: Option<McpCmd>,
    },
    /// Sign this machine out, including the desktop app.
    Logout,
    /// Inspect stored credentials: which deployment, which state directory,
    /// and when each session expires. Reads only local files.
    Auth {
        #[command(subcommand)]
        cmd: AuthCmd,
    },
    /// Materialize all accessible projects into <folder> and sync live.
    ///
    /// Only one sync runs per machine; a second is refused. The desktop app
    /// and `statecraft local start` run one for you.
    ///
    /// `statecraft sync status` instead reports on the running sync's
    /// health. A folder literally named `status` needs `sync ./status`.
    #[command(args_conflicts_with_subcommands = true, subcommand_negates_reqs = true)]
    Sync {
        folder: Option<PathBuf>,
        /// Sync for the local stack: sign in as its single user, with the
        /// secret and API URL from STATECRAFT_LOCAL_SIGNIN_SECRET and
        /// STATECRAFT_CONVEX_URL. The folder defaults to ~/Statecraft.
        /// Started by the local stack; not meant to be typed.
        #[arg(long, hide = true)]
        local: bool,
        /// Stop when the process that started this one exits.
        #[arg(long, hide = true)]
        exit_with_parent: bool,
        #[command(subcommand)]
        command: Option<SyncCmd>,
    },
    /// Manage workspaces — create, list, rename, delete. Workspaces are the
    /// top-level container for projects, design systems, and members.
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCmd,
    },
    /// Manage projects — create, list, update, delete. Projects live inside
    /// a workspace and contain states, transitions, snapshots, and comments.
    Project {
        #[command(subcommand)]
        command: ProjectCmd,
    },
    /// Manage design systems — create stubs, list, rename, delete, and build
    /// one from an existing codebase with the import agent (`import`).
    /// `create` is for a DS that targets an npm package, ESM URL or CSS
    /// framework, with no code on the local filesystem; for a working tree you
    /// already know how to build, see `live register`.
    #[command(name = "design-system", alias = "ds")]
    DesignSystem {
        #[command(subcommand)]
        command: DesignSystemCmd,
    },
    /// Edit a design system's components as ordinary projects (issue #164).
    ///
    /// The in-app version pays an agent to read a component's source and
    /// rebuild it as editable variant frames. This one locates the source in
    /// your own checkout, lays down the project folder, and leaves the inlining
    /// to whatever coding agent is already in your terminal. It is free and
    /// creates no run.
    #[command(long_about = "\
Edit a design system's components as ordinary Statecraft projects.

A component project is a normal project — it syncs flat at
`<workspace>/component-<name>/`, opens on the canvas, and hands off like
anything else. What makes it a *pending edit* is that its frames describe a
component whose real source still says something different. Nothing is
committed until a handoff opens a pull request (or, for a folder-imported
design system, writes into your working tree).

WHY THIS IS FREE AND THE APP ISN'T

The expensive part of minting a component project is an agent reading the
source and deciding what the variants are. You already have an agent that can
do that, sitting in this terminal, for nothing. So this verb lays down the
scaffold and gets out of the way: `_component.json` names the component and
the exact file its frames must reconcile with, and your agent writes
the state files (`states/*.jsx`, or `*.vue` for a Vue design system) from there.

Designers pay for a preview because they can't run the repo. You don't need
one — edit the component in the repo and the daemon rebuilds it in about a
second, which is the same thing, immediately. That is why there is no
`preview build` verb here.

EXAMPLES:

  statecraft component list acme/bazaar-ui
  statecraft component edit acme/bazaar-ui Button
  statecraft component edit acme/bazaar-ui Button --source src/ui/Button.tsx
  statecraft component revert acme/bazaar-ui Button
")]
    Component {
        #[command(subcommand)]
        command: ComponentCmd,
    },
    /// Former name of `live register` (issue #247). It keeps working
    /// permanently so existing scripts do too. Hidden from help so the docs
    /// teach one name, and so `import` can mean the agent verb
    /// (`design-system import`) without two commands claiming the same word.
    #[command(hide = true)]
    Import(LiveRegisterArgs),
    /// Inspect or manage the per-machine registry of live design
    /// systems on this machine.
    Live {
        #[command(subcommand)]
        command: LiveCmd,
    },
    /// Publish a live design-system bundle to Statecraft from CI.
    /// One-shot, non-interactive — pairs with `statecraft tokens create` for
    /// the workspace-scoped bearer. First publish into a workspace at this
    /// slug bootstraps the row from the manifest; subsequent publishes
    /// rotate the bundle. The manifest in the repo is the source of truth.
    Publish {
        /// Stable slug of the live design system to publish. If no
        /// row at this slug exists in the token's workspace yet, the first
        /// publish creates one (framework + name taken from the manifest;
        /// rename in the editor later if desired). Optional when `--dry-run`
        /// is set, since dry-run never touches Convex.
        #[arg(long)]
        slug: Option<String>,
        /// Path to the manifest file — usually `<dir-of-entry>/statecraft.yaml`.
        /// The manifest carries the YAML body uploaded to Convex plus the
        /// `build:` block (entry / framework / frame). Must be committed
        /// to the repo.
        #[arg(long)]
        manifest: PathBuf,
        /// Workspace-scoped API token. Required for real publishes. Read
        /// from `--token` or the `STATECRAFT_TOKEN` env var. Create with
        /// `statecraft tokens create`. Ignored when `--dry-run` is set
        /// (dry-run never auths against Convex).
        #[arg(long)]
        token: Option<String>,
        /// Validate the manifest: load it, schema-check it, exit. No install,
        /// no build, no Convex roundtrip, and it takes milliseconds. Use it
        /// during authoring or in a pre-commit hook to check the shape of a
        /// `statecraft.yaml` cheaply.
        ///
        /// The semantics changed in 2026-05. Before that, `--dry-run` did what
        /// `--build-only` does now; the rename separated the cheap shape check
        /// from the expensive build verifier the agent calls in a loop.
        #[arg(long = "dry-run", conflicts_with = "build_only")]
        dry_run: bool,
        /// Build only: run the manifest's build pipeline (install, bundle,
        /// classify errors) but skip slug-resolve, upload, and the Convex
        /// publish mutation. Takes minutes per call. Emits the same structured
        /// JSON status as a real publish, with `buildOnly: true`, so external
        /// runners can gate on the build outcome. This is what `--dry-run` did
        /// before 2026-05. The DS-import worker's `try_build` tool uses it to
        /// verify a proposed config without using Convex storage or adding rows
        /// to the workspace.
        #[arg(long = "build-only", conflicts_with = "dry_run")]
        build_only: bool,
        /// Alternative yaml file for the row's `yaml` field. When set, the CLI
        /// uploads this file's contents to Convex as the row's authoritative
        /// yaml, skipping the strip-CI-only-blocks pass it normally runs on
        /// `--manifest`.
        ///
        /// Unset is the typical CI flow. The CLI takes `--manifest`, strips
        /// every CI-only block (`build`, `install`, `cssEngine`, `pandaConfig`,
        /// `resolveConditions`, and the `tailwind.build:` sub-block, while
        /// `tailwind.render:` survives because it is the editor's concern), so
        /// the row parses cleanly against the editor's `DesignSystemYamlZ`, and
        /// uploads the rest. One `statecraft.yaml` carrying both build config
        /// and editor-facing fields (`scope`, `components`, `fallbackProps`, …)
        /// is the recommended shape.
        ///
        /// Set is the DS-import worker flow. The CLI uploads the file verbatim
        /// with no strip pass, for when the agent renders a separate row YAML
        /// alongside the manifest. Both paths produce the same row schema;
        /// choose based on whether you would rather maintain one file or two.
        #[arg(long = "yaml-for-row")]
        yaml_for_row: Option<PathBuf>,
        /// Convex deployment URL. Defaults to `VITE_CONVEX_URL` env or the
        /// CLI's compiled-in default.
        #[arg(long)]
        url: Option<String>,
        /// Fail the publish if the bundle exports any name not declared
        /// in the manifest's `scope:` block. Default behaviour is to warn
        /// and publish anyway. Use this in CI to catch "added a new
        /// component, forgot to add it to the manifest" PR slips.
        #[arg(long)]
        strict_scope: bool,
        /// Skip dependency install. This is the only build override left on
        /// `publish` (issue #49), because CI commonly runs `npm ci` or
        /// `pnpm install` in a prior step. Everything else (install-cwd,
        /// package-manager, tailwind, cssEngine, aliases, defines, …) comes
        /// from the manifest's `install:` and `build:` blocks; edit the
        /// committed `statecraft.yaml` rather than passing flags.
        #[arg(long)]
        skip_install: bool,
        /// Write the structured JSON result to <path> in addition to stdout
        /// (where it always goes). Useful as a GitHub Actions artifact.
        #[arg(long = "status-file")]
        status_file: Option<PathBuf>,
        /// `--build-only` only: write the built JS bundle to <path> before
        /// exiting (the build normally discards the bytes after measuring
        /// them). The DS-import worker uses this to load the bundle into a
        /// headless render harness and verify components actually mount.
        #[arg(long = "emit-bundle", requires = "build_only")]
        emit_bundle: Option<PathBuf>,
        /// `--build-only` only: write the built CSS bundle to <path>.
        /// Companion to `--emit-bundle`; only written when the build
        /// produced CSS.
        #[arg(long = "emit-css", requires = "build_only")]
        emit_css: Option<PathBuf>,
        /// After a successful publish, clear this design system's pending
        /// component edits (issue #164, decision 11).
        ///
        /// Statecraft does not track pull requests. It represents what
        /// `statecraft.yaml` points at, and publish is the moment that becomes
        /// true, so publish is where an edit that has landed in the repo stops
        /// being pending.
        ///
        /// Two things to know before setting it. It clears all of that system's
        /// edits rather than only the ones this publish contained: edits are
        /// workspace-wide, so a publish triggered by your merged Button change
        /// also clears someone else's in-progress Card edit. And clearing
        /// deletes those component projects outright, including frames, version
        /// history and comments. It is off by default for both reasons; set it
        /// deliberately, in a workflow, once the merge is real.
        ///
        /// Never set it on the desktop daemon's continuous publish, which
        /// republishes on every save.
        #[arg(long = "clear-pending-edits")]
        clear_pending_edits: bool,
        /// The repository the manifest describes. Relative paths in the
        /// manifest resolve against it, and the build runs from it. Defaults to
        /// the manifest's own folder. Use it with a manifest kept outside the
        /// repository, so the build writes no file into it.
        #[arg(long = "repo-root")]
        repo_root: Option<PathBuf>,
        /// The build's scratch folder. It must be inside the repository, or
        /// inside `install.installCwd` when the manifest sets it, because the
        /// build looks up packages from there. Defaults to
        /// `<repo>/.statecraft-ci-build/<slug>`. Install and build logs land in
        /// it.
        #[arg(long = "scratch-dir")]
        scratch_dir: Option<PathBuf>,
        /// Run no command that writes into the repository: no package install,
        /// no workspace build and no CSS-engine codegen. A repository with no
        /// `node_modules` fails with the commands to run in it. Statecraft's
        /// Local mode uses this to build a folder the user chose.
        #[arg(long = "leave-repo-unchanged")]
        leave_repo_unchanged: bool,
        /// The repository is a clone or copy that Statecraft made. Statecraft
        /// records each package install it finishes there, and installs again
        /// when the record is missing, so an install that stopped part way is
        /// not used. Do not pass it for your own folder.
        #[arg(long = "statecraft-clone", conflicts_with = "leave_repo_unchanged")]
        statecraft_clone: bool,
    },
    /// Create, list, and revoke workspace-scoped API tokens used by CI
    /// runners for headless publishing.
    Tokens {
        #[command(subcommand)]
        command: TokensCmd,
    },
    /// Trigger and observe brownfield journey-import runs. The agent itself
    /// runs on the Statecraft server's worker; these verbs are a CLI front end to the
    /// same Convex mutations the editor uses — start a run, list proposed
    /// journeys, pick which to build, send a refinement. Useful for agents that
    /// want to drive imports without going through the browser.
    ///
    /// Reads any git host. A GitHub repo needs the server's GitHub App
    /// installed on its owner, if the server has one, or a GitHub personal
    /// access token connected under Account → Integrations. `--host` reaches GitLab, Gitea, Bitbucket or a
    /// self-hosted server using a credential you have connected under
    /// Account → Integrations (issue #207).
    Journey {
        #[command(subcommand)]
        command: JourneyCmd,
    },
    /// Review the change in this checkout against a base branch, the way the
    /// CI pull request review does. Statecraft lists the user journeys the
    /// change affects and renders each one from this folder. Prints the
    /// result in the same words as the comment CI posts.
    ///
    /// Local mode only. On a team server, pull request reviews start from CI.
    /// When Statecraft has no Anthropic key, your coding agent (Claude Code
    /// or Codex) carries out the review.
    PrReview {
        /// Branch or commit the change is compared with, for example `main`.
        #[arg(long)]
        base: String,
        /// Folder in the checkout. Defaults to the current folder.
        #[arg(long)]
        path: Option<PathBuf>,
        /// The manifest to read `slug:` and `repo:` from. Defaults to
        /// `statecraft.yaml` at the root of the checkout.
        #[arg(long)]
        manifest: Option<PathBuf>,
        /// Repository as `owner/name`. Defaults to the `repo:` block in
        /// statecraft.yaml.
        #[arg(long)]
        repo: Option<String>,
        /// Design system slug. Defaults to `slug:` in statecraft.yaml.
        #[arg(long = "design-system")]
        design_system: Option<String>,
        /// Workspace slug or id.
        #[arg(long, alias = "ws")]
        workspace: Option<String>,
        /// Pull request number, if there is one.
        #[arg(long)]
        pr: Option<u32>,
        /// Extra guidance for the survey, for example "only the checkout journeys".
        #[arg(long)]
        scope: Option<String>,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Defaults to the first one installed.
        #[arg(long)]
        agent: Option<String>,
        /// Seconds to wait for the review. `0` waits until it ends.
        #[arg(long, default_value_t = 1800)]
        timeout: u64,
        /// Print one JSON record instead of Markdown.
        #[arg(long)]
        json: bool,
    },
    /// Publish a Statecraft project as an implementation plan — a GitHub
    /// **issue** (issue #208). An agent reads the project out of its Y.Doc,
    /// clones the target repo read-only for conventions, and opens an issue
    /// with a grounded plan. Server-only. Needs the server's GitHub App
    /// installed on the repo owner, if the server has one, or a GitHub
    /// personal access token connected under Account → Integrations.
    Propose {
        /// Project slug (within --workspace) to read OUT.
        #[arg(long)]
        project: String,
        /// Workspace slug the project lives in.
        #[arg(long, alias = "ws")]
        workspace: String,
        /// Repository, cloned read-only to ground the plan; for --destination
        /// github-issue it's also where the issue is opened. `owner/name` on
        /// github.com, or a path on the host given by --host.
        #[arg(long)]
        repo: String,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Requires a credential for that host, connected under
        /// Account → Integrations. With --host, --repo is a path on that host
        /// and may be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Optional branch / ref to clone for context. Defaults to the repo's
        /// default branch.
        #[arg(long)]
        base: Option<String>,
        /// Export unit: `project` (whole project) or `state` (one state).
        #[arg(long, default_value = "project")]
        unit: String,
        /// State id — required when --unit state.
        #[arg(long)]
        state: Option<String>,
        /// Where the plan lands: `github-issue` (open/update an issue),
        /// `markdown` (a copyable/downloadable plan for any tool), `linear`
        /// (needs --team) or `notion` (needs --parent).
        #[arg(long, default_value = "github-issue")]
        destination: String,
        /// Linear team id — required with, and only valid for,
        /// `--destination linear`.
        #[arg(long)]
        team: Option<String>,
        /// Notion parent page/database id — required with, and only valid for,
        /// `--destination notion`.
        #[arg(long)]
        parent: Option<String>,
        /// Optional context for the agent about what this handoff is, for
        /// example "these frames update the existing OrderCard rather than
        /// adding a new page". Max 4000 chars.
        #[arg(long)]
        message: Option<String>,
        /// With --wait, write the produced plan Markdown to this file when the
        /// run reaches a terminal state. Works for either destination.
        #[arg(long)]
        out: Option<String>,
        /// Block until the run reaches a terminal state (idle / done / failed).
        #[arg(long)]
        wait: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
        /// Emit a single JSON record at terminal state instead of phase lines.
        #[arg(long)]
        json: bool,
    },
    /// Export a Statecraft project to a real repo as a change request: a pull
    /// request on GitHub, a merge request on GitLab (issues #186, #207). An
    /// agent writes production code matching the repo's conventions, runs the
    /// repo's declared verify command (see --verify-cmd), and opens the request. It
    /// only ever opens a request and never touches the base branch.
    ///
    /// Server-only. On github.com it needs the server's GitHub App installed
    /// with write access, if the server has one, or a GitHub personal access
    /// token with write access, connected under Account → Integrations. With --host it requires a credential for
    /// that host, connected under Account → Integrations. Hosts other than
    /// GitHub and GitLab are refused when the run is created, because cloning
    /// is host-agnostic but opening a change request needs that host's REST API
    /// and there is no generic one.
    Export {
        /// Project slug (within --workspace) to export.
        #[arg(long)]
        project: String,
        /// Workspace slug the project lives in.
        #[arg(long, alias = "ws")]
        workspace: String,
        /// Repository. `owner/name` on github.com; with --host, a path on that
        /// host (nested groups allowed).
        #[arg(long)]
        repo: String,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Requires a credential for that host, connected under
        /// Account → Integrations. With --host, the repo argument is a path on
        /// that host and may be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Base branch the change request targets. Defaults to `main`.
        #[arg(long, default_value = "main")]
        base: String,
        /// Export unit: `feature` (assemble all states into a route) or
        /// `single` (one state as one component file).
        #[arg(long, default_value = "feature")]
        unit: String,
        /// State id — required when --unit single.
        #[arg(long)]
        state: Option<String>,
        /// Command that checks the change, for example "pnpm run typecheck".
        /// When omitted, the run uses `install.verifyCommand` from the repo's
        /// statecraft.yaml. If neither is set, the change is not checked.
        /// Statecraft never picks a command from package.json script names.
        #[arg(long)]
        verify_cmd: Option<String>,
        /// Allow the agent to edit package.json / lockfiles (off by default).
        #[arg(long)]
        allow_dependency_changes: bool,
        /// Optional context for the agent about what this handoff is, for
        /// example "these frames update the existing OrderCard rather than
        /// adding a new page". Max 4000 chars.
        #[arg(long)]
        message: Option<String>,
        /// Block until the run reaches a terminal state (idle / done / failed).
        #[arg(long)]
        wait: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
        /// Emit a single JSON record at terminal state instead of phase lines.
        #[arg(long)]
        json: bool,
    },
    /// Get or set per-machine settings. Currently the only key is
    /// `sync-folder`: the folder where sync (the desktop app,
    /// `statecraft local start` or `statecraft sync`) writes projects. The
    /// desktop app sets the same value in App settings.
    Config {
        #[command(subcommand)]
        command: ConfigCmd,
    },
    /// Run Statecraft on this machine: database, agent worker and editor,
    /// with no account. Needs Node.js 22 or later.
    ///
    /// `local start` points this machine (the CLI and the desktop app) at the
    /// local deployment and signs you in. `statecraft login --server <url>`
    /// points it at a team server instead.
    Local {
        #[command(subcommand)]
        command: LocalCmd,
    },
}

#[derive(Subcommand)]
enum McpCmd {
    /// Inspect which local coding agents (Claude Code, Cursor, Claude Desktop,
    /// Codex) have `statecraft mcp` configured.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Configure `statecraft mcp` in local coding agent config files
    /// non-destructively. When `--client` is omitted, configures every
    /// detected coding agent on this machine.
    Install {
        /// Specific client id: `claude-code`, `cursor`, `claude-desktop`, or `codex`.
        #[arg(long)]
        client: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum LocalCmd {
    /// Start Statecraft locally and open the editor. Runs until you press
    /// Ctrl-C. If it is already running, prints its address and exits.
    Start {
        /// Directory built by `npm run build:local`. Found automatically in
        /// the desktop app and from the root of a source checkout.
        #[arg(long)]
        bundle: Option<PathBuf>,
        /// Do not open the editor in a browser.
        #[arg(long)]
        no_open: bool,
        /// Editor port (default 6310). The canvas uses the next port.
        #[arg(long)]
        port: Option<u16>,
    },
    /// Stop the local Statecraft started by `local start` or the desktop app.
    Stop,
    /// Say whether local Statecraft is running, and where.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Serve a folder to one import run's worker through the relay, as the
    /// local user, until the worker is done with it. Started by the local
    /// stack when the editor starts a folder import in a browser; reads the
    /// sign-in secret and API URL from STATECRAFT_LOCAL_SIGNIN_SECRET and
    /// STATECRAFT_CONVEX_URL. Not meant to be typed: the import verbs take
    /// `--folder` and serve it themselves.
    #[command(hide = true)]
    ServeFolder {
        #[arg(long, required_unless_present = "check")]
        run: Option<String>,
        #[arg(
            long,
            value_parser = ["journey", "designSystem", "componentImport", "designSystemPreview"],
            required_unless_present = "check"
        )]
        kind: Option<String>,
        #[arg(long)]
        folder: PathBuf,
        /// Only check the folder could be served: print its canonical path,
        /// or fail with the reason it cannot. Signs nothing in.
        #[arg(long)]
        check: bool,
        /// Stop when the process that started this one exits.
        #[arg(long)]
        exit_with_parent: bool,
    },
    /// Bind a folder-imported design system to its local folder in
    /// `folder-sources.json`, for browser component editing and local handoff.
    #[command(hide = true)]
    BindFolder {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        design_system: String,
        #[arg(long)]
        folder: PathBuf,
        #[arg(long)]
        manifest_path: Option<String>,
    },
    /// Print the JSON binding for a design system from `folder-sources.json`,
    /// or `null` when unbound or stale.
    #[command(hide = true)]
    ResolveFolder {
        #[arg(long)]
        design_system: String,
    },
    /// Serve a folder in apply mode for a browser handoff run, confirming the
    /// planned file list over stdio before anything is written.
    #[command(hide = true)]
    ApplyFolder {
        #[arg(long)]
        run: String,
        #[arg(long)]
        folder: PathBuf,
        #[arg(long)]
        exit_with_parent: bool,
    },
    /// Print JSON status of the local sync daemon and sync folder for browser
    /// local mode (`Account → Local settings`).
    #[command(hide = true)]
    MachineStatus,
    /// Persist a new local sync folder and signal a running sync daemon to
    /// adopt it, printing the updated machine-status JSON.
    #[command(hide = true)]
    SetSyncFolder {
        #[arg(long)]
        folder: PathBuf,
    },
    /// List the project folders in the sync folder, as JSON.
    #[command(hide = true)]
    ProjectFolders,
    /// Read a project folder for import, as JSON.
    #[command(hide = true)]
    ReadProjectFolder {
        #[arg(long)]
        folder: PathBuf,
    },
    /// Record that a project folder was imported, so it is not offered again.
    #[command(hide = true)]
    ProjectFolderImported {
        #[arg(long)]
        folder: PathBuf,
    },
    /// Signal a running local sync daemon to reconcile now, printing the
    /// updated machine-status JSON.
    #[command(hide = true)]
    SyncNow,
    /// List live design systems on this machine as JSON (`Vec<LiveDsRow>`),
    /// for browser local mode's "On this computer" shelf.
    #[command(hide = true)]
    LiveList,
    /// Register an existing `statecraft.yaml` as a live design system
    /// in browser local mode, authenticating as the single local user.
    #[command(hide = true)]
    LiveRegister {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        slug: String,
        #[arg(long)]
        repo_root: PathBuf,
        #[arg(long)]
        manifest_path: String,
    },
    /// Trigger a live rebuild of a registered live design system by
    /// touching its manifest entry.
    #[command(hide = true)]
    LiveBuild {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        slug: String,
    },
    /// Unregister a live design system on this machine without deleting
    /// the workspace row.
    #[command(hide = true)]
    LiveUnregister {
        #[arg(long)]
        workspace: String,
        #[arg(long)]
        slug: String,
    },
    /// Run a command a build offered, such as the folder's install command,
    /// after checking it was built from what the repo declares. Prints
    /// `out <line>` for each line of output, then `done ok` or `done failed`.
    /// Starts a rebuild when it succeeds. For `/local/machine/setup-command/*`.
    ///
    /// Takes either `--workspace` and `--slug` for a registered design
    /// system, or `--manifest` and `--repo-root` for a folder import that is
    /// not registered yet. An import is not rebuilt: the user publishes again.
    #[command(hide = true)]
    RunSetupCommand {
        #[arg(long, requires = "slug", conflicts_with_all = ["manifest", "repo_root"])]
        workspace: Option<String>,
        #[arg(long, requires = "workspace")]
        slug: Option<String>,
        #[arg(long, requires = "repo_root")]
        manifest: Option<PathBuf>,
        #[arg(long, requires = "manifest")]
        repo_root: Option<PathBuf>,
        #[arg(long = "command")]
        run: String,
        #[arg(long)]
        cwd: PathBuf,
    },
    /// Print, as JSON, whether `gh` (`--host github`) or `glab`
    /// (`--host gitlab`) is installed and signed in, for
    /// `/local/machine/change-request-cli`.
    #[command(hide = true)]
    ChangeRequestCli {
        #[arg(long)]
        host: String,
    },
    /// Print the `slug:` declared in a statecraft.yaml as `{"slug": ...}`,
    /// with `null` when it has none. For `/local/machine/manifest-slug`, which
    /// fills the connect dialog's name field.
    #[command(hide = true)]
    ManifestSlug {
        #[arg(long)]
        manifest: PathBuf,
    },
    /// Verify a filesystem path lies inside the configured sync folder or a
    /// registered local repository before `/local/open-path` reveals it.
    #[command(hide = true)]
    CheckOpenPath {
        #[arg(long)]
        path: PathBuf,
    },
    /// Run a local coding agent (`claude-code`, `codex`, `cursor`, `claude-desktop`)
    /// in-app on a chosen repository folder, streaming `snapshot {json}` lines
    /// on stdout for `/local/machine/agent-import/*`. A code handoff to a
    /// local folder lists its changes in the snapshot's `writeBack` and waits
    /// for `approve`, `approve-overwrite` or `decline` on stdin. Closing stdin
    /// declines.
    #[command(hide = true)]
    RunAgent {
        #[arg(long)]
        run_id: Option<String>,
        #[arg(long)]
        client: String,
        #[arg(long)]
        folder: Option<PathBuf>,
        #[arg(long)]
        workspace: Option<String>,
        #[arg(long)]
        task_json: Option<String>,
    },
}

#[derive(Subcommand)]
enum JourneyCmd {
    /// Start a targeted journey-import run: name a specific journey and the
    /// agent extracts it directly without going through survey mode. Lands
    /// in `idle` (refinement-ready) on success.
    #[command(long_about = "\
Start a targeted journey-import run. An agent reads the codebase and
rebuilds one named user flow as a project on the canvas, expressed in your
design system.

SOURCES

  <REPO>            `owner/name` on github.com; with --host, a path on that
                    host (nested groups allowed, credential required).

  --folder <path>   A checkout on this machine. This process serves the files
                    to the agent itself, so no git host and no GitHub grant is
                    involved and the path never leaves your machine — but the
                    command must stay running for the whole import, so pass
                    --wait with it. Private repos work here with no access
                    grant at all.

`journey survey` has no --folder arm: `journey pick` spawns a child build run
per journey, and each of those needs the folder served, which means holding
the serve across a decision you have not made yet.

NOT THE ONLY WAY TO GET A PROJECT

  journey import   You want a flow reconstructed from code you have not read.
                   Uses your Anthropic key and takes minutes.

  project create   You are going to author the frames yourself. Free and
                   instant: `statecraft project create --workspace <ws>
                   --name \"<name>\" --design-system <ds>`, then write state
                   files into the sync folder. No clone, no agent.

EXAMPLES:

  statecraft journey import acme/app --workspace acme --design-system acme-ui \\
    --journey \"Custom domain setup\" --summary \"...\" --wait
  statecraft journey import --folder . --workspace acme --design-system acme-ui \\
    --journey \"Custom domain setup\" --summary \"...\" --wait
")]
    Import {
        /// Repository. `owner/name` on github.com; with --host, a path on that
        /// host (nested groups allowed). Omit when using --folder.
        repo: Option<String>,
        /// A checkout on this machine to read instead of a repository. This
        /// command serves its files to the agent for the whole run, so keep the
        /// terminal open and pass --wait. Only a display label reaches
        /// Statecraft — never the path.
        #[arg(long, conflicts_with_all = ["repo", "host", "ref"])]
        folder: Option<PathBuf>,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Requires a credential for that host, connected under
        /// Account → Integrations. With --host, the repo argument is a path on
        /// that host and may be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Workspace slug to mint the resulting project in.
        #[arg(long, alias = "ws")]
        workspace: String,
        /// Design-system slug to ground the agent's JSX/template in.
        #[arg(long, alias = "ds")]
        design_system: String,
        /// Short journey name (e.g. "Custom domain setup").
        #[arg(long)]
        journey: String,
        /// One- to four-sentence description of the user flow.
        #[arg(long)]
        summary: String,
        /// Optional branch / ref / SHA. Defaults to the repo's default branch.
        #[arg(long)]
        r#ref: Option<String>,
        /// Block until the run reaches a terminal state (idle / done /
        /// failed). Adaptive polling cadence.
        #[arg(long)]
        wait: bool,
        /// Emit a single JSON record at terminal state instead of
        /// streaming phase lines on stderr.
        #[arg(long)]
        json: bool,
    },
    /// Start a survey-mode run: the agent enumerates candidate journeys in
    /// the repo and lands in `awaiting_pick`. Use `journey pick` to spawn
    /// child builds for the journeys you want.
    Survey {
        /// Repository. `owner/name` on github.com; with --host, a path on that
        /// host (nested groups allowed).
        repo: String,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Requires a credential for that host, connected under
        /// Account → Integrations. With --host, the repo argument is a path on
        /// that host and may be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        #[arg(long, alias = "ws")]
        workspace: String,
        #[arg(long, alias = "ds")]
        design_system: String,
        #[arg(long)]
        r#ref: Option<String>,
        /// Block until the run reaches `awaiting_pick` or a terminal state.
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
    },
    /// Pick journeys from a finished survey. Each pick spawns a child build
    /// run that runs in parallel on the worker.
    Pick {
        /// Survey parent run id (from `journey survey` output).
        parent_run_id: String,
        /// Journey ids to pick (from the survey row's `journeys[]`).
        #[arg(required = true)]
        journey_ids: Vec<String>,
        #[arg(long)]
        json: bool,
    },
    /// Submit a refinement to a previously-built run. The run must be in
    /// `idle` (a prior build completed). Worker re-claims on its next poll.
    Refine {
        run_id: String,
        /// Refinement instruction in plain English.
        text: String,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
    },
    /// Print a run's status. With `--wait`, blocks until terminal state.
    Status {
        run_id: String,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
}

#[derive(Subcommand)]
enum LiveCmd {
    /// Register a local design-system repo for continuous publishing. The
    /// daemon rebuilds and publishes on every save so collaborators can use
    /// the components in the canvas without your repo or daemon running.
    #[command(long_about = "\
Register a live design system in the current repo so the daemon
continuously rebuilds and publishes on every file change.

Run from inside the repo containing your component library. The CLI writes
nothing into the repo. It records the repo and its statecraft.yaml in the
per-machine registry the daemon reads:

  <state-dir>/live-sources.json

…and registers the design system on the server with no bundle pointer yet.
The first time sync runs (the desktop app, `statecraft local start`, or
`statecraft sync <folder>`)
it bundles your entry, uploads it to Statecraft, and the canvas can render.
From then on, every save triggers a rebuild.

EXAMPLES:
  # Minimal — React components, repo root is the cwd
  statecraft live register \\
      --framework react \\
      --repo-root . \\
      --slug acme-ui --entry ./src/index.ts

  # With a provider wrapper for theme + query client + route mocks
  statecraft live register \\
      --framework react \\
      --repo-root . \\
      --slug acme-ui \\
      --entry ./src/index.ts \\
      --frame ./src/frame.tsx

  # Pin the workspace explicitly (otherwise interactive picker)
  statecraft live register \\
      --framework react --repo-root . \\
      --slug acme-ui --entry ./src/index.ts --workspace acme

  # Vue 3 component library — the daemon picks @vitejs/plugin-vue and
  # externalises `vue` instead of `react`. Entry can be a .ts barrel that
  # imports + re-exports SFCs, or a .vue file directly. Frame can be a
  # .vue SFC whose <slot/> wraps every state.
  statecraft live register \\
      --framework vue \\
      --repo-root . \\
      --slug acme-vue \\
      --entry ./src/components/index.ts \\
      --frame ./src/frame.vue \\
      --workspace acme
")]
    Register(LiveRegisterArgs),
    /// List every live design system registered on this machine.
    List,
    /// Nudge a rebuild of a live design system without modifying any
    /// source. Bumps the mtime of the registered entry file so the running
    /// daemon's watcher fires a build within ~150ms. Useful when the first-build
    /// auto-trigger did not fire, which is rare; when you have edited YAML or
    /// scope and want to force a republish; or from coding agents that do not
    /// want to write to source. A no-op if the daemon is not running, though the
    /// daemon's resume-on-startup mtime walk picks it up on the next start.
    Build {
        /// Slug to rebuild.
        #[arg(long)]
        slug: String,
        /// Restrict the lookup to this workspace (id or slug). Required
        /// when the same slug is registered against multiple workspaces
        /// from this machine.
        #[arg(long)]
        workspace: Option<String>,
        /// Block until the rebuild reaches a terminal state. Without this flag
        /// the CLI exits as soon as the entry-file mtime is bumped, and the
        /// running daemon picks up the change ~150ms later and builds
        /// asynchronously. Same exit codes as `import --wait`: 0 = ok,
        /// 1 = failed, 4 = foreign publish observed, 124 = timeout.
        #[arg(long)]
        wait: bool,
        /// Wall-clock timeout in seconds for `--wait`. `0` = forever.
        ///
        /// Also governs how long to wait for the daemon to *start* the build.
        /// Without this flag that's 60 seconds, which is short for a daemon
        /// that has just launched and is still materialising projects.
        /// Defaults to 900 (15 min).
        #[arg(long)]
        timeout: Option<u64>,
        /// Emit a single JSON record on stdout instead of streaming
        /// phase transitions to stderr. Pairs with `--wait`.
        #[arg(long)]
        json: bool,
    },
    /// Query the build status of a live design system. With `--wait`,
    /// block until the daemon's next build reaches a terminal state. The polling
    /// target is the `lastBuild` Convex column the daemon writes at each phase
    /// boundary, so the wait works even when the daemon is on a different
    /// machine from the CLI, such as in CI. Exit codes: 0 = ok, 1 = failed,
    /// 3 = slug not found, 4 = foreign publish (someone else published while we
    /// waited, so the local daemon may not have rebuilt), 124 = timeout.
    Status {
        /// Slug to query.
        #[arg(long)]
        slug: String,
        /// Workspace to scope the lookup to (id or slug). Required when
        /// the slug isn't unique across workspaces this user can see —
        /// the CLI falls back to the per-machine registry for
        /// disambiguation.
        #[arg(long)]
        workspace: Option<String>,
        /// Block until the row reaches a terminal state. Without this
        /// flag, the CLI prints the current snapshot once and exits
        /// (exit 0 if the row exists, 3 if not — `lastBuild.status`
        /// determines whether the snapshot is ok / failed / building).
        #[arg(long)]
        wait: bool,
        /// Wall-clock timeout in seconds for `--wait`. `0` = forever.
        ///
        /// Also governs how long to wait for the daemon to *start* the build.
        /// Without this flag that's 60 seconds, which is short for a daemon
        /// that has just launched and is still materialising projects.
        /// Defaults to 900 (15 min).
        #[arg(long)]
        timeout: Option<u64>,
        /// Emit a single JSON record on stdout instead of human-readable
        /// output. Useful for agents.
        #[arg(long)]
        json: bool,
    },
    /// Deregister a live design system from the local registry.
    /// Changes nothing in the repo. Does NOT delete the design system from the server — that's
    /// reserved for the editor UI so a stray CLI run can't drop a
    /// teammate's work. Re-run `live register` to re-register.
    Rm {
        /// Slug to deregister.
        #[arg(long)]
        slug: String,
        /// Restrict the lookup to this workspace (id or slug). Useful when
        /// the same slug is registered against two different workspaces
        /// from this machine.
        #[arg(long)]
        workspace: Option<String>,
    },
}

#[derive(Subcommand)]
enum SyncCmd {
    /// Report whether sync on this machine is healthy.
    ///
    /// Covers sync started by the desktop app, `statecraft local start` or
    /// `statecraft sync`. Without using the network, it reports whether sync
    /// is running, whether it is watching the folder you are editing, and
    /// whether file watching has stopped. A stopped watcher is otherwise
    /// invisible, because the sync status still reads "Synced".
    Status {
        /// Emit JSON instead of a table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum AuthCmd {
    /// Show which credentials this machine holds and when they expire.
    ///
    /// Answers, without touching the network, the questions that turn a
    /// five-minute auth problem into an afternoon: *which* deployment am I
    /// pointed at, *which* state directory am I reading, and is the session
    /// actually stale or is something else wrong.
    Status {
        /// Emit JSON instead of a table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum TokensCmd {
    /// Create a new workspace-scoped API token. The plaintext value is
    /// printed exactly once — copy it into your CI's secret store now,
    /// it can't be retrieved later. Server stores only `sha256(token)`.
    Create {
        /// Target workspace — slug or id. The token is scoped to this
        /// workspace only.
        #[arg(long)]
        workspace: String,
        /// Human-readable label for the token. Shown in `tokens list`.
        /// Examples: "ci-production", "release-pipeline", "design-system-rebuild".
        #[arg(long)]
        name: String,
        /// What this token is allowed to do. Repeat to grant multiple
        /// scopes (e.g. `--scope bundle:publish --scope pr-review:run`).
        /// Defaults to `bundle:publish` for back-compat with pre-PR-review
        /// CI scripts. Allowed values:
        ///   - `bundle:publish` — publish kind:live design-system bundles
        ///     from CI (`statecraft publish`).
        ///   - `pr-review:run`  — let the PR-review GitHub Action queue
        ///     visual-preview runs for pull requests.
        #[arg(long = "scope", value_parser = ["bundle:publish", "pr-review:run"])]
        scope: Vec<String>,
    },
    /// List active and revoked tokens for a workspace. Token plaintext is
    /// never displayed — only metadata.
    #[command(alias = "ls")]
    List {
        /// Workspace ref — slug or id.
        #[arg(long)]
        workspace: String,
    },
    /// Revoke a token. Subsequent `publish` calls with that token fail
    /// with "Token not recognized or revoked".
    Revoke {
        /// Workspace ref — slug or id.
        #[arg(long)]
        workspace: String,
        /// Token to revoke — name (from `tokens list`) or Convex id.
        token: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum ConfigCmd {
    /// Print the value of a setting. Exits 1 if the key is recognized but
    /// unset (so scripts can `if statecraft config get sync-folder; then`),
    /// 2 if the key is unknown.
    Get {
        /// Setting name. Today only `sync-folder` is supported.
        key: String,
    },
    /// Set a setting to a value. For `sync-folder`, the path is canonicalized
    /// and created on disk if it doesn't exist (matching `statecraft sync`).
    Set {
        /// Setting name.
        key: String,
        /// New value.
        value: String,
    },
    /// Remove a setting. Idempotent — unsetting an already-unset key succeeds.
    Unset {
        /// Setting name.
        key: String,
    },
    /// Print every known setting, one `key = value` per line. Keys that
    /// aren't currently set render as `key = (not set)`.
    List,
}

#[derive(Subcommand)]
enum WorkspaceCmd {
    /// Create a new workspace. The slug is derived from the name; the caller
    /// becomes its owner.
    Create {
        /// Display name for the workspace. The slug is derived automatically
        /// (lower-case, hyphens). Required.
        #[arg(long)]
        name: String,
    },
    /// List workspaces you belong to.
    #[command(alias = "ls")]
    List,
    /// Rename a workspace. Slug stays unless the new name is materially
    /// different from the existing slug — matches the editor's behaviour.
    /// Owner-only.
    Rename {
        /// Workspace ref — slug or id.
        workspace: String,
        /// New display name.
        #[arg(long)]
        name: String,
    },
    /// Delete a workspace and everything inside it (projects, design
    /// systems, snapshots, comments, presence). Owner-only. Asks for
    /// confirmation unless `--yes` is given.
    #[command(alias = "delete")]
    Rm {
        /// Workspace ref — slug or id.
        workspace: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
enum ProjectCmd {
    /// Create a new project inside a workspace. The project starts with
    /// one empty `Initial State` frame, ready for an agent or designer to
    /// fill in.
    Create {
        /// Target workspace — slug or id. Required.
        #[arg(long)]
        workspace: String,
        /// Display name for the project. Slug is derived automatically.
        #[arg(long)]
        name: String,
        /// Design system to bind the project to — slug (within the
        /// workspace) or id. Required: every state's JSX is rendered
        /// inside this DS's iframe so it has to be set up beforehand. Use
        /// `statecraft design-system import …` (agent) or `statecraft live
        /// register …` (you already know the build config) to add one.
        #[arg(long = "design-system")]
        design_system: String,
        /// Free-text goal — what is this project for? Optional, defaults to
        /// empty.
        #[arg(long, default_value = "")]
        goal: String,
        /// Free-text description — what should the project not do, what
        /// must it preserve? Optional, defaults to empty.
        #[arg(long, default_value = "")]
        description: String,
        /// Authoring framework — `react` or `vue`. Optional: if omitted,
        /// the project inherits the framework of `--design-system`. That is
        /// the only workable default, since a Vue project can only bind to a
        /// Vue design system and vice versa. Passing the flag with a value that
        /// conflicts with the design system's framework is an error, because
        /// the canvas iframe runtime is framework-specific and the bind would
        /// produce a broken project. Pass it only in scripts that want to fail
        /// loudly if the design system is misconfigured.
        #[arg(long, value_parser = ["react", "vue"])]
        framework: Option<String>,
    },
    /// Import a project folder as a new project. Brings its frames,
    /// transitions, sticky notes and comments. The folder does not change.
    Import {
        /// The project folder: the one with `project.json` in it.
        folder: PathBuf,
        /// Workspace slug or id.
        #[arg(long)]
        workspace: String,
        /// Design system slug or id. It must use the project's framework.
        #[arg(long = "design-system")]
        design_system: String,
        /// Name for the new project. Defaults to the name in the folder.
        #[arg(long)]
        name: Option<String>,
    },
    /// List projects. Without `--workspace`, lists every project you can
    /// access across all your workspaces.
    #[command(alias = "ls")]
    List {
        /// Restrict the listing to a single workspace (slug or id).
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Update a project's metadata. Any combination of `--name`, `--goal`,
    /// `--description`, `--design-system` can be passed; omitted fields are
    /// left untouched. The project body (states + transitions) is never
    /// modified by this command.
    Update {
        /// Project ref — `<workspace-slug>/<project-slug>` or id.
        project: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        goal: Option<String>,
        #[arg(long)]
        description: Option<String>,
        #[arg(long = "design-system")]
        design_system: Option<String>,
    },
    /// Move a project to Trash. You can restore it. Asks for confirmation
    /// unless `--yes` is given.
    #[command(alias = "delete")]
    Rm {
        /// Project ref — `<workspace-slug>/<project-slug>` or id.
        project: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
    /// List the projects in Trash.
    Trash {
        /// Show 1 workspace. Slug or id.
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Restore a project from Trash.
    Restore {
        /// Project id, from `statecraft project trash`.
        id: String,
    },
    /// Query per-state render status — daemon Layer 1 parse + DS-scope
    /// errors, plus any Layer 2 runtime errors a browser surfaced. With
    /// `--wait`, block until at least one state-row has been observed
    /// and report clean / failed. Exit codes mirror `live status`:
    /// 0 = clean, 1 = at least one state has an error, 3 = project not
    /// found, 124 = timeout.
    ///
    /// `--wait` waits for a FRESH report, so on a project nobody is editing it
    /// times out with nothing wrong. The same static check is in
    /// `<project>/_status.md`, written after every save. For "does it actually
    /// mount?" with no browser, use `project check`.
    Status {
        /// Project ref — `<workspace-slug>/<project-slug>` or id.
        project: String,
        /// Restrict the wait/snapshot to a single state by its slug
        /// (the `_order.json` slug, not the display name). Without
        /// this, the verb reports the first failing state across the
        /// project (or "clean" if all states pass).
        #[arg(long)]
        state: Option<String>,
        /// Block until the project's state-render status reaches a
        /// stable verdict. Without this, the CLI prints the current
        /// snapshot once and exits.
        #[arg(long)]
        wait: bool,
        /// Wall-clock timeout in seconds for `--wait`. `0` = forever.
        ///
        /// Also governs how long to wait for the daemon to *start* the build.
        /// Without this flag that's 60 seconds, which is short for a daemon
        /// that has just launched and is still materialising projects.
        /// Defaults to 900 (15 min).
        #[arg(long)]
        timeout: Option<u64>,
        /// Emit a single JSON record on stdout instead of human output.
        #[arg(long)]
        json: bool,
    },
    /// Render every state against the design system's locally built bundle
    /// and report the ones that throw (issue #285).
    ///
    /// Answers the question `project status` structurally cannot: a state can
    /// parse, resolve every component name, and still throw the moment it
    /// mounts — for want of a context provider, most often. The static check
    /// sees nothing wrong and the runtime check needs a human with the canvas
    /// open in a browser, so for an agent there was no signal at all.
    ///
    /// Runs locally in Node, with a stand-in for the browser, no network and
    /// no canvas. It catches anything that throws while rendering. It cannot
    /// see effects, layout, a component that quietly renders the wrong thing
    /// without throwing, or a bundle that a browser cannot load, such as one
    /// that imports a Node built-in module like `node:http`. The output says
    /// so each time.
    ///
    /// Needs the design system built on this machine — the bundle's chunks are
    /// read from disk beside it. Run `statecraft live build --wait` first if
    /// the check reports it cannot find one.
    ///
    /// Exit codes: 0 = every state rendered, 1 = at least one did not,
    /// 2 = the check could not run (reason on stderr), 3 = project not found.
    Check {
        /// Project ref — `<workspace-slug>/<project-slug>` or id.
        project: String,
        /// Emit a single JSON record on stdout instead of human output.
        #[arg(long)]
        json: bool,
    },
    /// Force-push this project's local sync-folder state up to the server.
    /// Use when `_status.md` reports **Sync degraded**, or after a daemon
    /// crash, to recover local edits that never reached the server (e.g. a
    /// large burst of state changes whose combined update exceeded the
    /// per-write size limit). Idempotent and safe to re-run: it hydrates a
    /// one-shot engine from the server, reconciles your newer local files on
    /// top (local wins), then appends the full doc state as one update.
    /// Works whether or not sync is running.
    Resync {
        /// Project ref — `<workspace-slug>/<project-slug>` or id.
        project: String,
        /// Emit a single JSON record on stdout instead of human output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum DesignSystemCmd {
    /// Create a new design system in a workspace. Pick one of four starter
    /// templates with `--from` and supply the per-template flags. The editor
    /// has no equivalent form, so this is the only from-scratch path; refine
    /// the YAML in the editor or the sync folder afterwards.
    #[command(long_about = "\
Create a new design system in a workspace. Use this when you want a DS
that points at an npm package or a CSS framework on the web. Neither
needs code on the local filesystem.

For a real component library: `statecraft live register` compiles a
checkout you can already build, and `statecraft design-system import`
hands one to an agent to work out.

STARTER TEMPLATES (--from):

  none   Empty stub — no runtime module. Native HTML tags only.
         Required: --name
         (Default if --from is omitted.)

  npm    Pulls components from an npm-published library through esm.sh.
         Required: --name, --package, --version
         Examples:
           --from npm --package react-bootstrap --version 2.10.0
           --from npm --package '@mui/material' --version '^5.15.0'

  css    CSS-only framework (Bootstrap, Bulma, custom kit). The
         resolver synthesises a tiny wrapper per component you list,
         each rendering its mapped HTML tag with the right class names.
         The wrapper is React or Vue depending on --framework.
         Required: --name, --stylesheet
         Optional, repeatable: --component <PascalName>
         Example:
           --from css --stylesheet https://cdn.example.com/kit.css \\
               --component Button --component Card

EXAMPLES:

  # Empty stub for tokens-and-snippets-only design systems (React)
  statecraft design-system create --workspace acme \\
      --framework react --name 'Acme Tokens'

  # React Bootstrap pulled through esm.sh
  statecraft design-system create --workspace acme \\
      --from npm --framework react --name 'React Bootstrap' \\
      --package react-bootstrap --version 2.10.0

  # Vue: pull components from a Vue 3 npm package
  statecraft design-system create --workspace acme \\
      --from npm --framework vue --name 'Hoppscotch UI' \\
      --package '@hoppscotch/ui' --version '0.2.5'

  # Bootstrap CSS with a couple of named components (React project)
  statecraft design-system create --workspace acme \\
      --from css --framework react --name Bootstrap \\
      --stylesheet https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css \\
      --component Button --component Card --component Alert
")]
    Create {
        /// Target workspace — slug or id. Required.
        #[arg(long)]
        workspace: String,
        /// Display name for the design system. Slug is derived
        /// automatically.
        #[arg(long)]
        name: String,
        /// Authoring framework — `react` or `vue`. Stamped onto the
        /// design system's `framework` field server-side; Vue projects
        /// can only bind to Vue design systems and vice versa, so pick the
        /// one matching the components your YAML will reference.
        /// Required — when omitted on a TTY you'll be prompted; off-TTY
        /// this errors rather than silently defaulting to `react`.
        #[arg(long, value_parser = ["react", "vue"])]
        framework: Option<String>,
        /// Starter template. Defaults to `none`.
        #[arg(long, value_enum, default_value_t = DsTemplateArg::None)]
        from: DsTemplateArg,
        /// npm package name (required for `--from npm`). Quote scoped
        /// names: `--package '@mui/material'`.
        #[arg(long)]
        package: Option<String>,
        /// npm version (required for `--from npm`). Anything esm.sh
        /// accepts works (`5.15.0`, `^5.15.0`, `latest`).
        #[arg(long)]
        version: Option<String>,
        /// Stylesheet URL for `--from css` (required).
        #[arg(long)]
        stylesheet: Option<String>,
        /// Repeatable: PascalCase component name to scaffold an entry
        /// for under `--from css`. Lower-case or non-identifier values
        /// are silently dropped (matches the UI's behaviour).
        #[arg(long = "component")]
        components: Vec<String>,
    },
    /// List design systems in a workspace. Without `--workspace`, lists
    /// every DS across every workspace you can access.
    #[command(alias = "ls")]
    List {
        /// Restrict the listing to a single workspace (slug or id).
        #[arg(long)]
        workspace: Option<String>,
    },
    /// Rename a design system. Slug is recomputed from the new name
    /// (matching the editor's behaviour). Built-in design systems can't
    /// be renamed.
    Rename {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// New display name.
        #[arg(long)]
        name: String,
    },
    /// Delete a design system. Refuses if any project still references
    /// it (the server tells you which projects). Built-in design systems
    /// can't be deleted. Asks for confirmation unless `--yes` is given.
    #[command(alias = "delete")]
    Rm {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
    /// Record where a design system's source lives, so its components can be
    /// edited and handed off.
    #[command(long_about = "\
Record where a design system's source lives (issue #164/#244).

Component editing reads `repoSource` off the design-system row to decide
whether it can read a component's real source. A row without one is refused
with \"no repo on record\". That is the state of every design system created
before the column existed, including live ones this machine already
builds from on every save.

Until this verb, the only way to set it was the editor's *Connect source*
button, so a headless or agent-driven setup could not enable component editing
at all.

This records a LOCATION. It does not re-read the component catalogue — if the
components themselves are wrong or stale, re-import the design system instead.

TWO ARMS

  --folder <path>   A checkout on this machine. Writes BOTH halves: the row
                    records that a source exists (what the gate reads) and this
                    machine records where it is (what actually serves the
                    files). Only a label ever reaches the server, never the
                    path.

  --repo <path>     A repository. `owner/name` on github.com (needs the
                    server's GitHub App on that owner, if the server has one,
                    or a GitHub personal access token); with
                    --host <host>, a path on that host (requires a credential
                    for it). Checked now rather than at the first run, because
                    without access every later action fails.

EXAMPLES:

  statecraft design-system connect demos/demo-spotify-vue \\
      --folder ~/statecraft-demos/demo-spotify-vue

  statecraft design-system connect acme/bazaar-ui \\
      --repo acme/bazaar-ui --ref main
")]
    Connect {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// A checkout on this machine. Mutually exclusive with `--repo`.
        #[arg(long, conflicts_with = "repo")]
        folder: Option<PathBuf>,
        /// Repository holding these components. `owner/name` on github.com;
        /// with --host, a path on that host. Mutually exclusive with --folder.
        #[arg(long)]
        repo: Option<String>,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `http://git.corp:3000` on a private network.
        /// Requires a credential for it under Account → Integrations.
        #[arg(long, requires = "repo")]
        host: Option<String>,
        /// Branch or tag to read, when it isn't the repo's default. Only
        /// meaningful with `--repo`.
        #[arg(long, requires = "repo")]
        r#ref: Option<String>,
        /// Repo-relative manifest path, when it isn't at the root. Only
        /// meaningful with `--folder`; validated to exist before anything is
        /// written.
        #[arg(long, requires = "folder")]
        manifest: Option<String>,
    },
    /// Read the workspace's component-editing preview for this design system.
    Preview {
        #[command(subcommand)]
        command: DsPreviewCmd,
    },
    /// Build a design system from an existing codebase with the import agent
    /// (issue #247).
    #[command(long_about = "\
Build a design system from an existing codebase, using the import agent.

An agent reads the code, works out framework / entry / install location /
Tailwind / CSS engine / frame wrapper, curates the component list, and proves
the configuration with real builds before anything is published. It uses
your Anthropic key and takes minutes.

NOT THE SAME AS `statecraft live register`

  live register   You already know the answers. It points this machine's
                  daemon at a checkout and rebuilds on every save. Free,
                  instant, local.

  import          You don't. An agent works the answers out and publishes a
                  design system for the whole workspace.

They compose: import once to get a `statecraft.yaml` you can commit, then
`live register --manifest statecraft.yaml` for rebuild-on-save.

SOURCES

  <REPO>            `owner/name` on github.com; with --host, a path on that
                    host (nested groups allowed, credential required).

  --folder <path>   A checkout on this machine. This process serves the files
                    to the agent itself, so no git host and no GitHub grant is
                    involved and the path never leaves your machine — but the
                    command must stay running for the whole import.

THE RUN PARKS FOR YOUR REVIEW

The agent stops once it has a configuration it stands behind, and waits: it
does not publish on its own. Review with `import status`, then either
`import publish` or `import refine \"<what to change>\"`. Pass --publish to
start to skip the review and publish as soon as a manifest is staged.

EXAMPLES:

  statecraft design-system import start acme/bazaar-ui --workspace acme --wait
  statecraft design-system import start --folder . --workspace acme --wait
  statecraft design-system import start group/sub/ui --host gitlab.com --workspace acme
  statecraft design-system import status <run-id>
  statecraft design-system import publish <run-id> --wait
")]
    Import {
        #[command(subcommand)]
        command: DsImportCmd,
    },    /// Update a design system from its GitHub or GitLab repository on the
    /// server. The server fetches the repo, builds and publishes it, and
    /// restarts the design system's dev server. The same as "Update from
    /// repo" on the design system's settings page.
    #[command(long_about = "\
Update a design system from its GitHub or GitLab repository on the server.
The server fetches the repo, builds and publishes it, and restarts the
design system's dev server. The same as \"Update from repo\" on the design
system's settings page.

Waits for the update to finish and prints the commit, unless you pass
--no-wait. Exits with code 1 if the update fails.

EXAMPLES:

  statecraft design-system update acme/bazaar-ui
  statecraft design-system update bazaar-ui --no-wait
")]
    Update {
        /// The design system, as `workspace/slug` or `slug`.
        design_system: String,
        /// Return once the update is requested.
        #[arg(long)]
        no_wait: bool,
    },
    /// Run the repo's own dev server (Vite, webpack, Rspack, Rsbuild, Next.js, Rollup, tsup or Nuxt) for a design system, in a checkout
    /// that `statecraft publish` has already built. Frames load the design
    /// system from it and see changes without a build. Prints one line,
    /// `STATECRAFT_SERVE_READY <json>`, when the server is ready, and runs
    /// until stopped or until its standard input closes.
    ///
    /// Team servers run this for you. On your own machine, `statecraft sync`
    /// runs it for each design system registered with `live register`.
    #[command(hide = true)]
    Serve {
        /// Path to `statecraft.yaml`.
        #[arg(long, default_value = "statecraft.yaml")]
        manifest: PathBuf,
        /// The design system's slug, used to name its build folder.
        #[arg(long)]
        slug: String,
        /// The design system's id. The canvas checks it before using the server.
        #[arg(long)]
        design_system_id: String,
        /// Path the server is reached under, such as `/dev/<id>/`.
        #[arg(long)]
        base: Option<String>,
        /// Port to listen on, on 127.0.0.1. Picks a free one when left out.
        #[arg(long)]
        port: Option<u16>,
    },
}

#[derive(Subcommand)]
enum DsImportCmd {
    /// Start an import run. Parks for your review unless `--publish`.
    Start {
        /// Repository. `owner/name` on github.com; with --host, a path on that
        /// host (nested groups allowed). Omit when using --folder.
        repo: Option<String>,
        /// A checkout on this machine to import instead of a repository. This
        /// command serves its files to the agent for the whole run, so keep the
        /// terminal open. Only a display label reaches Statecraft — never the
        /// path.
        #[arg(long, conflicts_with_all = ["repo", "host", "ref"])]
        folder: Option<PathBuf>,
        /// Git host, when the repo isn't on github.com — e.g. `gitlab.com` or
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Requires a credential for that host, connected under
        /// Account → Integrations.
        #[arg(long)]
        host: Option<String>,
        /// Workspace to publish the design system into — slug or id.
        #[arg(long, alias = "ws")]
        workspace: String,
        /// Optional branch / ref / SHA. Defaults to the repo's default branch.
        #[arg(long)]
        r#ref: Option<String>,
        /// Skip the agent's framework detection and tell it outright. Omit to
        /// let it decide from package.json + file extensions.
        #[arg(long, value_parser = ["react", "vue"])]
        framework: Option<String>,
        /// Publish as soon as the agent stages a manifest, without stopping for
        /// review. Implies --wait. For scripts and agent runners.
        #[arg(long)]
        publish: bool,
        /// Block until the run parks for review (or finishes, with --publish).
        #[arg(long)]
        wait: bool,
        /// Emit a single JSON record at terminal state instead of streaming
        /// phase lines on stderr.
        #[arg(long)]
        json: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Print a run's status — phase, staged config, curated components.
    Status {
        run_id: String,
        /// Block until the run reaches a terminal state.
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Publish the staged design system into the workspace.
    ///
    /// For a folder import this re-serves the folder first, so it must run on
    /// a machine that has the checkout — pass `--folder` if this is a different
    /// terminal from the one that started the run.
    Publish {
        run_id: String,
        /// The same folder the run was started with. Only needed for folder
        /// imports being published from a fresh process.
        #[arg(long)]
        folder: Option<PathBuf>,
        /// Block until the design system is published.
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Send the agent a follow-up instruction and re-run it.
    Refine {
        run_id: String,
        /// What to change, in plain English.
        text: String,
        /// The same folder the run was started with — a folder import needs
        /// serving again for the agent to re-read the code.
        #[arg(long)]
        folder: Option<PathBuf>,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Override the default 15-minute timeout. `0` = no timeout.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Ask a running import to stop. The worker exits at its next turn.
    Cancel {
        run_id: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum DsPreviewCmd {
    /// Does a preview exist, when was it built, and which components does it
    /// cover? Read-only.
    ///
    /// There is deliberately no `build` or `discard` here. A preview costs a
    /// full agent run plus install and build, and exists so a designer without
    /// the repo can see pending edits everywhere they land. If you have the
    /// repo, editing the component in it makes the daemon republish on save,
    /// which reaches the same result in about a second. This verb reports what
    /// the workspace is currently seeing, which is the part you cannot find out
    /// locally.
    Status {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// Emit JSON instead of the human table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum ComponentCmd {
    /// List this design system's components and which have pending edits.
    #[command(alias = "ls")]
    List {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// Emit JSON instead of the human table.
        #[arg(long)]
        json: bool,
    },
    /// Start editing a component: create its project and lay down the folder.
    ///
    /// Mechanical — no agent. Re-running it on a component someone
    /// is already editing opens that project rather than minting a second one.
    Edit {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// The component's name in the code, such as `AuthNotice`: its `tagName`
        /// in the design system's YAML. Its exact label, such as "Auth notice",
        /// also works.
        component: String,
        /// Local checkout to read the component from. Optional for a design
        /// system this machine already has registered (live, or a
        /// folder import); required otherwise.
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Repo-relative path to the component's source, when the search
        /// can't pick it out — an unusual filename, or several candidates.
        #[arg(long)]
        source: Option<String>,
    },
    /// Drop a component's pending edit and return it to Live.
    ///
    /// Deletes the component project — its frames, its version history and any
    /// comments on it — for EVERYONE in the workspace. Pending edits are
    /// shared, not personal.
    Revert {
        /// Design system ref — `<workspace-slug>/<ds-slug>` or id.
        design_system: String,
        /// The component's name in the code, such as `AuthNotice`, or its exact
        /// label.
        component: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
enum DsTemplateArg {
    None,
    Npm,
    Css,
}

/// Accepted `--css-engine` values: every registered engine, plus `none`.
///
/// Read off the registry rather than written out again. The literal that used
/// to sit in the `value_parser` was the third copy of this list and had already
/// drifted in ordering from `css_engines::ENGINE_IDS`, whose own doc comment
/// said it existed for this call site.
fn css_engine_values() -> Vec<clap::builder::PossibleValue> {
    std::iter::once("none")
        .chain(statecraft_sync_core::importer::css_engines::engine_ids())
        .map(clap::builder::PossibleValue::new)
        .collect()
}

/// `STATECRAFT_TOKEN`, captured and removed from the environment at start.
static ENV_TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// `STATECRAFT_LOCAL_SIGNIN_SECRET` and `STATECRAFT_CONVEX_URL`, which the
/// local stack hands `sync --local`. Captured and removed at start, like
/// `STATECRAFT_TOKEN`, so the design-system builds sync runs never see them.
static ENV_LOCAL_SIGNIN_SECRET: std::sync::OnceLock<String> = std::sync::OnceLock::new();
static ENV_LOCAL_CONVEX_URL: std::sync::OnceLock<String> = std::sync::OnceLock::new();

#[tokio::main]
async fn main() -> Result<()> {
    // Declare which credential file we own, before anything reads auth. The
    // CLI keeps its own Convex Auth session in `cli-auth.json`, separate from
    // the tray's `auth.json`, so neither can rotate a token out from under the
    // other or destroy the other's session. See `auth.rs`.
    auth::use_store(auth::Store::Cli);

    // Read the CI token once and take it out of the environment, so nothing
    // this process spawns inherits it. `publish` runs the repository's own
    // install and build commands, which are code the repository controls.
    if let Ok(token) = std::env::var("STATECRAFT_TOKEN") {
        let _ = ENV_TOKEN.set(token);
        std::env::remove_var("STATECRAFT_TOKEN");
    }
    if let Ok(secret) = std::env::var("STATECRAFT_LOCAL_SIGNIN_SECRET") {
        let _ = ENV_LOCAL_SIGNIN_SECRET.set(secret);
        std::env::remove_var("STATECRAFT_LOCAL_SIGNIN_SECRET");
    }
    if let Ok(url) = std::env::var("STATECRAFT_CONVEX_URL") {
        let _ = ENV_LOCAL_CONVEX_URL.set(url);
        std::env::remove_var("STATECRAFT_CONVEX_URL");
    }

    // Idempotent macOS PATH enrichment so background launches (`launchd`,
    // ssh-without-login, the dev tray invoking the binary, or GUI coding agents
    // spawning `statecraft mcp`) can find Node. No-op on non-macOS or when PATH
    // is already complete.
    statecraft_sync_core::macos_env::ensure_path_for_tooling();
    // Append the desktop app's bundled Node runtime last on PATH when running
    // from `Contents/Resources/statecraft`, so user-installed Node takes
    // precedence and machines without system Node still build design systems.
    if let Some(bin) = statecraft_sync_core::local_stack::bundled_node_bin_dir() {
        let path = std::env::var("PATH").unwrap_or_default();
        std::env::set_var("PATH", format!("{path}:{}", bin.display()));
    }

    let cli = Cli::parse();

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| "info,statecraft_sync_core=info".into());
    if matches!(cli.command, Cmd::Mcp { command: None }) {
        // Stdout carries the MCP stdio JSON-RPC stream; route all tracing logs
        // to stderr so build or auth diagnostics never corrupt protocol frames.
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .init();
    } else {
        tracing_subscriber::fmt().with_env_filter(filter).init();
    }

    // Must follow `.init()`. Matters most for the long-lived `statecraft sync`
    // daemon, where a panic on the watcher thread is otherwise invisible.
    statecraft_sync_core::panic_log::install("cli");

    set_non_interactive(cli.non_interactive);
    ensure_cli_session(&cli.command).await;
    run(cli.command).await.map_err(friendly_auth_error)
}

/// Give this machine's CLI a session of its own, once, if the desktop app has
/// one and we don't.
///
/// Runs here, at a single point before dispatch, rather than inside
/// `signed_in_client()`, which is sync and called from about 36 places. Nothing
/// about it is per-command.
///
/// Deliberately infallible. A failure leaves `cli-auth.json` absent and the
/// command proceeds to the existing "Not signed in. Run `statecraft login`"
/// path. Bootstrapping spares the user a second sign-in and must never be a new
/// way for the CLI to refuse to work.
async fn ensure_cli_session(command: &Cmd) {
    // `login` is about to write a session outright and `logout` is about to
    // remove one, so provisioning around either adds nothing. `auth status` is
    // a diagnostic and must report the machine's state without changing it,
    // or the first command you run to understand a problem has already altered
    // what you were looking at.
    if matches!(
        command,
        Cmd::Login { .. }
            | Cmd::Logout
            | Cmd::Auth { .. }
            | Cmd::Local { .. }
            | Cmd::Mcp { command: Some(_) }
            // Signs in as the local user itself; borrowing the desktop app's
            // session would be a second, unrelated credential.
            | Cmd::Sync { local: true, .. }
    ) {
        return;
    }

    // When this machine is not configured for a team server and a local stack
    // is running (`Statecraft.app`, `statecraft local start`, or `npm run local`),
    // adopt its single-user session automatically whenever `cli-auth.json` is
    // absent, expired, or pointed at another deployment URL.
    if statecraft_sync_core::deployment::team_server().is_none() {
        if let Some((_, ready)) = statecraft_sync_core::local_stack::running() {
            let already_matches = matches!(
                auth::load(),
                Ok(Some(ref stored))
                    if !stored.expired
                        && stored.deployment_url.trim_end_matches('/')
                            == ready.convex_url.trim_end_matches('/')
            );
            if already_matches {
                return;
            }
            if let Err(err) = statecraft_sync_core::local_stack::adopt(&ready).await {
                tracing::debug!("[auth] could not adopt running local stack: {err:#}");
            } else {
                return;
            }
        }
    }

    let target_convex = statecraft_sync_core::deployment::convex_url();
    let cli_matches = matches!(
        auth::load(),
        Ok(Some(ref stored))
            if !stored.expired
                && stored.deployment_url.trim_end_matches('/')
                    == target_convex.trim_end_matches('/')
    );
    if cli_matches {
        return;
    }
    match auth::provision_from(auth::Store::Tray, auth::Store::Cli).await {
        // `auth::provision_from` already logs the success; saying it twice on
        // stderr adds nothing.
        Ok(Some(_)) => {}
        // No desktop credential to borrow: the user has never signed in here,
        // and the normal message says so.
        Ok(None) => {}
        Err(err) => {
            tracing::debug!("[auth] could not provision a CLI session: {err:#}");
        }
    }
}

/// Rewrite the one error every verb can hit and none of them phrase well.
///
/// A session the server has destroyed surfaces as `token refresh failed: the
/// session is no longer valid`, which reads like a bug in Statecraft rather
/// than an instruction. Mapped here — once, at the single exit point — rather
/// than at the ~36 `signed_in_client()` call sites.
///
/// Keyed on the typed [`SessionGone`] cause, not on message text. That
/// distinction is the point: a transient refresh failure (a 5xx, a flaky
/// network, a laptop waking up mid-command) must NOT tell the user to log in
/// again, because the next invocation will simply succeed. Only an answer from
/// the server saying the session is gone earns that message.
fn friendly_auth_error(err: anyhow::Error) -> anyhow::Error {
    if statecraft_sync_core::convex_client::is_session_gone(&err) {
        return anyhow::anyhow!(
            "Session expired. Run `statecraft login` to re-authenticate."
        );
    }
    err
}

async fn run(command: Cmd) -> Result<()> {
    match command {
        Cmd::Login {
            server,
            url,
            email,
            signup,
            site_url,
            no_browser,
            port,
        } => {
            if let Some(server) = server {
                let found = statecraft_sync_core::deployment::discover(&server).await?;
                statecraft_sync_core::deployment::save_override(&found)?;
                eprintln!("Using the Statecraft server at {}.", found.site_url);
            }
            cmd_login(url, email, signup, site_url, no_browser, port).await
        }
        Cmd::Mcp { command } => match command {
            None => cmd_mcp().await,
            Some(McpCmd::Status { json }) => cmd_mcp_status(json),
            Some(McpCmd::Install { client, json }) => cmd_mcp_install(client.as_deref(), json),
        },
        Cmd::Logout => {
            // Clears both credential files. The CLI and the desktop app keep
            // separate sessions so they cannot invalidate each other's tokens,
            // but to the user this is one connection, and signing out means the
            // machine is signed out. Clearing only one would not stick anyway,
            // since the other would silently re-provision it.
            auth::clear()?;
            println!("Signed out on this machine (including the desktop app).");
            Ok(())
        }
        Cmd::Auth { cmd } => match cmd {
            AuthCmd::Status { json } => cmd_auth_status(json),
        },
        Cmd::Sync { folder, local, exit_with_parent, command } => match command {
            Some(SyncCmd::Status { json }) => cmd_sync_status(json),
            None => cmd_sync(folder, SyncOptions { local, exit_with_parent }).await,
        },
        // Both names land here; `import` is the pre-#247 spelling.
        Cmd::Import(args) => cmd_import(args).await,
        Cmd::Workspace { command } => match command {
            WorkspaceCmd::Create { name } => cmd_workspace_create(name).await,
            WorkspaceCmd::List => cmd_list_workspaces().await,
            WorkspaceCmd::Rename { workspace, name } => {
                cmd_workspace_rename(&workspace, &name).await
            }
            WorkspaceCmd::Rm { workspace, yes } => cmd_workspace_rm(&workspace, yes).await,
        },
        Cmd::Project { command } => match command {
            ProjectCmd::Create {
                workspace,
                name,
                design_system,
                goal,
                description,
                framework,
            } => {
                cmd_project_create(
                    &workspace,
                    &name,
                    &design_system,
                    &goal,
                    &description,
                    framework.as_deref(),
                )
                .await
            }
            ProjectCmd::Import { folder, workspace, design_system, name } => {
                cmd_project_import(&folder, &workspace, &design_system, name.as_deref()).await
            }
            ProjectCmd::List { workspace } => cmd_project_list(workspace.as_deref()).await,
            ProjectCmd::Update {
                project,
                name,
                goal,
                description,
                design_system,
            } => {
                cmd_project_update(
                    &project,
                    name.as_deref(),
                    goal.as_deref(),
                    description.as_deref(),
                    design_system.as_deref(),
                )
                .await
            }
            ProjectCmd::Rm { project, yes } => cmd_project_rm(&project, yes).await,
            ProjectCmd::Trash { workspace } => cmd_project_trash(workspace.as_deref()).await,
            ProjectCmd::Restore { id } => cmd_project_restore(&id).await,
            ProjectCmd::Status {
                project,
                state,
                wait,
                timeout,
                json,
            } => cmd_project_status(&project, state.as_deref(), wait, timeout, json).await,
            ProjectCmd::Check { project, json } => cmd_project_check(&project, json).await,
            ProjectCmd::Resync { project, json } => cmd_project_resync(&project, json).await,
        },
        Cmd::DesignSystem { command } => match command {
            DesignSystemCmd::Create {
                workspace,
                name,
                framework,
                from,
                package,
                version,
                stylesheet,
                components,
            } => {
                cmd_design_system_create(DsCreateArgs {
                    workspace,
                    name,
                    framework,
                    from,
                    package,
                    version,
                    stylesheet,
                    components,
                })
                .await
            }
            DesignSystemCmd::List { workspace } => {
                cmd_design_system_list(workspace.as_deref()).await
            }
            DesignSystemCmd::Rename {
                design_system,
                name,
            } => cmd_design_system_rename(&design_system, &name).await,
            DesignSystemCmd::Rm {
                design_system,
                yes,
            } => cmd_design_system_rm(&design_system, yes).await,
            DesignSystemCmd::Connect {
                design_system,
                folder,
                repo,
                host,
                r#ref,
                manifest,
            } => {
                cmd_design_system_connect(
                    &design_system,
                    folder,
                    repo.as_deref(),
                    host.as_deref(),
                    r#ref.as_deref(),
                    manifest.as_deref(),
                )
                .await
            }
            DesignSystemCmd::Update { design_system, no_wait } => {
                cmd_design_system_update(&design_system, !no_wait).await
            }
            DesignSystemCmd::Serve {
                manifest,
                slug,
                design_system_id,
                base,
                port,
            } => cmd_design_system_serve(&manifest, &slug, &design_system_id, base.as_deref(), port).await,
            DesignSystemCmd::Preview { command } => match command {
                DsPreviewCmd::Status {
                    design_system,
                    json,
                } => cmd_preview_status(&design_system, json).await,
            },
            DesignSystemCmd::Import { command } => match command {
                DsImportCmd::Start {
                    repo,
                    folder,
                    host,
                    workspace,
                    r#ref,
                    framework,
                    publish,
                    wait,
                    json,
                    timeout,
                } => {
                    cmd_ds_import_start(
                        repo.as_deref(),
                        folder.as_deref(),
                        host.as_deref(),
                        &workspace,
                        r#ref.as_deref(),
                        framework.as_deref(),
                        publish,
                        wait,
                        json,
                        timeout,
                    )
                    .await
                }
                DsImportCmd::Status {
                    run_id,
                    wait,
                    json,
                    timeout,
                } => cmd_ds_import_status(&run_id, wait, json, timeout).await,
                DsImportCmd::Publish {
                    run_id,
                    folder,
                    wait,
                    json,
                    timeout,
                } => cmd_ds_import_publish(&run_id, folder.as_deref(), wait, json, timeout).await,
                DsImportCmd::Refine {
                    run_id,
                    text,
                    folder,
                    wait,
                    json,
                    timeout,
                } => {
                    cmd_ds_import_refine(&run_id, &text, folder.as_deref(), wait, json, timeout)
                        .await
                }
                DsImportCmd::Cancel { run_id, json } => cmd_ds_import_cancel(&run_id, json).await,
            },
        },
        Cmd::Component { command } => match command {
            ComponentCmd::List {
                design_system,
                json,
            } => cmd_component_list(&design_system, json).await,
            ComponentCmd::Edit {
                design_system,
                component,
                repo,
                source,
            } => cmd_component_edit(&design_system, &component, repo, source.as_deref()).await,
            ComponentCmd::Revert {
                design_system,
                component,
                yes,
            } => cmd_component_revert(&design_system, &component, yes).await,
        },
        Cmd::Live { command } => match command {
            LiveCmd::Register(args) => cmd_import(args).await,
            LiveCmd::List => cmd_local_list().await,
            LiveCmd::Build {
                slug,
                workspace,
                wait,
                timeout,
                json,
            } => cmd_local_build(slug, workspace, wait, timeout, json).await,
            LiveCmd::Status {
                slug,
                workspace,
                wait,
                timeout,
                json,
            } => cmd_local_status(slug, workspace, wait, timeout, json).await,
            LiveCmd::Rm {
                slug,
                workspace,
            } => cmd_local_rm(slug, workspace).await,
        },
        Cmd::Publish {
            slug,
            manifest,
            token,
            dry_run,
            build_only,
            yaml_for_row,
            url,
            strict_scope,
            skip_install,
            status_file,
            emit_bundle,
            emit_css,
            clear_pending_edits,
            repo_root,
            scratch_dir,
            leave_repo_unchanged,
            statecraft_clone,
        } => {
            cmd_publish(PublishCliArgs {
                slug,
                manifest,
                token,
                dry_run,
                build_only,
                yaml_for_row,
                url,
                strict_scope,
                skip_install,
                status_file,
                emit_bundle,
                emit_css,
                clear_pending_edits,
                repo_root,
                scratch_dir,
                leave_repo_unchanged,
                statecraft_clone,
            })
            .await
        }
        Cmd::Tokens { command } => match command {
            TokensCmd::Create { workspace, name, scope } => {
                cmd_tokens_create(&workspace, &name, &scope).await
            }
            TokensCmd::List { workspace } => cmd_tokens_list(&workspace).await,
            TokensCmd::Revoke {
                workspace,
                token,
                yes,
            } => cmd_tokens_revoke(&workspace, &token, yes).await,
        },
        Cmd::Journey { command } => match command {
            JourneyCmd::Import {
                repo,
                folder,
                host,
                workspace,
                design_system,
                journey,
                summary,
                r#ref,
                wait,
                json,
            } => {
                cmd_journey_import(
                    repo.as_deref(),
                    folder.as_deref(),
                    host.as_deref(),
                    &workspace,
                    &design_system,
                    &journey,
                    &summary,
                    r#ref.as_deref(),
                    wait,
                    json,
                )
                .await
            }
            JourneyCmd::Survey {
                repo,
                host,
                workspace,
                design_system,
                r#ref,
                wait,
                json,
            } => {
                cmd_journey_survey(
                    &repo,
                    host.as_deref(),
                    &workspace,
                    &design_system,
                    r#ref.as_deref(),
                    wait,
                    json,
                )
                .await
            }
            JourneyCmd::Pick {
                parent_run_id,
                journey_ids,
                json,
            } => cmd_journey_pick(&parent_run_id, &journey_ids, json).await,
            JourneyCmd::Refine {
                run_id,
                text,
                wait,
                json,
            } => cmd_journey_refine(&run_id, &text, wait, json).await,
            JourneyCmd::Status {
                run_id,
                wait,
                json,
                timeout,
            } => cmd_journey_status(&run_id, wait, json, timeout).await,
        },
        Cmd::PrReview {
            base,
            path,
            manifest,
            repo,
            design_system,
            workspace,
            pr,
            scope,
            agent,
            timeout,
            json,
        } => {
            pr_review::cmd_pr_review(pr_review::PrReviewArgs {
                base,
                path,
                manifest,
                repo,
                design_system,
                workspace,
                pr,
                scope,
                agent,
                timeout,
                json,
            })
            .await
        }
        Cmd::Propose {
            project,
            workspace,
            repo,
            host,
            base,
            unit,
            state,
            destination,
            team,
            parent,
            message,
            out,
            wait,
            timeout,
            json,
        } => {
            cmd_propose(
                &project,
                &workspace,
                &repo,
                host.as_deref(),
                base.as_deref(),
                &unit,
                state.as_deref(),
                &destination,
                team.as_deref(),
                parent.as_deref(),
                message.as_deref(),
                out.as_deref(),
                wait,
                timeout,
                json,
            )
            .await
        }
        Cmd::Export {
            project,
            workspace,
            repo,
            host,
            base,
            unit,
            state,
            verify_cmd,
            allow_dependency_changes,
            message,
            wait,
            timeout,
            json,
        } => {
            cmd_export(
                &project,
                &workspace,
                &repo,
                host.as_deref(),
                &base,
                &unit,
                state.as_deref(),
                verify_cmd.as_deref(),
                allow_dependency_changes,
                message.as_deref(),
                wait,
                timeout,
                json,
            )
            .await
        }
        Cmd::Config { command } => match command {
            ConfigCmd::Get { key } => cmd_config_get(&key),
            ConfigCmd::Set { key, value } => cmd_config_set(&key, &value),
            ConfigCmd::Unset { key } => cmd_config_unset(&key),
            ConfigCmd::List => cmd_config_list(),
        },
        Cmd::Local { command } => match command {
            LocalCmd::Start { bundle, no_open, port } => cmd_local_stack_start(bundle, no_open, port).await,
            LocalCmd::Stop => cmd_local_stack_stop(),
            LocalCmd::Status { json } => cmd_local_stack_status(json),
            LocalCmd::ServeFolder { run, kind, folder, check, exit_with_parent } => {
                let root = resolve_servable_folder(&folder)?;
                if check {
                    println!("{}", root.display());
                    return Ok(());
                }
                cmd_local_serve_folder(
                    run.unwrap_or_default(),
                    kind.unwrap_or_default(),
                    root,
                    exit_with_parent,
                )
                .await
            }
            LocalCmd::BindFolder {
                workspace,
                design_system,
                folder,
                manifest_path,
            } => cmd_local_bind_folder(workspace, design_system, folder, manifest_path),
            LocalCmd::ResolveFolder { design_system } => cmd_local_resolve_folder(&design_system),
            LocalCmd::ApplyFolder {
                run,
                folder,
                exit_with_parent,
            } => {
                let root = resolve_servable_folder(&folder)?;
                cmd_local_apply_folder(run, root, exit_with_parent).await
            }
            LocalCmd::MachineStatus => cmd_local_machine_status(),
            LocalCmd::SetSyncFolder { folder } => cmd_local_set_sync_folder(folder),
            LocalCmd::ProjectFolders => {
                let found = statecraft_sync_core::settings::load_sync_folder()
                    .map(|root| statecraft_sync_core::project_import::list(&root))
                    .unwrap_or_default();
                println!("{}", serde_json::to_string(&found)?);
                Ok(())
            }
            LocalCmd::ReadProjectFolder { folder } => {
                let project = statecraft_sync_core::project_import::read(&folder)?;
                println!("{}", serde_json::to_string(&project)?);
                Ok(())
            }
            LocalCmd::ProjectFolderImported { folder } => {
                match statecraft_sync_core::settings::load_sync_folder() {
                    Some(root) => statecraft_sync_core::folder_links::mark_imported(&root, &folder),
                    None => Ok(()),
                }
            }
            LocalCmd::SyncNow => cmd_local_sync_now(),
            LocalCmd::LiveList => cmd_local_live_list(),
            LocalCmd::LiveRegister {
                workspace,
                slug,
                repo_root,
                manifest_path,
            } => cmd_local_live_register(workspace, slug, repo_root, manifest_path).await,
            LocalCmd::LiveBuild { workspace, slug } => cmd_local_live_build(&workspace, &slug),
            LocalCmd::LiveUnregister {
                workspace,
                slug,
            } => cmd_local_live_unregister(&workspace, &slug).await,
            LocalCmd::RunSetupCommand { workspace, slug, manifest, repo_root, run, cwd } => {
                let target = match (workspace, slug, manifest, repo_root) {
                    (Some(workspace), Some(slug), None, None) => {
                        SetupTarget::Registered { workspace, slug }
                    }
                    (None, None, Some(manifest), Some(repo_root)) => {
                        SetupTarget::Import { manifest, repo_root }
                    }
                    _ => anyhow::bail!(
                        "Pass --workspace and --slug, or --manifest and --repo-root"
                    ),
                };
                cmd_local_run_setup_command(&target, &run, &cwd).await
            }
            LocalCmd::ChangeRequestCli { host } => cmd_local_change_request_cli(&host).await,
            LocalCmd::CheckOpenPath { path } => cmd_local_check_open_path(&path),
            LocalCmd::ManifestSlug { manifest } => cmd_local_manifest_slug(&manifest),
            LocalCmd::RunAgent {
                run_id,
                client,
                folder,
                workspace,
                task_json,
            } => cmd_local_run_agent(run_id, client, folder, workspace, task_json).await,
        },
    }
}

async fn cmd_login(
    url: Option<String>,
    email: Option<String>,
    signup: bool,
    site_url: Option<String>,
    no_browser: bool,
    port: Option<u16>,
) -> Result<()> {
    // Resolution order: explicit --url flag, then the VITE_CONVEX_URL env var,
    // then the compile-time default (prod or dev, depending on the `dev`
    // feature). There is no prompt fallback any more: every build variant has a
    // default, so a login with no URL goes to the right place.
    let explicit_url = url.is_some();
    let deployment_url = match url {
        Some(u) => u,
        None => std::env::var("VITE_CONVEX_URL")
            .unwrap_or_else(|_| statecraft_sync_core::deployment::convex_url()),
    };

    // Which sign-in path to take. The browser handoff is the default because it
    // is the only one that covers Google and GitHub accounts. The password flow
    // stays for the cases a browser cannot serve: an explicit `--email`, a
    // password already in the environment, `--signup`, and anything headless
    // such as CI or an agent, where the loopback redirect has nothing to
    // redirect to.
    //
    // `--no-browser` and `--port` override the headless inference, because they
    // are themselves the headless answer: printing the URL and listening on a
    // port is how you sign in over an `ssh -L` tunnel, and it is the only route
    // for an account with no password. Inferring password-flow from a missing
    // TTY there would ignore the flags and then demand an `--email` the user
    // does not have.
    let browser_requested = no_browser || port.is_some();
    let password_flow = email.is_some()
        || signup
        || (!browser_requested
            && (std::env::var("STATECRAFT_PASSWORD").is_ok_and(|p| !p.is_empty())
                || !can_prompt()));
    if !password_flow {
        let site = resolve_site_url(site_url, explicit_url)?;
        let stored = browser_login::sign_in_via_browser(
            &deployment_url,
            &site,
            !no_browser,
            port.unwrap_or(0),
        )
        .await?;
        auth::save(&stored)?;
        println!("Signed in. Session saved for {}", stored.deployment_url);
        return Ok(());
    }

    let email = match email {
        Some(e) => e,
        None => {
            if !can_prompt() {
                bail!(
                    "--email is required in non-interactive mode. \
                     Pass `--email <address>` (and provide the password via the \
                     `STATECRAFT_PASSWORD` env var)."
                );
            }
            rprompt("Email: ")?
        }
    };
    let password = match std::env::var("STATECRAFT_PASSWORD") {
        Ok(p) if !p.is_empty() => p,
        _ => {
            if !can_prompt() {
                bail!(
                    "Password not provided in non-interactive mode. \
                     Set the `STATECRAFT_PASSWORD` env var, or run interactively."
                );
            }
            rpassword::prompt_password("Password: ").context("reading password")?
        }
    };

    let client = ConvexHttpClient::new(&deployment_url);
    let flow = if signup { SignInFlow::SignUp } else { SignInFlow::SignIn };
    let result = client.sign_in_password(&email, &password, flow).await?;
    let tokens = result
        .tokens
        .ok_or_else(|| anyhow::anyhow!("sign-in returned no tokens (flow may need extra steps)"))?;
    let stored = StoredAuth {
        deployment_url: client.base_url().to_string(),
        token: tokens.token,
        refresh_token: tokens.refresh_token,
        user_id: None,
        expired: false,
        expired_at_ms: None,
    };
    auth::save(&stored)?;
    println!("Signed in. Token saved for {}", stored.deployment_url);
    Ok(())
}

/// Where the sign-in page lives.
///
/// It has to be the host that owns the deployment we are signing into: the page
/// mints the ticket by calling `desktopAuth.mintTicket` on its own backend, so a
/// mismatched pair produces a ticket the redemption cannot find. The
/// compile-time default is correct for every normal install, and `--url` is the
/// only way to get out of step with it, so that is the one case we refuse to
/// guess for.
fn resolve_site_url(site_url: Option<String>, explicit_url: bool) -> Result<String> {
    if let Some(s) = site_url {
        return Ok(s);
    }
    if let Ok(s) = std::env::var("STATECRAFT_SITE_URL") {
        if !s.is_empty() {
            return Ok(s);
        }
    }
    if explicit_url {
        bail!(
            "`--url` points at a specific deployment, so I can't guess which host serves \
             its sign-in page. Pass `--site-url <https://editor…>` (or set \
             STATECRAFT_SITE_URL), or sign in with a password: \
             `statecraft login --email <you@example.com>`."
        );
    }
    Ok(statecraft_sync_core::deployment::site_url())
}

/// How `statecraft sync` was asked to run.
#[derive(Debug, Clone, Copy, Default)]
struct SyncOptions {
    /// Sign in as the local stack's user (see `Cmd::Sync::local`).
    local: bool,
    /// Stop when the parent process goes away.
    exit_with_parent: bool,
}

/// Where `sync --local` gets its session: the local stack's single-user
/// sign-in, which needs no password and can be repeated whenever the session
/// is gone.
struct LocalSignIn {
    convex_url: String,
    secret: String,
}

impl LocalSignIn {
    fn from_env() -> Result<Self> {
        let secret = ENV_LOCAL_SIGNIN_SECRET.get().cloned().context(
            "needs STATECRAFT_LOCAL_SIGNIN_SECRET; this command is started by the local stack",
        )?;
        let convex_url = ENV_LOCAL_CONVEX_URL
            .get()
            .cloned()
            .unwrap_or_else(statecraft_sync_core::deployment::convex_url);
        Ok(Self { convex_url, secret })
    }

    /// Sign in and save the session to `cli-auth.json`.
    async fn sign_in(&self) -> Result<StoredAuth> {
        let client = ConvexHttpClient::new(&self.convex_url);
        let result = client.sign_in_local(&self.secret).await?;
        let tokens = result
            .tokens
            .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
        let stored = StoredAuth {
            deployment_url: client.base_url().to_string(),
            token: tokens.token,
            refresh_token: tokens.refresh_token,
            user_id: None,
            expired: false,
            expired_at_ms: None,
        };
        auth::save(&stored)?;
        Ok(stored)
    }
}

/// Canonicalize a folder a page chose, and refuse one too broad to be a
/// project (the same rule as the desktop app's picker).
fn resolve_servable_folder(folder: &Path) -> Result<PathBuf> {
    let root = std::fs::canonicalize(folder)
        .map_err(|_| anyhow::anyhow!("There is no folder at {}", folder.display()))?;
    if !root.is_dir() {
        bail!("{} is a file, not a folder", root.display());
    }
    if statecraft_sync_core::folder_serve::is_dangerous_import_root(&root) {
        bail!("Choose a project folder, not your home folder or a system folder");
    }
    Ok(root)
}

/// `statecraft local serve-folder`: the browser's way to serve a folder to an
/// import run, as the desktop app's `start_folder_import_serve` is the app's.
///
/// The local stack starts this when the editor page asks it to (see
/// `scripts/local/lib/localApi.mjs`, which checks the page is the editor). The
/// page chose the folder, so this refuses a root too broad to be a project,
/// exactly as the desktop picker does. Everything else that protects the folder
/// (confinement, the secret deny-list, the `.gitignore` prune, the size cap)
/// lives in `folder_serve` and applies unchanged.
///
/// Prints `serving` on stdout once the grant is authorized, so the stack can
/// tell the editor the serve started or show it why not. The session is held
/// in memory only: writing it to `cli-auth.json` would rotate a refresh token
/// that `sync --local` also uses.
async fn cmd_local_serve_folder(
    run_id: String,
    kind: String,
    root: PathBuf,
    exit_with_parent: bool,
) -> Result<()> {
    use std::io::Write as _;
    let local = LocalSignIn::from_env()?;
    let shutdown = sync_shutdown_signal(exit_with_parent);

    let client = ConvexHttpClient::new(&local.convex_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);
    // Local mode: the worker on this machine reads the folder directly, so the
    // path goes on the run and nothing is served over the relay.
    if statecraft_sync_core::folder_serve::record_local_folder_if_local(
        &client, &run_id, &kind, &root,
    )
    .await
    .context("Could not start serving the folder")?
    {
        println!("serving");
        let _ = std::io::stdout().flush();
        return Ok(());
    }
    let grant = client
        .authorize_folder_serve(&run_id, &kind)
        .await
        .context("Could not start serving the folder")?;
    println!("serving");
    let _ = std::io::stdout().flush();

    tokio::select! {
        result = statecraft_sync_core::folder_serve::serve_folder_run_with_grant(
            &client, &run_id, &kind, &root, grant,
        ) => result,
        why = shutdown => {
            eprintln!("→ stopped serving the folder ({why})");
            Ok(())
        }
    }
}

fn cmd_local_bind_folder(
    workspace_id: String,
    design_system_id: String,
    folder: PathBuf,
    manifest_path: Option<String>,
) -> Result<()> {
    let root = resolve_servable_folder(&folder)?;
    let manifest = manifest_path.unwrap_or_default().trim().to_string();
    if !manifest.is_empty()
        && !statecraft_sync_core::folder_sources::manifest_exists(&root, &manifest)
    {
        bail!("Couldn't find {manifest} in that folder — is it the right repository?");
    }
    let label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());
    let recorded_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    statecraft_sync_core::folder_sources::upsert(
        statecraft_sync_core::folder_sources::FolderSourceEntry {
            workspace_id,
            design_system_id,
            root,
            manifest_path: manifest,
            label,
            recorded_at,
        },
    )?;
    Ok(())
}

fn cmd_local_resolve_folder(design_system_id: &str) -> Result<()> {
    let entry = statecraft_sync_core::folder_sources::resolve(design_system_id)?;
    let out = entry.map(|e| {
        serde_json::json!({
            "root": e.root.to_string_lossy().to_string(),
            "label": e.label,
            "manifestPath": e.manifest_path,
        })
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

/// Whether a planned file is new to the folder: the worker marked it as one,
/// or nothing is at its path yet. The approval screen for a code handoff uses
/// the same rule.
fn planned_file_is_new(root: &Path, f: &statecraft_sync_core::folder_apply::PlannedFile) -> bool {
    f.create || std::fs::symlink_metadata(root.join(&f.rel)).is_err()
}

/// "1 changed file, 2 new files", as the approval screen counts them.
fn apply_confirm_summary(new: usize, changed: usize) -> String {
    let plural = |n: usize| if n == 1 { "" } else { "s" };
    format!("{changed} changed file{}, {new} new file{}", plural(changed), plural(new))
}

/// The `confirm {…}` frame `statecraft local apply-folder` prints before it
/// writes. `newFiles` lists the new files again, so the prompt can mark them.
fn apply_confirm_frame(
    label: &str,
    root: &Path,
    files: &[statecraft_sync_core::folder_apply::PlannedFile],
) -> serde_json::Value {
    let paths: Vec<&str> = files.iter().map(|f| f.rel.as_str()).collect();
    let new_files: Vec<&str> = files
        .iter()
        .filter(|f| planned_file_is_new(root, f))
        .map(|f| f.rel.as_str())
        .collect();
    let summary = apply_confirm_summary(new_files.len(), files.len() - new_files.len());
    serde_json::json!({
        "label": label,
        "files": paths,
        "newFiles": new_files,
        "summary": summary,
    })
}

/// The same confirmation for a person in a terminal, with each new file
/// marked "(new)".
fn apply_confirm_text(
    label: &str,
    root: &Path,
    files: &[statecraft_sync_core::folder_apply::PlannedFile],
) -> String {
    let new = files.iter().filter(|f| planned_file_is_new(root, f)).count();
    let mut out = format!(
        "Statecraft wants to write {} file{} into {label}: {}.\n",
        files.len(),
        if files.len() == 1 { "" } else { "s" },
        apply_confirm_summary(new, files.len() - new),
    );
    for f in files {
        if planned_file_is_new(root, f) {
            out.push_str(&format!("  {} (new)\n", f.rel));
        } else {
            out.push_str(&format!("  {}\n", f.rel));
        }
    }
    out.push_str("Type approve and press Enter to write them. Anything else cancels.");
    out
}

/// `statecraft local apply-folder`: the browser's counterpart to the desktop
/// app's `start_component_apply`.
///
/// Every static and filesystem write guard in `folder_apply` runs here on the
/// user's machine, including `derive_ds_source_tree` from the local manifest.
/// When an `apply_plan` clears those checks, this prints one `confirm {…}`
/// JSON line on stdout and waits for `approve` on stdin (`localApi.mjs` relays
/// the editor's confirmation modal). Anything other than `approve` — including
/// EOF or an unanswered prompt — declines the write.
async fn cmd_local_apply_folder(
    run_id: String,
    root: PathBuf,
    exit_with_parent: bool,
) -> Result<()> {
    use std::io::Write as _;
    let local = LocalSignIn::from_env()?;
    let shutdown = sync_shutdown_signal(exit_with_parent);

    let client = ConvexHttpClient::new(&local.convex_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);
    let local = client
        .local_single_user()
        .await
        .context("Could not start serving the folder")?;
    let grant = if local {
        None
    } else {
        Some(
            client
                .authorize_folder_serve(&run_id, "componentApply")
                .await
                .context("Could not start serving the folder")?,
        )
    };

    let staging = statecraft_sync_core::folder_apply::apply_state_dir("apply-staging", &run_id)?;
    let allowed_prefixes = statecraft_sync_core::folder_apply::derive_ds_source_tree(&root);
    let folder_label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());

    let confirm_root = root.clone();
    let confirm: statecraft_sync_core::folder_apply::ConfirmApply = std::sync::Arc::new(
        move |files: Vec<statecraft_sync_core::folder_apply::PlannedFile>| {
            let label = folder_label.clone();
            let root = confirm_root.clone();
            Box::pin(async move {
                use std::io::IsTerminal as _;
                let payload = apply_confirm_frame(&label, &root, &files);
                println!("confirm {payload}");
                let _ = std::io::stdout().flush();
                // A person running the command in a terminal reads the list
                // with each new file marked, rather than the JSON frame.
                if std::io::stdin().is_terminal() {
                    eprintln!("{}", apply_confirm_text(&label, &root, &files));
                }
                tokio::task::spawn_blocking(|| {
                    let mut line = String::new();
                    match std::io::stdin().read_line(&mut line) {
                        Ok(n) if n > 0 => line.trim() == "approve",
                        _ => false,
                    }
                })
                .await
                .unwrap_or(false)
            })
                as std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        },
    );

    let session = statecraft_sync_core::folder_apply::ApplySession {
        allowed_prefixes,
        staging_dir: staging,
        plan: Vec::new(),
        confirmed: false,
        confirm,
    };

    let Some(grant) = grant else {
        // Local mode: the worker writes its plan and the bodies to a mailbox
        // on this machine, and the same vetting and confirmation run here.
        let mailbox =
            statecraft_sync_core::folder_apply::apply_state_dir("apply-mailbox", &run_id)?;
        statecraft_sync_core::folder_serve::prepare_apply_mailbox(&mailbox)?;
        let canonical = std::fs::canonicalize(&root)
            .with_context(|| format!("resolving folder {}", root.display()))?;
        client
            .record_local_folder(&run_id, "componentApply", &canonical, Some(&mailbox))
            .await
            .context("Could not start serving the folder")?;
        println!("serving");
        let _ = std::io::stdout().flush();
        return tokio::select! {
            result = statecraft_sync_core::folder_serve::apply_via_mailbox(
                &canonical, &run_id, &mailbox, session,
            ) => result,
            why = shutdown => {
                eprintln!("→ stopped waiting for the change ({why})");
                Ok(())
            }
        };
    };

    println!("serving");
    let _ = std::io::stdout().flush();

    tokio::select! {
        result = statecraft_sync_core::folder_serve::serve_folder_run_with_grant_and_mode(
            &client,
            &run_id,
            "componentApply",
            &root,
            grant,
            statecraft_sync_core::folder_apply::ServeMode::Apply(session),
        ) => result,
        why = shutdown => {
            eprintln!("→ stopped serving the folder ({why})");
            Ok(())
        }
    }
}

fn build_local_machine_status_json() -> serde_json::Value {
    use statecraft_sync_core::daemon_status::{self, DaemonState, StartupPhase};
    use statecraft_sync_core::sync_daemon::{StatusSnapshot, WatcherStatus};

    let cli_path = std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string());

    let configured_folder = statecraft_sync_core::settings::load_sync_folder()
        .map(|p| p.display().to_string());
    let live_hb = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid));
    let sync_running = live_hb.is_some();

    let mut snap = if let Some(status) = live_hb {
        if let Some(mut s) = status.status.clone() {
            if status.classify(daemon_status::now_ms(), true) == DaemonState::Wedged {
                s.watcher.degraded = true;
            }
            s
        } else {
            StatusSnapshot {
                signed_in: true,
                email_hint: None,
                deployment_url: None,
                folder: configured_folder.clone(),
                projects: Vec::new(),
                workspaces: Vec::new(),
                auth_expired: false,
                projects_loaded: false,
                startup: status.startup.unwrap_or(StartupPhase::Starting),
                projects_error: None,
                last_sync_at_ms: None,
                watcher: WatcherStatus {
                    running: false,
                    root: None,
                    last_event_age_ms: None,
                    degraded: false,
                    sync_root_missing: false,
                    restarts: 0,
                    panics: 0,
                },
            }
        }
    } else {
        StatusSnapshot {
            signed_in: true,
            email_hint: None,
            deployment_url: None,
            folder: configured_folder.clone(),
            projects: Vec::new(),
            workspaces: Vec::new(),
            auth_expired: false,
            projects_loaded: false,
            startup: StartupPhase::Starting,
            projects_error: None,
            last_sync_at_ms: None,
            watcher: WatcherStatus {
                running: false,
                root: None,
                last_event_age_ms: None,
                degraded: false,
                sync_root_missing: false,
                restarts: 0,
                panics: 0,
            },
        }
    };

    // Reflect a newly saved sync folder immediately while the background sync
    // process is still adopting the SIGUSR1 change.
    if configured_folder.is_some() && snap.folder != configured_folder {
        snap.folder = configured_folder;
        snap.projects_loaded = false;
    }

    let mut out = serde_json::to_value(&snap).unwrap_or_else(|_| serde_json::json!({}));
    if let Some(obj) = out.as_object_mut() {
        obj.insert(
            "sync_process_running".to_string(),
            serde_json::Value::Bool(sync_running),
        );
        obj.insert(
            "cli_path".to_string(),
            cli_path
                .map(serde_json::Value::String)
                .unwrap_or(serde_json::Value::Null),
        );
    }
    out
}

fn signal_running_sync_daemon() {
    use statecraft_sync_core::daemon_status;
    if let Some(status) = daemon_status::read().filter(|s| daemon_status::pid_alive(s.pid)) {
        let _ = daemon_status::signal_sync_now(status.pid);
    }
}

fn cmd_local_machine_status() -> Result<()> {
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

fn cmd_local_set_sync_folder(raw: PathBuf) -> Result<()> {
    std::fs::create_dir_all(&raw)
        .with_context(|| format!("creating sync folder {}", raw.display()))?;
    let canon = raw
        .canonicalize()
        .with_context(|| format!("resolving sync folder {}", raw.display()))?;
    if !canon.is_dir() {
        bail!("Not a folder: {}", canon.display());
    }
    if statecraft_sync_core::folder_serve::is_dangerous_import_root(&canon) {
        bail!("Choose a dedicated sync folder (for example ~/Statecraft), not your home or system root.");
    }
    statecraft_sync_core::settings::choose_sync_folder(&canon)?;
    signal_running_sync_daemon();
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

fn cmd_local_sync_now() -> Result<()> {
    signal_running_sync_daemon();
    println!("{}", serde_json::to_string(&build_local_machine_status_json())?);
    Ok(())
}

fn manifest_install_json(
    manifest: Option<&statecraft_sync_core::live_source::manifest::Manifest>,
) -> serde_json::Value {
    match manifest {
        Some(m) => {
            let aliases: Vec<serde_json::Value> = m
                .aliases
                .iter()
                .map(|a| {
                    let p = match &a.target {
                        statecraft_sync_core::importer::bundler::AliasTarget::Path(p) => p.clone(),
                        statecraft_sync_core::importer::bundler::AliasTarget::Source(_) => {
                            "<inline source>".to_string()
                        }
                    };
                    serde_json::json!({ "name": a.name, "path": p })
                })
                .collect();
            let globals: Vec<String> = m
                .tailwind_build
                .as_ref()
                .map(|t| t.globals_css.iter().map(|p| p.display().to_string()).collect())
                .unwrap_or_default();
            let tw_config = m
                .tailwind_build
                .as_ref()
                .and_then(|t| t.config.as_ref())
                .map(|p| p.display().to_string());
            let tw_mode = m.tailwind_build.as_ref().map(|t| t.mode.clone());
            serde_json::json!({
                "installCwd": m.install.install_cwd,
                "installCommand": m.install.install_command,
                "packageManager": m.install.package_manager,
                "skipInstall": m.install.skip_install,
                "runInstallScripts": m.install.run_install_scripts,
                "workspaceBuildCommand": m.install.workspace_build_command,
                "scssShared": m.scss_shared,
                "scssLoadPaths": m.scss_load_paths,
                "aliases": aliases,
                "tailwindMode": tw_mode,
                "tailwindGlobalsCss": globals,
                "tailwindConfig": tw_config,
            })
        }
        None => serde_json::json!({
            "installCwd": null,
            "installCommand": null,
            "packageManager": null,
            "skipInstall": false,
            "runInstallScripts": false,
            "workspaceBuildCommand": null,
            "scssShared": [],
            "scssLoadPaths": [],
            "aliases": [],
            "tailwindMode": null,
            "tailwindGlobalsCss": [],
            "tailwindConfig": null,
        }),
    }
}

fn cmd_local_live_list() -> Result<()> {
    use statecraft_sync_core::daemon_status;
    use statecraft_sync_core::live_source::manifest::load_manifest as core_load_manifest;
    use statecraft_sync_core::live_source::registry;
    use statecraft_sync_core::live_status;

    let live_workspaces = live_status::read()
        .filter(|l| daemon_status::pid_alive(l.pid))
        .map(|l| l.workspaces)
        .unwrap_or_default();

    let all_registry = registry::read().unwrap_or_default();
    let sync_root = statecraft_sync_core::settings::load_sync_folder();
    let mut seen_pairs: std::collections::HashSet<(String, String)> =
        std::collections::HashSet::new();
    let mut rows: Vec<(String, String, serde_json::Value)> = Vec::new();

    for ws in live_workspaces {
        let workspace_id = ws.workspace_id.clone();
        let workspace_slug = ws.slug.clone();
        let workspace_name = ws.name.clone();
        let ds_folder = ws.ds_folder.clone();
        let status_md_path = ds_folder.join("_status.md").display().to_string();

        for ds in ws.rows {
            if ds.builtin_key.is_some() {
                continue;
            }
            let reg_entry = if ds.is_local {
                all_registry
                    .iter()
                    .find(|e| e.workspace_id == workspace_id && e.slug == ds.slug)
            } else {
                None
            };

            if reg_entry.is_some() {
                seen_pairs.insert((workspace_id.clone(), ds.slug.clone()));
            }

            let row_json = match reg_entry {
                Some(entry) => {
                    let manifest =
                        entry.manifest_abs().and_then(|p| core_load_manifest(&p).ok());
                    let framework = manifest
                        .as_ref()
                        .map(|m| m.build.framework.as_str().to_string())
                        .unwrap_or_else(|| "react".to_string());
                    let entry_display = manifest
                        .as_ref()
                        .map(|m| m.build.entry_abs.display().to_string());
                    let frame_display = manifest
                        .as_ref()
                        .and_then(|m| m.build.frame_abs.as_ref().map(|p| p.display().to_string()));
                    let install = manifest_install_json(manifest.as_ref());

                    serde_json::json!({
                        "designSystemId": ds.id,
                        "workspaceId": workspace_id,
                        "workspaceSlug": workspace_slug,
                        "workspaceName": workspace_name,
                        "slug": ds.slug,
                        "displayName": ds.display_name,
                        "category": "liveOnThisMachine",
                        "sourceKind": ds.source_kind,
                        "framework": framework,
                        "repoRoot": entry.repo_root.display().to_string(),
                        "repoRootExists": entry.repo_root.is_dir(),
                        "entry": entry_display,
                        "frameComponent": frame_display,
                        "install": install,
                        "status": ds.status,
                        "publishedBundle": ds.published_bundle,
                        "foreignPublishObservedAt": ds.foreign_publish_observed_at,
                        "buildPhase": ds.build_phase,
                        "lastBuild": ds.last_build,
                        "yamlPath": ds_folder.join(format!("{}.yaml", ds.slug)).display().to_string(),
                        "statusMdPath": status_md_path,
                        "manifestPath": entry.manifest_abs().map(|p| p.display().to_string()),
                        "createdAt": entry.created_at,
                        "updatedAt": ds.updated_at,
                    })
                }
                None => {
                    let category = if ds.is_local {
                        "liveBuiltElsewhere"
                    } else {
                        "external"
                    };
                    serde_json::json!({
                        "designSystemId": ds.id,
                        "workspaceId": workspace_id,
                        "workspaceSlug": workspace_slug,
                        "workspaceName": workspace_name,
                        "slug": ds.slug,
                        "displayName": ds.display_name,
                        "category": category,
                        "sourceKind": ds.source_kind,
                        "framework": null,
                        "repoRoot": null,
                        "repoRootExists": null,
                        "entry": null,
                        "frameComponent": null,
                        "install": null,
                        "status": ds.status,
                        "publishedBundle": ds.published_bundle,
                        "foreignPublishObservedAt": ds.foreign_publish_observed_at,
                        "buildPhase": ds.build_phase,
                        "lastBuild": ds.last_build,
                        "yamlPath": ds_folder.join(format!("{}.yaml", ds.slug)).display().to_string(),
                        "statusMdPath": status_md_path,
                        "manifestPath": null,
                        "createdAt": null,
                        "updatedAt": ds.updated_at,
                    })
                }
            };
            rows.push((workspace_slug.clone(), ds.slug.clone(), row_json));
        }
    }

    // Surface freshly-registered entries from `live-sources.json` even before
    // the sync process's next `live-status.json` tick lands (or when sync is
    // not currently running).
    for entry in all_registry {
        if seen_pairs.contains(&(entry.workspace_id.clone(), entry.slug.clone())) {
            continue;
        }
        let manifest = entry.manifest_abs().and_then(|p| core_load_manifest(&p).ok());
        let display_name = manifest
            .as_ref()
            .and_then(|m| m.name.clone())
            .unwrap_or_else(|| entry.slug.clone());
        let framework = manifest
            .as_ref()
            .map(|m| m.build.framework.as_str().to_string())
            .unwrap_or_else(|| "react".to_string());
        let entry_display = manifest
            .as_ref()
            .map(|m| m.build.entry_abs.display().to_string());
        let frame_display = manifest
            .as_ref()
            .and_then(|m| m.build.frame_abs.as_ref().map(|p| p.display().to_string()));
        let install = manifest_install_json(manifest.as_ref());
        let fallback_ds_folder = sync_root
            .as_ref()
            .map(|r| r.join("_design-systems"))
            .unwrap_or_else(|| entry.repo_root.clone());

        let row_json = serde_json::json!({
            "designSystemId": "",
            "workspaceId": entry.workspace_id,
            "workspaceSlug": "",
            "workspaceName": "",
            "slug": entry.slug,
            "displayName": display_name,
            "category": "liveOnThisMachine",
            "sourceKind": "live",
            "framework": framework,
            "repoRoot": entry.repo_root.display().to_string(),
            "repoRootExists": entry.repo_root.is_dir(),
            "entry": entry_display,
            "frameComponent": frame_display,
            "install": install,
            "status": null,
            "publishedBundle": null,
            "foreignPublishObservedAt": null,
            "buildPhase": null,
            "yamlPath": fallback_ds_folder.join(format!("{}.yaml", entry.slug)).display().to_string(),
            "statusMdPath": fallback_ds_folder.join("_status.md").display().to_string(),
            "manifestPath": entry.manifest_abs().map(|p| p.display().to_string()),
            "createdAt": entry.created_at,
            "updatedAt": 0.0,
        });
        rows.push((String::new(), entry.slug.clone(), row_json));
    }

    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let values: Vec<serde_json::Value> = rows.into_iter().map(|(_, _, v)| v).collect();
    println!("{}", serde_json::to_string(&values)?);
    Ok(())
}

async fn cmd_local_live_register(
    workspace_id: String,
    slug: String,
    repo_root: PathBuf,
    manifest_path: String,
) -> Result<()> {
    use statecraft_sync_core::live_source::init::{
        init_live as core_init_live, InitLiveArgs as CoreInitLiveArgs,
        ManifestSource as CoreManifestSource,
    };

    let local = LocalSignIn::from_env()?;
    let client = ConvexHttpClient::new(&local.convex_url);
    let tokens = client
        .sign_in_local(&local.secret)
        .await?
        .tokens
        .ok_or_else(|| anyhow::anyhow!("local sign-in returned no tokens"))?;
    let client = client
        .with_token(tokens.token)
        .with_refresh_token(tokens.refresh_token);

    let outcome = core_init_live(CoreInitLiveArgs {
        client: &client,
        workspace_id,
        repo_root,
        slug,
        manifest: CoreManifestSource::Existing {
            manifest_path: PathBuf::from(manifest_path),
        },
    })
    .await?;

    signal_running_sync_daemon();

    let out = serde_json::json!({
        "designSystemId": outcome.design_system_id,
        "slug": outcome.slug,
        "alreadyInitialised": outcome.already_initialised,
        "manifestPath": outcome.manifest_path,
        "generatedManifest": outcome.generated_manifest,
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

fn cmd_local_live_build(workspace_id: &str, slug: &str) -> Result<()> {
    let touched =
        statecraft_sync_core::live_source::manual_trigger::touch_entry_for_slug(workspace_id, slug)?;
    let out = serde_json::json!({
        "touchedPath": touched.display().to_string(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

/// Run an offered setup command for a registered design system. Nothing runs
/// unless `setup_command::prepare_registered` rebuilds the same command from
/// the repo's declared fields.
/// What a setup command is run for.
enum SetupTarget {
    /// A design system registered on this computer.
    Registered { workspace: String, slug: String },
    /// A folder import that is not registered yet, with the manifest it
    /// built with.
    Import { manifest: PathBuf, repo_root: PathBuf },
}

async fn cmd_local_run_setup_command(target: &SetupTarget, command: &str, cwd: &Path) -> Result<()> {
    use statecraft_sync_core::setup_command;
    let (cmd, manifest) = match target {
        SetupTarget::Registered { workspace, slug } => {
            setup_command::prepare_registered(workspace, slug, command, cwd)
        }
        SetupTarget::Import { manifest, repo_root } => {
            setup_command::prepare_import_run(manifest, repo_root, command, cwd)
        }
    }
    .map_err(anyhow::Error::msg)?;
    let ok = setup_command::run(&cmd, &manifest, |line| println!("out {line}"))
        .await
        .with_context(|| format!("starting `{}` in {}", cmd.command, cmd.cwd.display()))?;
    if !ok {
        println!("done failed");
        std::process::exit(1);
    }
    println!("done ok");
    if let SetupTarget::Registered { workspace, slug } = target {
        if let Err(err) = manual_trigger::touch_entry_for_slug(workspace, slug) {
            eprintln!("The command worked, but the build did not start again: {err:#}");
        }
    }
    Ok(())
}

async fn clear_personal_dev_server_when_no_daemon(workspace_id: &str, slug: &str) {
    if statecraft_sync_core::sync_lock::current_holder().is_some() {
        return;
    }
    let Ok(client) = signed_in_client() else { return };
    if let Ok(Some(meta)) = client.get_design_system_meta_by_slug(workspace_id, slug).await {
        let _ = client.set_dev_server(&meta.id, None).await;
    }
}

async fn cmd_local_live_unregister(workspace_id: &str, slug: &str) -> Result<()> {
    let outcome = statecraft_sync_core::live_source::manage::unregister_live(workspace_id, slug)?;
    signal_running_sync_daemon();
    // The JSON line on stdout is the result. A dev server that did not stop
    // is reported on stderr and does not fail the removal.
    if let Err(err) = statecraft_sync_core::importer::dev_server::stop_for_removed_source(workspace_id, slug).await {
        eprintln!("{err:#}");
    }
    clear_personal_dev_server_when_no_daemon(workspace_id, slug).await;
    let out = serde_json::json!({
        "registryRemoved": outcome.registry_removed,
        "repoRoot": outcome.registry_entry.repo_root.display().to_string(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

async fn cmd_local_change_request_cli(host: &str) -> Result<()> {
    use statecraft_sync_core::change_request_cli::{check, ChangeRequestHost};
    let host = ChangeRequestHost::parse(host)
        .ok_or_else(|| anyhow::anyhow!("Expected --host github or --host gitlab"))?;
    println!("{}", serde_json::to_string(&check(host).await)?);
    Ok(())
}

fn cmd_local_manifest_slug(manifest: &Path) -> Result<()> {
    let slug = statecraft_sync_core::live_source::manifest::read_slug(manifest)?;
    println!("{}", serde_json::json!({ "slug": slug }));
    Ok(())
}

fn cmd_local_check_open_path(raw: &Path) -> Result<()> {
    let canon = raw
        .canonicalize()
        .with_context(|| format!("path does not exist: {}", raw.display()))?;

    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    if let Some(sync) = statecraft_sync_core::settings::load_sync_folder() {
        if let Ok(c) = sync.canonicalize() {
            allowed_roots.push(c);
        }
    }
    if let Ok(live_entries) = statecraft_sync_core::live_source::registry::read() {
        for e in live_entries {
            if let Ok(c) = e.repo_root.canonicalize() {
                allowed_roots.push(c);
            }
        }
    }
    if let Ok(folder_entries) = statecraft_sync_core::folder_sources::read() {
        for e in folder_entries {
            if let Ok(c) = e.root.canonicalize() {
                allowed_roots.push(c);
            }
        }
    }

    let permitted = allowed_roots.iter().any(|root| canon.starts_with(root));
    if !permitted {
        bail!("Path is outside Statecraft's configured sync folder and registered repositories.");
    }

    let out = serde_json::json!({
        "path": canon.display().to_string(),
        "isDir": canon.is_dir(),
    });
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

async fn cmd_local_run_agent(
    run_id: Option<String>,
    client: String,
    folder: Option<PathBuf>,
    workspace: Option<String>,
    task_json: Option<String>,
) -> Result<()> {
    use std::io::Write;
    use statecraft_sync_core::local_agent_run::{
        start, stop_own_process_group, LocalAgentRunState, LocalAgentTaskOptions, StartAgentImportSpec,
    };

    let task: LocalAgentTaskOptions = match task_json.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => serde_json::from_str(raw).context("parsing --task-json")?,
        None => LocalAgentTaskOptions::default(),
    };

    let emit = std::sync::Arc::new(|snap: &statecraft_sync_core::local_agent_run::LocalAgentRunSnapshot| {
        if let Ok(line) = serde_json::to_string(snap) {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "snapshot {line}");
            let _ = out.flush();
        }
    });

    let (handle, mut fut) = start(StartAgentImportSpec {
        run_id,
        client_id: client,
        folder,
        workspace_ref: workspace,
        task,
        statecraft_bin: None,
        on_update: Some(emit),
        // The agent shares this command's process group. The editor starts
        // this command in a new group and stops the whole group on cancel.
        // A code handoff on a copy is the exception: its agent gets a group
        // of its own, which a cancel or SIGTERM stops.
        own_process_group: false,
        // A code handoff to a local folder waits for `approve`,
        // `approve-overwrite` or `decline` on standard input (see below).
        confirm_write_back: None,
    })?;
    let handle = std::sync::Arc::new(handle);

    // The answer to a code handoff's approval screen arrives on standard
    // input, one word per line. The editor's server relays it. When standard
    // input closes, the changes are declined, so a run with nobody to answer
    // never writes to the folder.
    {
        let handle = std::sync::Arc::clone(&handle);
        std::thread::spawn(move || {
            use statecraft_sync_core::handoff_copy::WriteBackDecision;
            let stdin = std::io::stdin();
            let mut line = String::new();
            loop {
                line.clear();
                match stdin.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        handle.respond(WriteBackDecision::Decline);
                        return;
                    }
                    Ok(_) => {
                        if let Some(decision) = WriteBackDecision::parse_line(&line) {
                            handle.respond(decision);
                        }
                    }
                }
            }
        });
    }

    // SIGTERM or SIGINT cancels the run: the agent is stopped, then this
    // command exits. Without this, stopping the command left the agent running.
    // A run cancelled in Statecraft ends by itself (`watch_run_for_cancel`).
    // Either way, a cancelled run then stops what is left of this command's
    // process group, such as the agent's MCP server and shell commands.
    let code = tokio::select! {
        _ = &mut fut => {
            if handle.snapshot().state == LocalAgentRunState::Cancelled {
                let _ = std::io::stdout().flush();
                stop_own_process_group();
            }
            return Ok(());
        }
        code = stop_signal() => code,
    };
    handle.cancel();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), &mut fut).await;
    let _ = std::io::stdout().flush();
    stop_own_process_group();
    std::process::exit(code);
}

/// Wait for SIGTERM or SIGINT (Ctrl+C on Windows). Returns the exit code for
/// a process stopped by that signal.
async fn stop_signal() -> i32 {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(mut term), Ok(mut int)) => tokio::select! {
                _ = term.recv() => 128 + 15,
                _ = int.recv() => 128 + 2,
            },
            _ => std::future::pending().await,
        }
    }
    #[cfg(not(unix))]
    {
        match tokio::signal::ctrl_c().await {
            Ok(()) => 130,
            Err(_) => std::future::pending().await,
        }
    }
}

/// The sync folder for this run. An explicit folder is created if needed,
/// canonicalised and persisted to `settings.json`, so the next `import` or
/// `project create`, and the desktop app, use the same root. Otherwise the
/// stored one, and for `--local` `~/Statecraft` (outside the folders macOS
/// asks permission for), persisted the same way.
fn resolve_sync_folder(folder: Option<PathBuf>, local: bool) -> Result<PathBuf> {
    let (folder, persist) = match folder {
        Some(f) => (f, true),
        None => match statecraft_sync_core::settings::load_sync_folder() {
            Some(f) => (f, false),
            None if local => {
                let home = directories::BaseDirs::new()
                    .context("no home directory")?
                    .home_dir()
                    .to_path_buf();
                (home.join("Statecraft"), true)
            }
            None => bail!(
                "no sync folder configured — pass one (`statecraft sync <folder>`) or set it \
                 with `statecraft config set sync-folder <folder>`"
            ),
        },
    };
    // Only a folder named just now may be created. A saved one that is missing
    // was moved, or its drive is not connected: sync pauses until it is back.
    if !persist && !folder.exists() {
        return Ok(folder);
    }
    let folder = folder
        .canonicalize()
        .or_else(|_| -> std::io::Result<PathBuf> {
            std::fs::create_dir_all(&folder)?;
            folder.canonicalize()
        })
        .with_context(|| format!("resolving {}", folder.display()))?;
    if persist {
        if let Err(err) = statecraft_sync_core::settings::choose_sync_folder(&folder) {
            warn!("persisting sync folder to settings.json failed: {err:#}");
        }
    }
    Ok(folder)
}

/// Resolves when this process should stop: SIGINT, SIGTERM, or (with
/// `exit_with_parent`) the parent going away, which on Unix shows up as being
/// reparented.
///
/// Not an `async fn`: the signal handlers are installed here, when it is
/// called, rather than on first poll. Until a handler exists SIGTERM has its
/// default action, which kills the process without the cleanup below.
fn sync_shutdown_signal(
    exit_with_parent: bool,
) -> impl std::future::Future<Output = &'static str> {
    #[cfg(unix)]
    let signals = {
        use tokio::signal::unix::{signal, SignalKind};
        match (signal(SignalKind::terminate()), signal(SignalKind::interrupt())) {
            (Ok(term), Ok(int)) => Some((term, int)),
            _ => None,
        }
    };
    #[cfg(unix)]
    let parent = std::os::unix::process::parent_id();
    async move {
        let parent_gone = async move {
            if !exit_with_parent {
                return std::future::pending::<()>().await;
            }
            #[cfg(unix)]
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                if std::os::unix::process::parent_id() != parent {
                    return;
                }
            }
            #[cfg(not(unix))]
            std::future::pending::<()>().await
        };
        #[cfg(unix)]
        if let Some((mut term, mut int)) = signals {
            return tokio::select! {
                _ = term.recv() => "SIGTERM",
                _ = int.recv() => "SIGINT",
                _ = parent_gone => "parent exited",
            };
        }
        tokio::select! {
            _ = tokio::signal::ctrl_c() => "interrupt",
            _ = parent_gone => "parent exited",
        }
    }
}

/// Run folder sync until told to stop. Hosts the same supervisor as the
/// desktop app (`sync_daemon::SyncDaemon`), so a terminal, the local stack's
/// child and the desktop app all sync identically.
///
/// Talks to other processes through files and signals only:
/// `daemon-status.json` (heartbeat, with the project list), `live-status.json`
/// (design-system rows), `sync.lock` (one sync per machine), and SIGUSR1,
/// which means "sync now", including adopting a folder change in
/// `settings.json`.
async fn cmd_sync(folder: Option<PathBuf>, opts: SyncOptions) -> Result<()> {
    use statecraft_sync_core::sync_daemon::{SyncDaemon, SyncHooks};
    use std::sync::Arc;

    // Before any watcher or socket: a launchd-started parent passes on a soft
    // limit of 256 open files, which a large sync root exhausts.
    let _ = statecraft_sync_core::fd_limit::raise_open_file_limit();

    let local = if opts.local { Some(Arc::new(LocalSignIn::from_env()?)) } else { None };
    let folder = resolve_sync_folder(folder, opts.local)?;
    let daemon = Arc::new(SyncDaemon::new());
    let shutdown = sync_shutdown_signal(opts.exit_with_parent);
    tokio::pin!(shutdown);

    // One sync per machine. A terminal user is told who has it; the local
    // stack's child waits, because the stack restarts it anyway and a desktop
    // app that is still handing over will let go.
    loop {
        match daemon.claim_sync_lock(&folder) {
            Ok(()) => break,
            Err(err) => {
                let Some(held) = err.downcast_ref::<statecraft_sync_core::sync_lock::Held>() else {
                    return Err(err);
                };
                if !opts.local {
                    bail!("{held}. Stop it before starting another.");
                }
                warn!("{held}; waiting for it to stop");
                tokio::select! {
                    reason = &mut shutdown => {
                        info!("stopping before sync started ({reason})");
                        return Ok(());
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_secs(10)) => {}
                }
            }
        }
    }
    statecraft_sync_core::daemon_status::write_starting(Some(folder.display().to_string()));

    let stored = match &local {
        Some(l) => l.sign_in().await.context("signing in to the local stack")?,
        None => match auth::load()? {
            Some(a) if !a.expired => a,
            Some(_) => bail!("Session expired. Run `statecraft login` to re-authenticate."),
            None => bail!("Not signed in. Run `statecraft login` first."),
        },
    };

    let live_changed = Arc::new(tokio::sync::Notify::new());
    let auth_gone = Arc::new(tokio::sync::Notify::new());
    {
        let live_changed = Arc::clone(&live_changed);
        let auth_gone = Arc::clone(&auth_gone);
        daemon.set_hooks(SyncHooks {
            on_state_change: Some(Arc::new(move || live_changed.notify_one())),
            on_health_change: None,
            on_auth_gone: Some(Arc::new(move || auth_gone.notify_one())),
        });
    }

    daemon.set_auth(Some(stored)).await;
    daemon.set_folder(Some(folder.clone())).await;
    println!("Syncing {}.", folder.display());

    let mut tasks = tokio::task::JoinSet::new();
    // The first pass runs as a task so a SIGTERM during a long first
    // materialisation still reaches the cleanup below.
    {
        let daemon = Arc::clone(&daemon);
        let folder = folder.clone();
        tasks.spawn(async move {
            if let Err(err) = daemon.start_engines(folder).await {
                // Not fatal: the discovery loop retries every tick.
                warn!("first sync pass failed: {err:#}");
            }
        });
    }
    tasks.spawn(Arc::clone(&daemon).run_discovery_loop());
    tasks.spawn(Arc::clone(&daemon).run_health_loop());
    tasks.spawn(Arc::clone(&daemon).run_live_status_writer(Arc::clone(&live_changed)));
    live_changed.notify_one();

    // A session the server ended. With `--local` sign in again, which is the
    // whole of what the local user's session is for. Otherwise say so and
    // pick up a fresh `statecraft login` when one lands.
    {
        let daemon = Arc::clone(&daemon);
        let local = local.clone();
        let auth_gone = Arc::clone(&auth_gone);
        tasks.spawn(async move {
            loop {
                tokio::select! {
                    _ = auth_gone.notified() => {}
                    _ = tokio::time::sleep(std::time::Duration::from_secs(8)) => {}
                }
                if daemon.signed_in().await {
                    continue;
                }
                let fresh = match &local {
                    Some(l) => match l.sign_in().await {
                        Ok(a) => Some(a),
                        Err(err) => {
                            warn!("signing in to the local stack again failed: {err:#}");
                            None
                        }
                    },
                    None => match auth::load() {
                        Ok(Some(a)) if !a.expired => Some(a),
                        _ => {
                            warn!("Session expired. Run `statecraft login` to resume syncing.");
                            None
                        }
                    },
                };
                if let Some(a) = fresh {
                    info!("signed in again; resuming sync");
                    daemon.set_auth(Some(a)).await;
                    if let Some(folder) = daemon.folder().await {
                        if let Err(err) = daemon.start_engines(folder).await {
                            warn!("restarting sync after sign-in failed: {err:#}");
                        }
                    }
                }
            }
        });
    }

    // SIGUSR1: "sync now". Also how a folder change in settings.json is
    // adopted without waiting for the health loop's anti-thrash floor.
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let daemon = Arc::clone(&daemon);
        match signal(SignalKind::user_defined1()) {
            Ok(mut usr1) => {
                tasks.spawn(async move {
                    while usr1.recv().await.is_some() {
                        info!("SIGUSR1: syncing now");
                        let daemon = Arc::clone(&daemon);
                        tokio::spawn(async move {
                            if let Err(err) = daemon.sync_now().await {
                                warn!("sync now failed: {err:#}");
                            }
                            daemon.write_heartbeat().await;
                        });
                    }
                });
            }
            Err(err) => warn!("cannot listen for SIGUSR1: {err}"),
        }
    }

    println!("Sync running. Edit files here or in the browser — changes propagate.");
    println!("Deleting a project in the browser removes its files here. Restoring it from Trash brings them back.");
    println!("Deleting a project folder or a frame's file here moves it to Trash for everyone in the workspace.");
    println!("Press Ctrl+C to stop.");

    let reason = (&mut shutdown).await;
    info!("stopping sync ({reason})");
    // Stop the loops first, so nothing restarts an engine or rewrites the
    // heartbeat behind the teardown.
    tasks.abort_all();
    // Builds get 3s to wind down, then are killed with their process group, so
    // vite's sass grandchildren do not outlive us. Everything is bounded: the
    // local stack waits 10s before it sends SIGKILL.
    daemon.shutdown_in_flight_builds(std::time::Duration::from_secs(3)).await;
    if tokio::time::timeout(std::time::Duration::from_secs(5), daemon.stop_all())
        .await
        .is_err()
    {
        warn!("stopping the engines took longer than 5s; exiting anyway");
    }
    statecraft_sync_core::daemon_status::clear();
    statecraft_sync_core::live_status::clear();
    info!("bye");
    Ok(())
}

/// Names of every setting `statecraft config` knows about. Add new keys here
/// and in the four dispatch helpers below. The `list` verb iterates this slice,
/// so the surface stays consistent across `get`, `set`, `unset` and `list`.
const KNOWN_CONFIG_KEYS: &[&str] = &["sync-folder", "deployment"];

fn unknown_config_key(key: &str) -> ! {
    eprintln!(
        "unknown setting key '{key}'. Supported keys: {}",
        KNOWN_CONFIG_KEYS.join(", ")
    );
    std::process::exit(2);
}

fn cmd_config_get(key: &str) -> Result<()> {
    match key {
        "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
            Some(p) => {
                println!("{}", p.display());
                Ok(())
            }
            None => {
                eprintln!("sync-folder is not set");
                std::process::exit(1);
            }
        },
        "deployment" => match statecraft_sync_core::deployment::load_override() {
            Some(o) => {
                println!("{}", serde_json::to_string_pretty(&o)?);
                Ok(())
            }
            None => {
                eprintln!("deployment is not set (using {})", statecraft_sync_core::deployment::convex_url());
                std::process::exit(1);
            }
        },
        _ => unknown_config_key(key),
    }
}

fn cmd_config_set(key: &str, value: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            let raw = PathBuf::from(value);
            let folder = raw
                .canonicalize()
                .or_else(|_| -> std::io::Result<PathBuf> {
                    std::fs::create_dir_all(&raw)?;
                    raw.canonicalize()
                })
                .with_context(|| format!("resolving {}", raw.display()))?;
            statecraft_sync_core::settings::choose_sync_folder(&folder)?;
            println!("sync-folder = {}", folder.display());
            Ok(())
        }
        "deployment" => {
            let _ = value;
            bail!("`deployment` is set by `statecraft local start`. Use `statecraft login --server <editor URL>` to use a team server, or `statecraft local start` for this machine.");
        }
        _ => unknown_config_key(key),
    }
}

fn cmd_config_unset(key: &str) -> Result<()> {
    match key {
        "sync-folder" => {
            statecraft_sync_core::settings::clear_sync_folder()?;
            println!("sync-folder unset");
            Ok(())
        }
        "deployment" => {
            statecraft_sync_core::deployment::clear_override()?;
            println!(
                "deployment unset (now {}). Run `statecraft login` to sign in there.",
                statecraft_sync_core::deployment::convex_url()
            );
            Ok(())
        }
        _ => unknown_config_key(key),
    }
}

fn cmd_config_list() -> Result<()> {
    for key in KNOWN_CONFIG_KEYS {
        match *key {
            "sync-folder" => match statecraft_sync_core::settings::load_sync_folder() {
                Some(p) => println!("sync-folder = {}", p.display()),
                None => println!("sync-folder = (not set)"),
            },
            "deployment" => match statecraft_sync_core::deployment::load_override() {
                Some(o) => println!("deployment = {}", o.convex_url),
                None => println!("deployment = (not set)"),
            },
            other => {
                // Defensive — if a key joins the KNOWN list but isn't wired
                // here, surface it loudly instead of silently skipping.
                println!("{other} = (no reader wired)");
            }
        }
    }
    Ok(())
}

fn rprompt(msg: &str) -> Result<String> {
    use std::io::{self, Write};
    print!("{msg}");
    io::stdout().flush().ok();
    let mut buf = String::new();
    io::stdin().read_line(&mut buf).context("stdin")?;
    Ok(buf.trim().to_string())
}

fn cmd_mcp_status(json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::status(None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("MCP server command: {} mcp", status.command);
    for c in &status.clients {
        let state = if c.installed {
            "connected"
        } else if c.detected {
            "detected (not configured)"
        } else {
            "not detected"
        };
        println!("  {:<16} {:<27} {}", c.label, state, c.config_path);
    }
    Ok(())
}

fn cmd_mcp_install(client: Option<&str>, json: bool) -> Result<()> {
    let status = statecraft_sync_core::mcp_config::install(client, None)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    println!("Configured `{} mcp`:", status.command);
    for c in status.clients.iter().filter(|c| c.installed) {
        println!("  {:<16} {}", c.label, c.config_path);
    }
    Ok(())
}

async fn resolve_mcp_client() -> Result<ConvexHttpClient> {
    ensure_cli_session(&Cmd::Mcp { command: None }).await;
    signed_in_client()
}

/// `statecraft mcp`: hybrid newline-delimited JSON-RPC server on stdin and
/// stdout (the MCP stdio transport). Local design-system inspection, bundling,
/// headless component rendering, and live publishing run in-process on this
/// machine; project and state tools forward to the active deployment's
/// `mcp:rpc` action. Logs go to stderr, since stdout belongs to the protocol.
async fn cmd_mcp() -> Result<()> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    // Started for a code handoff on a copy of the user's folder: only the
    // tools that cannot run repository code are listed or run.
    let handoff_copy = mcp_local::started_for_handoff_copy();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let message: serde_json::Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(_) => {
                let reply = serde_json::json!({
                    "jsonrpc": "2.0", "id": null,
                    "error": { "code": -32700, "message": "Parse error" },
                });
                stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                stdout.flush().await?;
                continue;
            }
        };
        let id = message.get("id").cloned();
        let method = message
            .get("method")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("");

        if method == "tools/call" {
            let name = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if let Some(refused) = mcp_local::refuse_tool_call(name, handoff_copy) {
                if let Some(id) = id {
                    let reply = serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": refused });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        // Local repository design-system tools execute directly on this machine.
        if method == "tools/call" {
            if let Some(tool_name) = message
                .get("params")
                .and_then(|p| p.get("name"))
                .and_then(serde_json::Value::as_str)
                .filter(|n| mcp_local::is_local_tool(n))
            {
                let empty_obj = serde_json::json!({});
                let args = message
                    .get("params")
                    .and_then(|p| p.get("arguments"))
                    .unwrap_or(&empty_obj);
                let result = mcp_local::call_local_tool(
                    tool_name,
                    args,
                    resolve_mcp_client(),
                    signal_running_sync_daemon,
                )
                .await;
                if let Some(id) = id {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": result,
                    });
                    stdout.write_all(format!("{reply}\n").as_bytes()).await?;
                    stdout.flush().await?;
                }
                continue;
            }
        }

        let remote_result = match resolve_mcp_client().await {
            Ok(client) => {
                client
                    .action("mcp:rpc", serde_json::json!({ "message": message }))
                    .await
            }
            Err(err) => Err(err),
        };

        let reply = match remote_result {
            Ok(v) if v.is_null() => None,
            // Convex numbers are doubles, so an id of 1 comes back as 1.0.
            // Echo the caller's own id, which is what JSON-RPC requires.
            Ok(mut v) => {
                if let (Some(obj), Some(id)) = (v.as_object_mut(), id.clone()) {
                    obj.insert("id".into(), id);
                }
                let v = match method {
                    // The import instructions name tools a handoff on a copy refuses.
                    "initialize" if handoff_copy => v,
                    "initialize" => mcp_local::augment_initialize_reply(v),
                    "tools/list" => {
                        mcp_local::filter_tools_list_reply(mcp_local::augment_tools_list_reply(v), handoff_copy)
                    }
                    _ => v,
                };
                Some(v)
            }
            Err(err) => match method {
                // Keep the MCP stdio server alive even when an IDE spawns it
                // before `Statecraft.app`, `statecraft local start`, or
                // `statecraft login` has established a session.
                "initialize" => {
                    id.map(|id| mcp_local::local_initialize_reply(id, message.get("params")))
                }
                "tools/list" => id.map(|id| {
                    let reply = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": { "tools": mcp_local::local_tool_definitions() },
                    });
                    mcp_local::filter_tools_list_reply(reply, handoff_copy)
                }),
                "ping" => id.map(|id| {
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {},
                    })
                }),
                _ => {
                    if id.is_some() {
                        eprintln!("statecraft mcp: {err:#}");
                    }
                    // A notification has no id and gets no reply, even on failure.
                    id.map(|id| {
                        serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "error": { "code": -32603, "message": format!("{err:#}") },
                        })
                    })
                }
            },
        };
        if let Some(reply) = reply {
            stdout.write_all(format!("{reply}\n").as_bytes()).await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

/// Auth-wrapped Convex client bootstrap. Lifts the same boilerplate that
/// `cmd_sync` does so the new subcommands aren't forced to duplicate it.
fn signed_in_client() -> Result<ConvexHttpClient> {
    let stored = auth::load()?.ok_or_else(|| {
        anyhow::anyhow!("Not signed in. Run `statecraft login` first.")
    })?;
    // `expired` alongside a refresh token on disk is not terminal. The marker
    // is written by the tray, in a different process, and before issue #248 a
    // lost refresh race was enough to set it, so a machine can carry the flag
    // while a good token pair sits beside it. Build the client and let the
    // proactive-refresh path in `call()` settle it: success clears the flag via
    // the persist callback, and a real rejection comes back through
    // `friendly_auth_error` with the same "run `statecraft login`" advice this
    // branch gives.
    if stored.expired && stored.refresh_token.is_none() {
        // Nothing left to refresh with, so the session really has ended.
        // "Not signed in" would still be wrong, since their old credentials are
        // on disk, so report the time delta instead, which they can correlate
        // with whatever they were doing.
        let ago = stored
            .expired_at_ms
            .map(|t| {
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or(0.0);
                let dur_ms = (now - t).max(0.0);
                format_age_ms(dur_ms)
            })
            .unwrap_or_else(|| "earlier".to_string());
        anyhow::bail!(
            "Session expired {ago}. Run `statecraft login` to re-authenticate.",
        );
    }
    let stored_url = stored.deployment_url.clone();
    Ok(ConvexHttpClient::new(stored_url)
        .with_token(stored.token.clone())
        .with_refresh_token(stored.refresh_token.clone())
        .with_persist_callback(auth::persist_refresh_callback())
        .with_load_callback(auth::load_callback()))
}

/// `statecraft auth status` — a local-only report on both credential stores.
///
/// Deliberately reads both the CLI's and the desktop app's files, and names the
/// build variant and deployment. Each of those has been a silent mismatch at
/// some point: a dev CLI on `$PATH` talking to the dev deployment while the prod
/// app was the one in use, or a credential nothing had refreshed in two days
/// sitting beside a fresh one in the other state directory. None of it was
/// visible from any command.
///
/// Never hits the network. Expiry lives in the JWT's own `exp` claim, and a
/// diagnostic that needed a working session to report a broken session would
/// fail exactly when it is needed.
/// Report the running daemon's sync health from its heartbeat file.
///
/// Reads `settings.json` itself rather than trusting the daemon's copy, so the
/// two can be compared. A daemon watching a different folder from the configured
/// one is the failure this verb exists for, and it is invisible from either side
/// alone.
///
/// Exits 0 when sync is working and 1 otherwise, so it is scriptable.
fn cmd_sync_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::daemon_status::{self, DaemonState};

    let configured = statecraft_sync_core::settings::load_sync_folder();
    let status = daemon_status::read();
    let state = match &status {
        Some(s) => s.classify(daemon_status::now_ms(), daemon_status::pid_alive(s.pid)),
        None => DaemonState::NotRunning,
    };
    let mismatch = status
        .as_ref()
        .is_some_and(|s| s.root_mismatch(configured.as_deref()));
    // Which deployment this machine is set to, and whether the running sync
    // is talking to it. A switch between this machine and a team server
    // restarts sync, so a mismatch means the old process is still running.
    let team = statecraft_sync_core::deployment::team_server();
    let configured_convex = statecraft_sync_core::deployment::convex_url();
    let synced_convex = status
        .as_ref()
        .and_then(|s| s.status.as_ref())
        .and_then(|snap| snap.deployment_url.clone());
    let server_mismatch = synced_convex
        .as_deref()
        .is_some_and(|u| u.trim_end_matches('/') != configured_convex.trim_end_matches('/'));

    if as_json {
        let mut payload = serde_json::json!({
            "state": state,
            "settingsSyncFolder": configured.map(|p| p.display().to_string()),
            "rootMismatch": mismatch,
            "server": team.as_ref().map(|o| o.site_url.clone()),
            "serverMismatch": server_mismatch,
        });
        if let Some(s) = &status {
            payload["daemon"] = serde_json::to_value(s)?;
        }
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return exit_for(state);
    }

    let server_line = match &team {
        Some(o) => format!("{}   (team server)", o.site_url),
        None => "this machine".to_string(),
    };
    let Some(s) = status else {
        println!("Statecraft daemon: not running (no heartbeat)");
        println!("  Server         {server_line}");
        if let Some(folder) = configured {
            println!("  Sync folder    {}", folder.display());
        }
        if let Some(advice) = state.advice() {
            println!("  → {advice}");
        }
        return exit_for(state);
    };

    let headline = match state {
        DaemonState::NotRunning => "not running (stale heartbeat, process gone)".to_string(),
        DaemonState::Wedged => format!("WEDGED (pid {}, {} {})", s.pid, s.variant, s.version),
        DaemonState::Degraded => format!("degraded (pid {}, {} {})", s.pid, s.variant, s.version),
        DaemonState::Running => format!("running (pid {}, {} {})", s.pid, s.variant, s.version),
    };
    println!("Statecraft daemon: {headline}");
    // Once the daemon is gone or wedged, everything below is what it last
    // reported, not what is true now. Saying so keeps a line like "file
    // watching ok" from reading as reassurance about a process that is dead.
    if matches!(state, DaemonState::NotRunning | DaemonState::Wedged) {
        println!("  (last reported before it stopped responding)");
    }

    let configured_str = configured
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "(not set)".into());
    match (server_mismatch, synced_convex.as_deref()) {
        (true, Some(synced)) => println!("  Server         {server_line}   ← MISMATCH (syncing {synced})"),
        _ => println!("  Server         {server_line}"),
    }
    println!("  Sync folder    {configured_str}   (settings.json)");
    match (&s.watcher_root, mismatch) {
        (Some(root), true) => println!("  Watching       {root}   ← MISMATCH"),
        (Some(root), false) => println!("  Watching       {root}"),
        (None, _) => println!("  Watching       (no watcher)"),
    }

    let watching = if s.sync_root_missing {
        "MISSING — the sync folder is gone or unwritable".to_string()
    } else if !s.watcher_running {
        "STOPPED — no file watcher is running".to_string()
    } else if s.watcher_degraded {
        format!(
            "DEGRADED — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    } else {
        format!(
            "ok — last filesystem event {}",
            s.last_event_age_ms.map(human_ms).unwrap_or_else(|| "never".into()),
        )
    };
    println!(
        "  File watching  {watching} ({} restart{}, {} panic{})",
        s.watcher_restarts,
        if s.watcher_restarts == 1 { "" } else { "s" },
        s.watcher_panics,
        if s.watcher_panics == 1 { "" } else { "s" },
    );

    let heartbeat = human_ms(daemon_status::now_ms().saturating_sub(s.updated_at_ms));
    println!(
        "  Projects       {} synced in {} workspace{} · heartbeat {heartbeat}",
        s.projects,
        s.workspaces,
        if s.workspaces == 1 { "" } else { "s" },
    );
    // Only while it means something. Printing "Startup ready" on every healthy
    // daemon forever would make the one line that matters harder to spot.
    if let Some(phase) = s.startup.filter(|p| *p != daemon_status::StartupPhase::Ready) {
        println!("  Startup        {}", phase.describe());
        if !phase.services_builds() {
            println!(
                "  → Not yet listening for builds. `live build --wait` will wait \
                 rather than fail; give it a few seconds."
            );
        }
    }
    if !s.signed_in || s.auth_expired {
        println!(
            "  Session        {}",
            if s.auth_expired { "expired — sign in again" } else { "signed out" },
        );
    }
    if mismatch {
        println!(
            "  → The daemon is watching a different folder than the one configured. \
             Edits in the configured folder are not syncing."
        );
    }
    if server_mismatch {
        println!(
            "  → The daemon is syncing a different server than the one configured. \
             Quit and relaunch Statecraft."
        );
    }
    if let Some(advice) = state.advice() {
        println!("  → {advice}");
    }
    exit_for(state)
}

/// Exit 0 only when sync is genuinely working. `process::exit` rather than a
/// returned error so a degraded daemon isn't reported as a CLI failure.
fn exit_for(state: statecraft_sync_core::daemon_status::DaemonState) -> Result<()> {
    if state.is_ok() {
        Ok(())
    } else {
        std::process::exit(1);
    }
}

/// Coarse "how long ago", for a status line a human reads at a glance.
fn human_ms(ms: u64) -> String {
    let secs = ms / 1000;
    if secs < 60 {
        format!("{secs}s ago")
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else {
        format!("{}h{}m ago", secs / 3600, (secs % 3600) / 60)
    }
}

fn cmd_auth_status(as_json: bool) -> Result<()> {
    use statecraft_sync_core::build_info;

    let state_dir = auth::state_dir()?;
    let describe = |store: auth::Store| -> Option<serde_json::Value> {
        let stored = auth::load_from(store).ok().flatten()?;
        let exp = statecraft_sync_core::convex_client::jwt_exp_seconds(&stored.token);
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Some(serde_json::json!({
            "deploymentUrl": stored.deployment_url,
            "userId": stored.user_id,
            "hasRefreshToken": stored.refresh_token.is_some(),
            "expiredMarker": stored.expired,
            "tokenExpiresAtSeconds": exp,
            "tokenExpiresInSeconds": exp.map(|e| e as i64 - now as i64),
        }))
    };

    let cli = describe(auth::Store::Cli);
    let tray = describe(auth::Store::Tray);

    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "version": env!("CARGO_PKG_VERSION"),
                "buildVariant": build_info::BUILD_VARIANT,
                "stateDir": state_dir.display().to_string(),
                "defaultDeploymentUrl": statecraft_sync_core::deployment::convex_url(),
                "localDeployment": statecraft_sync_core::deployment::is_local(),
                "cli": cli,
                "desktopApp": tray,
            }))?,
        );
        return Ok(());
    }

    println!(
        "statecraft {} ({} build)",
        env!("CARGO_PKG_VERSION"),
        build_info::BUILD_VARIANT,
    );
    println!("State directory  {}", state_dir.display());
    println!();

    let render = |label: &str, file: &str, row: &Option<serde_json::Value>| {
        println!("{label}  ({file})");
        let Some(row) = row else {
            println!("  Not signed in");
            println!();
            return;
        };
        println!(
            "  Deployment     {}",
            row["deploymentUrl"].as_str().unwrap_or("(unknown)"),
        );
        // Blank for ticket-redeemed sessions: the userId lives inside the JWT
        // and `StoredAuth.user_id` is only ever a display hint. Skip rather
        // than print a dangling label.
        match row["userId"].as_str() {
            Some(uid) if !uid.is_empty() => println!("  User           {uid}"),
            _ => {}
        }
        match row["tokenExpiresInSeconds"].as_i64() {
            Some(secs) if secs > 0 => {
                println!("  Token expires  in {}", format_duration_secs(secs));
            }
            Some(secs) => {
                println!(
                    "  Token expires  EXPIRED {} ago{}",
                    format_duration_secs(-secs),
                    if row["hasRefreshToken"].as_bool() == Some(true) {
                        " (recoverable — the next command will refresh it)"
                    } else {
                        ""
                    },
                );
            }
            None => println!("  Token expires  (unreadable token)"),
        }
        println!(
            "  Refresh token  {}",
            if row["hasRefreshToken"].as_bool() == Some(true) {
                "present"
            } else {
                "MISSING — `statecraft login` required once this token expires"
            },
        );
        // The marker is advisory and only terminal alongside a missing refresh
        // token, which is how both real consumers read it: `auth::client_for`'s
        // `expired && refresh_token.is_none()`, and `provision_from`'s.
        // Reporting it as "run `statecraft login`" on the flag alone told a
        // working CLI holding a live refresh token to re-authenticate, the one
        // action #248 exists to avoid, on the machines carrying a stale marker.
        // Registry row A2.
        if let Some(line) = expired_marker_line(
            row["expiredMarker"].as_bool() == Some(true),
            row["hasRefreshToken"].as_bool() == Some(true),
        ) {
            println!("{line}");
        }
        println!();
    };

    render("This CLI", "cli-auth.json", &cli);
    render("Desktop app", "auth.json", &tray);

    if cli.is_none() && tray.is_some() {
        println!(
            "The CLI has no session of its own yet; it will mint one from the \
             desktop app's on the next command.",
        );
    }
    Ok(())
}

/// What `auth status` should say about the `expired` marker, if anything.
///
/// Pulled out of the renderer so the rule is testable: the marker is terminal
/// only without a refresh token, matching `auth::client_for` and
/// `auth::provision_from`. A third, separate reading of the same flag is how
/// this went wrong the first time.
fn expired_marker_line(expired: bool, has_refresh_token: bool) -> Option<&'static str> {
    match (expired, has_refresh_token) {
        (false, _) => None,
        (true, true) => Some("  Marked expired yes — stale marker, cleared by the next refresh"),
        (true, false) => Some("  Marked expired yes — run `statecraft login`"),
    }
}

/// Render a positive duration in seconds as a coarse human string. Shared by
/// both directions of `auth status` ("in 23 hours" / "EXPIRED 2 days ago").
fn format_duration_secs(secs: i64) -> String {
    let secs = secs.max(0);
    if secs < 60 {
        return format!("{secs} seconds");
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{}", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 48 {
        return format!("{hours} hour{}", if hours == 1 { "" } else { "s" });
    }
    format!("{} days", hours / 24)
}

/// Render a duration in ms as "Xh ago", "Xmin ago", or "just now".
/// Deliberately coarse: sub-minute resolution would be noisy in a CLI error
/// message that is almost always read minutes or hours after the expiry.
fn format_age_ms(ms: f64) -> String {
    let secs = (ms / 1000.0) as u64;
    if secs < 60 {
        return "just now".to_string();
    }
    let mins = secs / 60;
    if mins < 60 {
        return format!("{mins} minute{} ago", if mins == 1 { "" } else { "s" });
    }
    let hours = mins / 60;
    if hours < 24 {
        return format!("{hours} hour{} ago", if hours == 1 { "" } else { "s" });
    }
    let days = hours / 24;
    format!("{days} day{} ago", if days == 1 { "" } else { "s" })
}

async fn cmd_list_workspaces() -> Result<()> {
    let client = signed_in_client()?;
    let workspaces = client.list_my_workspaces().await?;
    if workspaces.is_empty() {
        println!(
            "No workspaces found. Create one with `statecraft workspace create --name <name>`."
        );
        return Ok(());
    }
    println!("{:<28} {:<20} {}", "ID", "SLUG", "NAME");
    for w in workspaces {
        println!("{:<28} {:<20} {} ({})", w.id, w.slug, w.name, w.role);
    }
    Ok(())
}

async fn cmd_workspace_create(name: String) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let workspace_id = client.create_workspace(trimmed).await?;
    // Re-read to surface the auto-generated slug to the caller.
    let workspaces = client.list_my_workspaces().await.unwrap_or_default();
    let row = workspaces.iter().find(|w| w.id == workspace_id);
    match row {
        Some(w) => println!(
            "Created workspace '{}' (slug: {}, id: {}).",
            w.name, w.slug, w.id
        ),
        None => println!("Created workspace '{trimmed}' (id: {workspace_id})."),
    }
    Ok(())
}

async fn cmd_workspace_rename(workspace_ref: &str, new_name: &str) -> Result<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    client.rename_workspace(&ws.id, trimmed).await?;
    println!("Renamed workspace '{}' → '{}'.", ws.name, trimmed);
    Ok(())
}

async fn cmd_workspace_rm(workspace_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;

    let projects = client
        .list_accessible_projects()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p.workspace_id == ws.id)
        .count();

    let prompt = format!(
        "Delete workspace '{}' (slug: {})? This will permanently remove {} project(s), \
         all design systems, snapshots, comments, and members. Cannot be undone.",
        ws.name, ws.slug, projects
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Workspace not deleted.");
        std::process::exit(1);
    }

    client.remove_workspace(&ws.id).await?;
    println!("Deleted workspace '{}' (slug: {}).", ws.name, ws.slug);
    if projects > 0 {
        println!("Sync daemon will remove {}/* from disk on next pass.", ws.slug);
    }
    Ok(())
}

/// JSON body for a freshly-created project. Mirrors what the editor writes
/// when the user creates a project from the Home screen — one empty
/// `Initial State` frame, no transitions, no snapshots.
fn empty_project_body() -> String {
    let state_id = format!(
        "state-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0)
    );
    serde_json::json!({
        "states": [{
            "id": state_id,
            "name": "Initial State",
            "nodes": [],
            "code": "",
        }],
        "transitions": [],
        "snapshots": [],
        "comments": [],
        "stickyNotes": [],
    })
    .to_string()
}

async fn cmd_project_create(
    workspace_ref: &str,
    name: &str,
    design_system_ref: &str,
    goal: &str,
    description: &str,
    framework_override: Option<&str>,
) -> Result<()> {
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let ds = resolve_design_system_row(&client, &ws.id, design_system_ref).await?;

    // Framework resolution: an explicit --framework flag wins, otherwise
    // inherit from the DS. The DS's framework field is server-defaulted to
    // "react" for pre-Vue rows, which covers the legacy case. If --framework
    // conflicts with the DS, error before the round-trip. The server's
    // `projects:create` mutation enforces the same rule (cross-framework binds
    // are not allowed, per CLAUDE.md), but failing here gives a clearer error
    // and saves the trip.
    let ds_framework = ds.framework.as_deref().unwrap_or("react");
    if let Some(requested) = framework_override {
        if requested != ds_framework {
            anyhow::bail!(
                "--framework `{requested}` conflicts with design-system `{}` (framework: `{ds_framework}`). \
                 A project's framework must match its design system's framework — the canvas iframe \
                 runtime is framework-specific. Either drop --framework to inherit from the DS, or pick \
                 a different design system whose framework matches.",
                ds.slug,
            );
        }
    }
    let framework = framework_override.unwrap_or(ds_framework);

    let body = empty_project_body();
    let created = client
        .create_project(
            &ws.id,
            trimmed_name,
            goal,
            description,
            &ds.id,
            &body,
            Some(framework),
        )
        .await?;

    // Seed `project.json` immediately if a sync folder is configured. Without
    // this the daemon's reconcile loop is the only path that populates the
    // file, which measured a 3-15 minute lag between CLI exit and a usable
    // `project.json` on disk. The daemon's later reconcile sees the same fields
    // and is a no-op. Best-effort: a failure here is logged but does not fail
    // the CLI, since the project is on the server and only the local mirror is
    // missing until the daemon catches up.
    if let Some(sync_root) = statecraft_sync_core::settings::load_sync_folder() {
        let seeded =
            link_new_project(&client, &sync_root, &ws.id, &ws.slug, &created.id, &created.slug)
                .await
                .and_then(|project_folder| {
                    statecraft_sync_core::serializer::seed_project_json(
                        &project_folder,
                        &created.id,
                        &created.slug,
                        trimmed_name,
                        goal,
                        description,
                        &ds.id,
                        framework,
                    )
                });
        if let Err(e) = seeded {
            tracing::warn!("Couldn't make the project's folder: {e:#}. Sync makes it when it next runs.");
        }
    }

    println!(
        "Created project '{}' in workspace '{}' (slug: {}/{}, id: {}, framework: {}, design system: {}).",
        trimmed_name, ws.slug, ws.slug, created.slug, created.id, framework, ds.slug
    );
    Ok(())
}

async fn cmd_project_import(
    folder: &Path,
    workspace_ref: &str,
    design_system_ref: &str,
    name: Option<&str>,
) -> Result<()> {
    use statecraft_sync_core::{folder_links, project_import, settings};
    let project = project_import::read(folder)?;
    let name = name.unwrap_or(&project.name).trim();
    if name.is_empty() {
        bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let ds = resolve_design_system_row(&client, &ws.id, design_system_ref).await?;
    let ds_framework = ds.framework.as_deref().unwrap_or("react");
    if ds_framework != project.framework {
        bail!(
            "This project uses {}, and the design system `{}` uses {}. Choose a design system \
             that uses {}.",
            framework_name(&project.framework),
            ds.slug,
            framework_name(ds_framework),
            framework_name(&project.framework),
        );
    }
    let created = client
        .create_project(
            &ws.id,
            name,
            &project.goal,
            &project.description,
            &ds.id,
            &project.body,
            Some(&project.framework),
        )
        .await?;
    let mut in_use = false;
    if let Some(root) = settings::load_sync_folder() {
        in_use = folder_links::is_in_use(&root, folder);
        if let Err(err) = folder_links::mark_imported(&root, folder) {
            tracing::warn!("The folder may be offered for import again: {err:#}");
        }
    }
    println!(
        "Imported \"{name}\" with {} frames as {}/{}.",
        project.frames, ws.slug, created.slug
    );
    if !project.missing.is_empty() {
        println!("These frame files were missing: {}.", project.missing.join(", "));
    }
    println!("Saved versions, images and frame positions do not come across.");
    if in_use {
        println!(
            "The new project has its own folder. {} still belongs to another project. If you \
             delete it, that project moves to Trash.",
            folder.display()
        );
    } else {
        println!("The new project has its own folder. You can delete {}.", folder.display());
    }
    Ok(())
}

fn framework_name(framework: &str) -> &'static str {
    if framework == "vue" { "Vue" } else { "React" }
}

/// Give a project its folder now, under the same rules as sync.
async fn link_new_project(
    client: &ConvexHttpClient,
    sync_root: &Path,
    workspace_id: &str,
    workspace_slug: &str,
    project_id: &str,
    slug: &str,
) -> Result<PathBuf> {
    use statecraft_sync_core::folder_links::{FolderLinks, Wanted};
    let server_id = client.server_id().await?;
    let wanted = Wanted { project_id, workspace_id, workspace_slug, slug };
    let mut links = FolderLinks::open(sync_root, &server_id)?;
    links.link_new_workspace(workspace_id, workspace_slug)?;
    links
        .link_projects(&[wanted], None)?
        .remove(project_id)
        .with_context(|| format!("{slug:?} cannot be a folder name"))
}

async fn cmd_project_list(workspace_ref: Option<&str>) -> Result<()> {
    let client = signed_in_client()?;
    let mut projects = client.list_accessible_projects().await?;

    if let Some(hint) = workspace_ref {
        let ws = resolve_workspace_summary(&client, hint).await?;
        projects.retain(|p| p.workspace_id == ws.id);
    }

    if projects.is_empty() {
        println!("No projects found.");
        return Ok(());
    }

    // Group by workspace_slug for readability.
    projects.sort_by(|a, b| {
        a.workspace_slug
            .cmp(&b.workspace_slug)
            .then(a.slug.cmp(&b.slug))
    });
    let max_ref = projects
        .iter()
        .map(|p| p.workspace_slug.len() + 1 + p.slug.len())
        .max()
        .unwrap_or(20);
    let max_name = projects.iter().map(|p| p.name.len()).max().unwrap_or(20);
    for p in &projects {
        let r#ref = format!("{}/{}", p.workspace_slug, p.slug);
        let states = p
            .states_count
            .map(|n| format!("({} states)", n.round() as u32))
            .unwrap_or_default();
        println!(
            "{:<width_ref$}  {:<width_name$}  {}",
            r#ref,
            p.name,
            states,
            width_ref = max_ref,
            width_name = max_name,
        );
    }
    Ok(())
}

async fn cmd_project_update(
    project_ref: &str,
    name: Option<&str>,
    goal: Option<&str>,
    description: Option<&str>,
    design_system_ref: Option<&str>,
) -> Result<()> {
    if name.is_none() && goal.is_none() && description.is_none() && design_system_ref.is_none() {
        anyhow::bail!(
            "Nothing to update. Pass at least one of --name, --goal, --description, --design-system."
        );
    }
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    let resolved_ds_id = match design_system_ref {
        Some(hint) => {
            let row = resolve_design_system_row(&client, &project.workspace_id, hint).await?;
            Some(row.id)
        }
        None => None,
    };

    client
        .update_project(
            &project.id,
            name,
            goal,
            description,
            resolved_ds_id.as_deref(),
        )
        .await?;
    println!(
        "Updated project '{}/{}'.",
        project.workspace_slug, project.slug
    );
    Ok(())
}

async fn cmd_project_rm(project_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    let prompt = format!(
        "Move project '{}' in workspace '{}' to Trash? You can restore it.",
        project.name, project.workspace_slug
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Project not deleted.");
        std::process::exit(1);
    }

    client.move_project_to_trash(&project.id).await?;
    println!(
        "Moved {}/{} to Trash. To restore it, run `statecraft project restore {}`.",
        project.workspace_slug, project.slug, project.id
    );
    Ok(())
}

async fn cmd_project_trash(workspace_ref: Option<&str>) -> Result<()> {
    let client = signed_in_client()?;
    let workspaces = match workspace_ref {
        Some(hint) => vec![resolve_workspace_summary(&client, hint).await?],
        None => client.list_my_workspaces().await?,
    };
    let mut found = false;
    for ws in &workspaces {
        for p in client.list_trash(&ws.id).await? {
            found = true;
            println!("{}  {}  {}", p.id, ws.slug, p.name);
        }
    }
    if !found {
        println!("There is nothing in Trash.");
    }
    Ok(())
}

async fn cmd_project_restore(id: &str) -> Result<()> {
    let result = signed_in_client()?.restore_project(id).await?;
    if let Some(name) = result.blocked.first() {
        bail!(
            "\"{name}\" already has a pending edit. Revert or hand off that edit, then restore \
             this one."
        );
    }
    if result.gone > 0.0 {
        bail!("This project was deleted for good.");
    }
    if result.restored == 0.0 {
        bail!("This project is not in Trash.");
    }
    println!("Project restored.");
    Ok(())
}

/// Query per-state render status. With `--wait`, block until a stable
/// verdict; without, snapshot once and exit. The polling target is the
/// `stateRenderStatus` Convex table — daemon-written parse errors plus
/// any browser-written runtime errors land in the same row keyed by
/// `(projectId, stateId)`.
async fn cmd_project_status(
    project_ref: &str,
    state_filter: Option<&str>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    if !wait {
        // One-shot snapshot.
        let list = client
            .list_state_render_status_for_project(&project.id, None)
            .await?;
        if json {
            // `list.has_fresh_presence` is always false now, since
            // listForProject is presence-free. Read the real flag from the
            // dedicated query so the documented `--json` contract stays
            // accurate. This is one extra cheap query on an explicit user
            // command rather than in a hot loop.
            let has_fresh_presence = client
                .project_has_fresh_presence(&project.id)
                .await
                .unwrap_or(false);
            let rows: Vec<_> = list
                .rows
                .iter()
                .filter(|r| state_filter.is_none_or(|s| r.state_id == s))
                .map(|r| {
                    serde_json::json!({
                        "stateId": r.state_id,
                        "parseError": r.parse_error.as_ref().map(|e| serde_json::json!({
                            "message": e.message,
                            "line": e.line,
                            "column": e.column,
                        })),
                        "runtimeError": r.runtime_error.as_ref().map(|e| serde_json::json!({
                            "message": e.message,
                            "hintTitle": e.hint_title,
                            "hintSuggestion": e.hint_suggestion,
                            "offendingComponent": e.offending_component,
                        })),
                        "reportedAt": r.reported_at,
                    })
                })
                .collect();
            let payload = serde_json::json!({
                "projectId": project.id,
                "rows": rows,
                "hasFreshPresence": has_fresh_presence,
            });
            println!("{}", payload);
            return Ok(());
        }
        print_project_status_snapshot(&list, state_filter);
        return Ok(());
    }

    let config = wait::WaitConfig::for_passive_status(parse_timeout_flag(timeout_secs));
    let stream_to_stderr = !json && is_tty();
    let project_id_for_emit = project.id.clone();
    let outcome = wait::wait_for_project_render(
        &client,
        &project.id,
        state_filter,
        config,
        |event| {
            if !stream_to_stderr {
                return;
            }
            match event {
                wait::ProjectWaitEvent::WaitingForFreshSignal => {
                    eprintln!("→ waiting for daemon or browser to surface state-render signal…");
                }
                wait::ProjectWaitEvent::StateOk(label) => {
                    eprintln!("✓ {label}: clean");
                }
                wait::ProjectWaitEvent::StateFailed(f) => {
                    eprintln!("✗ state `{}`: failed", f.state_id);
                    if let Some(msg) = &f.parse_error {
                        eprintln!("  parse: {msg}");
                    }
                    if let Some(rt) = &f.runtime_error {
                        eprintln!("  runtime: {}", rt.message);
                    }
                }
            }
        },
    )
    .await?;

    match outcome {
        wait::ProjectRenderOutcome::Ok => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "projectId": project_id_for_emit,
                        "outcome": "ok",
                        "state": state_filter,
                    })
                );
            }
            std::process::exit(0);
        }
        wait::ProjectRenderOutcome::Failed(f) => {
            if json {
                let payload = serde_json::json!({
                    "projectId": project_id_for_emit,
                    "outcome": "failed",
                    "stateId": f.state_id,
                    "parseError": f.parse_error,
                    "runtimeError": f.runtime_error.as_ref().map(|e| serde_json::json!({
                        "message": e.message,
                        "hintTitle": e.hint_title,
                    })),
                });
                println!("{}", payload);
            } else if !stream_to_stderr {
                println!("state `{}`: failed.", f.state_id);
                if let Some(msg) = &f.parse_error {
                    println!("  parse: {msg}");
                }
                if let Some(rt) = &f.runtime_error {
                    println!("  runtime: {}", rt.message);
                }
            }
            std::process::exit(1);
        }
        wait::ProjectRenderOutcome::Timeout => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "projectId": project_id_for_emit,
                        "outcome": "timeout",
                    })
                );
            } else {
                eprintln!(
                    "Timed out waiting for state-render signal on project `{}`. \
                     `--wait` blocks for a FRESH report, so a project nobody has \
                     edited produces nothing to wait for.\n\
                     \n\
                     The static check is in `<project>/_status.md` regardless — the \
                     daemon rewrites it after every save. To render every state \
                     headlessly and see what throws, run `statecraft project check {}`. \
                     To make this verb report, open the project in a browser or save a \
                     state file to nudge the daemon.",
                    project_ref,
                    project_ref,
                );
            }
            std::process::exit(124);
        }
    }
}

/// Render every state of a project against its design system's locally built
/// bundle and report the ones that throw (issue #285).
///
/// Reads the project's states off the sync folder, finds the design system's
/// locally built bundle, and renders each state through the same harness the
/// import agents use. Reports per state.
///
/// Deliberately on demand rather than on a loop. The audience is agents: a
/// person editing a state has the canvas open and can see the frame, so the
/// gap this closes is only ever an agent's. Running it on every save would
/// spawn a process per cycle to answer a question nobody asked.
///
/// Exit codes, matching the `ProjectCmd::Check` help: 0 = every state
/// rendered, 1 = at least one did not, 2 = the check could not run, 3 =
/// project not found. Every non-zero path emits the documented `--json`
/// shape, because a consumer that gets a bare anyhow message for one class of
/// failure and JSON for another has to parse both.
/// Said with every `project check` result. The check renders in Node, which can
/// load things a browser cannot, so a pass here does not prove the canvas
/// renders.
const PROJECT_CHECK_NODE_ONLY: &str = "This check renders in Node, not a browser. It does not \
     show effects, layout, or a bundle that a browser cannot load, such as one that imports a \
     Node built-in module like `node:http`.";

/// The `project check --json` record. `renderedIn` and `note` say the render
/// ran in Node, so a reader does not take `ok` as proof the canvas renders.
fn project_check_record(
    project_ref: &str,
    project_id: &str,
    design_system: &str,
    report: &statecraft_sync_core::render_check::RenderReport,
) -> serde_json::Value {
    serde_json::json!({
        "project": project_ref,
        "projectId": project_id,
        "outcome": if report.ok { "ok" } else { "failed" },
        "renderedIn": "node",
        "note": PROJECT_CHECK_NODE_ONLY,
        "designSystem": design_system,
        "durationMs": report.duration_ms,
        "fatal": report.fatal.as_ref().map(|f| serde_json::json!({
            "message": f.message,
            "module": f.module,
        })),
        "states": report.results.iter().map(|r| serde_json::json!({
            "stateId": r.state_id,
            "name": r.name,
            "ok": r.ok,
            "error": r.error.as_ref().map(|e| serde_json::json!({
                "message": e.message,
                "category": e.category,
                "module": e.module,
            })),
        })).collect::<Vec<_>>(),
    })
}

async fn cmd_project_check(project_ref: &str, json: bool) -> Result<()> {
    use statecraft_sync_core::render_check::{self, Outcome, StateToCheck};

    // Every failure below reports through one of these two, so a `--json`
    // consumer gets the same shape whatever went wrong. An `anyhow` bail here
    // would exit 1 — which this command defines as "a state did not render" —
    // and print no JSON at all.
    let unavailable_for = |project_id: Option<&str>, reason: String| -> ! {
        if json {
            println!(
                "{}",
                serde_json::json!({
                    "project": project_ref,
                    "projectId": project_id,
                    "outcome": "unavailable",
                    "reason": reason,
                })
            );
        } else {
            eprintln!("Could not run the render check: {reason}");
        }
        std::process::exit(2);
    };
    let unavailable = |reason: String| -> ! { unavailable_for(None, reason) };

    let client = signed_in_client()?;
    let project = match resolve_project_summary(&client, project_ref).await {
        Ok(p) => p,
        Err(err) => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "project": project_ref,
                        "outcome": "not_found",
                        "reason": err.to_string(),
                    })
                );
            } else {
                eprintln!("{err}");
            }
            std::process::exit(3);
        }
    };

    let Some(folder) = statecraft_sync_core::settings::load_sync_folder() else {
        unavailable(
            "no sync folder is configured. Run `statecraft sync <folder>` first — the check \
             reads the states from disk."
                .to_string(),
        )
    };
    let Some(project_folder) =
        statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)
    else {
        unavailable(format!(
            "{project_ref} has no folder in {}. Run `statecraft sync` and wait for the project \
             to appear there.",
            folder.display()
        ))
    };

    // `read_states_on_disk` answers `Ok(vec![])` for an unreadable `_order.json`,
    // which is the right answer for the `_status.md` writer and exactly the
    // wrong one here: an empty slice short-circuits to `ok: true`, so a project
    // folder that never finished materialising would report "0 state(s)
    // rendered" and exit 0 — the silent green this command exists to remove.
    // The order file is the list of states, so without it there is no question
    // to answer, and that is `unavailable`, not a pass.
    let order_path = project_folder.join("states").join("_order.json");
    if !order_path.exists() {
        unavailable(format!(
            "{} not found, so the project's states could not be listed. Run \
             `statecraft sync` and let the project materialise first.",
            order_path.display()
        ))
    }

    let framework = statecraft_sync_core::state_status::read_project_framework(&project_folder);
    let source_ext = if framework == "vue" { "vue" } else { "jsx" };
    let on_disk =
        match statecraft_sync_core::state_status::read_states_on_disk(&project_folder, source_ext) {
            Ok(states) => states,
            Err(err) => unavailable(format!(
                "reading the project's states from the sync folder: {err:#}"
            )),
        };

    let ds_slug =
        match resolve_project_design_system_slug(&client, &project, &project_folder).await {
            Ok(slug) => slug,
            // "which design system?" is a precondition of the check, not a
            // verdict on a state, so it is `unavailable` like the rest.
            Err(err) => unavailable_for(Some(&project.id), format!("{err:#}")),
        };
    let bundle = match render_check::bundle_source::locate(&project.workspace_id, &ds_slug) {
        Ok(b) => b,
        Err(reason) => unavailable_for(Some(&project.id), reason),
    };

    let states: Vec<StateToCheck> = on_disk
        .iter()
        .map(|s| StateToCheck {
            state_id: if s.state_id.is_empty() { s.slug.clone() } else { s.state_id.clone() },
            name: s.display_name.clone(),
            code: s.code.clone(),
        })
        .collect();

    if !json {
        eprintln!(
            "→ rendering {} state(s) in Node against {}…",
            states.len(),
            bundle.bundle_js.display()
        );
    }

    let report = match render_check::check_states(&framework, &bundle.bundle_js, &states).await {
        Outcome::Ok(report) => report,
        Outcome::Unavailable { reason } => unavailable_for(Some(&project.id), reason),
    };

    if json {
        println!(
            "{}",
            project_check_record(project_ref, &project.id, &bundle.slug, &report)
        );
    } else {
        // A bundle that will not load fans one cause out to every state, so it
        // is said once at the top rather than repeated per row.
        if let Some(fatal) = &report.fatal {
            eprintln!("\nThe design system's bundle could not be loaded, so no state was rendered.");
            eprintln!("  {}", fatal.message);
            if let Some(m) = &fatal.module {
                eprintln!("  in {m}");
            }
        }
        for r in &report.results {
            if r.ok {
                println!("  ok    {}", r.name);
            } else {
                let e = r.error.as_ref();
                println!(
                    "  FAIL  {} — {}",
                    r.name,
                    e.map(|e| e.message.as_str()).unwrap_or("render failed")
                );
                if let Some(m) = e.and_then(|e| e.module.as_deref()) {
                    println!("        in {m}");
                }
            }
        }
        let failed = report.results.iter().filter(|r| !r.ok).count();
        if failed == 0 {
            println!("\n{} state(s) rendered in Node.", report.results.len());
        } else {
            println!("\n{failed} of {} state(s) failed to render in Node.", report.results.len());
        }
        println!("{PROJECT_CHECK_NODE_ONLY}");
    }

    if report.ok {
        Ok(())
    } else {
        std::process::exit(1);
    }
}

/// The design system a project is bound to, by slug.
///
/// `project.json` carries the id, and the slug is what the local registry and
/// the build scratch are keyed on, so this is one lookup rather than a stored
/// mapping.
async fn resolve_project_design_system_slug(
    client: &ConvexHttpClient,
    project: &statecraft_sync_core::convex_client::ProjectSummary,
    project_folder: &std::path::Path,
) -> Result<String> {
    #[derive(serde::Deserialize)]
    struct Meta {
        #[serde(rename = "designSystemId", default)]
        design_system_id: Option<String>,
    }
    let raw = std::fs::read_to_string(project_folder.join("project.json"))
        .context("reading project.json from the sync folder")?;
    let meta: Meta = serde_json::from_str(&raw).context("parsing project.json")?;
    let ds_id = meta.design_system_id.unwrap_or_default();
    if ds_id.is_empty() {
        bail!("project.json does not name a design system, so there is nothing to render against.");
    }
    let metas = client
        .list_design_systems_meta_for_workspace(&project.workspace_id)
        .await
        .context("listing the workspace's design systems")?;
    metas
        .into_iter()
        .find(|m| m.id == ds_id)
        .map(|m| m.slug)
        .ok_or_else(|| {
            anyhow::anyhow!(
                "the design system this project points at ({ds_id}) is not in this workspace."
            )
        })
}

/// Send a project's edited files to the server now, and write the app's changes
/// to the files. Says why if an edit cannot be sent. Safe to run again, and
/// while the Mac app is syncing the same folder.
async fn cmd_project_resync(project_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let project = resolve_project_summary(&client, project_ref).await?;

    let folder = statecraft_sync_core::settings::load_sync_folder().context(
        "No sync folder configured. Run `statecraft sync <folder>` first so there are \
         local files to push.",
    )?;
    // Opening the links also checks that the sync folder is the same one.
    let server_id = client.server_id().await?;
    drop(statecraft_sync_core::folder_links::FolderLinks::open(&folder, &server_id)?);
    let Some(project_folder) =
        statecraft_sync_core::folder_links::find_project_folder(&folder, &project.id)
    else {
        bail!(
            "{project_ref} has no folder in {}, so there is nothing to send. Run \
             `statecraft sync` and wait for the project to appear there.",
            folder.display()
        );
    };

    let session_id = session::load_or_create()?;
    if !json {
        eprintln!("→ comparing {project_ref} with its files…");
    }
    let engine = SyncEngine::start(
        project.id.clone(),
        project_folder,
        client.clone(),
        session_id,
    )
    .await
    .context("starting one-shot sync engine for resync")?;

    let pass = engine.sync_files().await;
    let failed = engine.send_failures() > 0;
    // Stop the engine before returning, so the process can end.
    engine.stop().await;
    pass.context("writing the project's files")?;
    if failed {
        bail!(
            "Some edits in {project_ref} could not be sent. They are still in the files. The \
             reason is in the log above."
        );
    }

    if json {
        println!(
            "{}",
            serde_json::json!({
                "projectId": project.id,
                "outcome": "resynced",
            })
        );
    } else {
        println!("✓ {project_ref} and its files match.");
    }
    Ok(())
}

fn print_project_status_snapshot(
    list: &statecraft_sync_core::convex_client::StateRenderStatusList,
    state_filter: Option<&str>,
) {
    let mut any_errors = false;
    for row in &list.rows {
        if let Some(target) = state_filter {
            if row.state_id != target {
                continue;
            }
        }
        if row.parse_error.is_none() && row.runtime_error.is_none() {
            continue;
        }
        any_errors = true;
        println!("state `{}`:", row.state_id);
        if let Some(p) = &row.parse_error {
            println!("  parse: {}", p.message);
        }
        if let Some(rt) = &row.runtime_error {
            println!("  runtime: {}", rt.message);
            if let Some(h) = &rt.hint_title {
                println!("    {h}");
            }
        }
    }
    if !any_errors {
        if let Some(state) = state_filter {
            println!("state `{state}`: no errors observed.");
        } else if list.rows.is_empty() {
            println!(
                "No state-render rows observed yet. Open the project in the editor or \
                 save a state file to surface daemon-side parse status."
            );
        } else {
            println!("All observed states are clean ({} rows).", list.rows.len());
        }
    }
}

struct DsCreateArgs {
    workspace: String,
    name: String,
    framework: Option<String>,
    from: DsTemplateArg,
    package: Option<String>,
    version: Option<String>,
    stylesheet: Option<String>,
    components: Vec<String>,
}

async fn cmd_design_system_create(args: DsCreateArgs) -> Result<()> {
    use statecraft_sync_core::design_system_templates as tmpl;

    let trimmed_name = args.name.trim();
    if trimmed_name.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }

    // Resolve --framework before any I/O so the off-TTY error fires fast.
    // Same helper used by `import`; see `resolve_framework` below.
    let framework = resolve_framework(args.framework)?;

    // Per-template flag validation up-front so the bad-flag error fires
    // before we sign in or hit the network.
    let yaml = match args.from {
        DsTemplateArg::None => {
            ensure_unset("--package", &args.package)?;
            ensure_unset("--version", &args.version)?;
            ensure_unset("--stylesheet", &args.stylesheet)?;
            if !args.components.is_empty() {
                anyhow::bail!("--component is only valid with --from css");
            }
            tmpl::none_template(trimmed_name, &framework)
        }
        DsTemplateArg::Npm => {
            let package = require_flag("--package", &args.package, "for --from npm")?;
            let version = require_flag("--version", &args.version, "for --from npm")?;
            ensure_unset("--stylesheet", &args.stylesheet)?;
            if !args.components.is_empty() {
                anyhow::bail!("--component is only valid with --from css");
            }
            tmpl::npm_template(package.trim(), version.trim(), trimmed_name, &framework)
        }
        DsTemplateArg::Css => {
            let stylesheet =
                require_flag("--stylesheet", &args.stylesheet, "for --from css")?;
            ensure_unset("--package", &args.package)?;
            ensure_unset("--version", &args.version)?;
            tmpl::css_template(stylesheet.trim(), &args.components, trimmed_name, &framework)
        }
    };

    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, &args.workspace).await?;
    // Only send framework to Convex when it isn't the implicit React
    // default — matches the pattern used by init-live (see
    // `daemon/core/src/live_source/init.rs` `framework_for_convex`).
    let framework_for_convex = if framework == "react" { None } else { Some(framework.as_str()) };
    // `design-system create` has no `--slug` flag — the slug is always derived
    // from the name server-side, so pass `None`. (Only `init-live`, which does
    // take `--slug`, pins an explicit slug — see init.rs.)
    let created = client
        // No folder label: `design-system create` makes a stub targeting an npm
        // package, ESM URL or CSS framework, with no local repo behind it.
        // That is what distinguishes it from `import` (live).
        .create_design_system(&ws.id, trimmed_name, &yaml, framework_for_convex, None, None)
        .await?;
    println!(
        "Created design system '{}' in workspace '{}' (slug: {}/{}, id: {}).",
        trimmed_name, ws.slug, ws.slug, created.slug, created.id
    );
    Ok(())
}

fn require_flag<'a>(
    flag: &str,
    value: &'a Option<String>,
    context: &str,
) -> Result<&'a str> {
    match value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Ok(s),
        None => anyhow::bail!("{flag} is required {context}"),
    }
}

fn ensure_unset(flag: &str, value: &Option<String>) -> Result<()> {
    if value.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_some() {
        anyhow::bail!("{flag} is not valid for the chosen --from template");
    }
    Ok(())
}

// -----------------------------------------------------------------------------
// Component editing (issue #164, decision 5)
// -----------------------------------------------------------------------------

/// `design-system connect` — record where a design system's source lives.
///
/// The folder arm writes both halves, and the order matters. Validate locally
/// first so a mistyped path costs nothing, then the server (the gate component
/// editing reads), then this machine's registry (what actually serves the
/// files). A row that says a source exists while no machine knows where it is
/// fails later with `folder_connect_failed`, by which point the cause is no
/// longer visible, so a failed local write is reported loudly rather than as
/// success.
#[allow(clippy::too_many_arguments)]
async fn cmd_design_system_connect(
    ds_ref: &str,
    folder: Option<PathBuf>,
    repo: Option<&str>,
    host: Option<&str>,
    git_ref: Option<&str>,
    manifest: Option<&str>,
) -> Result<()> {
    validate_host(host)?;
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    match (folder, repo) {
        (Some(path), None) => {
            let root = path
                .canonicalize()
                .with_context(|| format!("--folder {} could not be read", path.display()))?;
            if !root.is_dir() {
                bail!("--folder {} is not a directory.", root.display());
            }
            let manifest_path = manifest.unwrap_or("").trim().to_string();
            if !manifest_path.is_empty()
                && !statecraft_sync_core::folder_sources::manifest_exists(&root, &manifest_path)
            {
                bail!(
                    "Couldn't find {manifest_path} in {} — is that the right checkout?",
                    root.display()
                );
            }
            // A label rather than the path: the server records a display name
            // so a teammate can see that it is folder-backed without learning
            // anything about this machine's filesystem.
            let label = root
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "folder".to_string());

            client
                .connect_repo_source(
                    &ds.workspace_id,
                    &ds.id,
                    serde_json::json!({ "kind": "folder", "label": label }),
                )
                .await?;

            statecraft_sync_core::folder_sources::upsert(
                statecraft_sync_core::folder_sources::FolderSourceEntry {
                    workspace_id: ds.workspace_id.clone(),
                    design_system_id: ds.id.clone(),
                    root: root.clone(),
                    manifest_path,
                    label: label.clone(),
                    recorded_at: std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis() as i64)
                        .unwrap_or(0),
                },
            )
            .with_context(|| {
                format!(
                    "The server now records that '{}/{}' has a folder source, but writing this \
                     machine's binding failed — component editing will fail to connect until \
                     you re-run this command.",
                    ws_slug, ds.slug
                )
            })?;

            println!(
                "Connected '{}/{}' to {} (label: {}).",
                ws_slug,
                ds.slug,
                root.display(),
                label
            );
            println!("  Its components can now be edited: statecraft component list {ws_slug}/{}", ds.slug);
        }
        (None, Some(spec)) => {
            let spec = spec.trim();
            validate_repo_spec(spec, host)?;
            // Issue #207: `--host` picks the credential-holding arm. Without it
            // this is the GitHub App path, unchanged.
            let mut source = match host {
                Some(h) => serde_json::json!({ "kind": "git", "host": h, "repoPath": spec }),
                None => serde_json::json!({ "kind": "github", "repo": spec }),
            };
            if let Some(r) = git_ref.map(str::trim).filter(|r| !r.is_empty()) {
                source
                    .as_object_mut()
                    .expect("source is an object")
                    .insert("ref".to_string(), serde_json::json!(r));
            }
            client
                .connect_repo_source(&ds.workspace_id, &ds.id, source)
                .await?;
            let where_ = host.unwrap_or("github.com");
            println!("Connected '{}/{}' to {where_}/{spec}.", ws_slug, ds.slug);
            println!("  Its components can now be edited: statecraft component list {ws_slug}/{}", ds.slug);
        }
        (Some(_), Some(_)) => unreachable!("clap enforces --folder and --repo are exclusive"),
        (None, None) => bail!(
            "Pass either --folder <path> (a checkout on this machine) or --repo <path> \
             (a repository; add --host for a non-GitHub one) to say where '{}/{}'s components live.",
            ws_slug,
            ds.slug
        ),
    }
    Ok(())
}

/// A component a design system declares in its YAML. Several catalog entries
/// can share one name, as `Button`, "Icon button" and "Button with icon" do in
/// a YAML that lists variants. They are one component: one project and one
/// source file.
#[derive(Debug, Clone, PartialEq, Eq)]
struct DeclaredComponent {
    /// The name in the code, such as `AuthNotice`: the entries' `tagName`.
    name: String,
    /// The catalog labels of the entries with this name, in YAML order and
    /// without repeats. An entry with no label adds the name.
    labels: Vec<String>,
}

impl DeclaredComponent {
    /// `AuthNotice ("Auth notice")`, `Button ("Icon button", "Button with
    /// icon")`, or the name alone when no label differs from it.
    fn describe(&self) -> String {
        let other: Vec<String> =
            self.labels.iter().filter(|l| **l != self.name).map(|l| format!("\"{l}\"")).collect();
        if other.is_empty() {
            self.name.clone()
        } else {
            format!("{} ({})", self.name, other.join(", "))
        }
    }
}

/// The pending edit for `component`. An edit is keyed by the name. Edits saved
/// before 13 December 2026 are keyed by a label, so a label match counts when
/// no edit has the name. A label that is also the name of a declared
/// component belongs to that component, so it never matches here: with
/// `{tagName: Panel, label: Card}` and `{tagName: Card}`, the edit keyed
/// `Card` is `Card`'s.
fn pending_edit_for<'a>(
    edits: &'a [ComponentEditRow],
    component: &DeclaredComponent,
    declared: &[DeclaredComponent],
) -> Option<&'a ComponentEditRow> {
    edits.iter().find(|e| e.component_name == component.name).or_else(|| {
        edits.iter().find(|e| {
            component.labels.contains(&e.component_name)
                && !declared.iter().any(|c| c.name == e.component_name)
        })
    })
}

/// One line of `component list`: a declared component and its pending edit,
/// or a pending edit whose component is no longer in the YAML.
#[derive(Debug)]
struct ComponentListRow<'a> {
    component: Option<&'a DeclaredComponent>,
    edit: Option<&'a ComponentEditRow>,
}

fn component_list_rows<'a>(
    declared: &'a [DeclaredComponent],
    edits: &'a [ComponentEditRow],
) -> Vec<ComponentListRow<'a>> {
    let mut rows: Vec<ComponentListRow<'a>> = declared
        .iter()
        .map(|c| ComponentListRow { component: Some(c), edit: pending_edit_for(edits, c, declared) })
        .collect();
    for edit in edits {
        if !rows.iter().any(|r| r.edit.is_some_and(|e| e.project_id == edit.project_id)) {
            rows.push(ComponentListRow { component: None, edit: Some(edit) });
        }
    }
    rows
}

/// The key of the pending edit `component revert` removes, or `None` when the
/// component has none. An edit whose key is exactly `input` comes first, so an
/// edit for a component that was renamed or removed, or one saved under a
/// label, can still be removed. Otherwise `input` is resolved against the YAML.
fn revert_target(
    declared: &[DeclaredComponent],
    edits: &[ComponentEditRow],
    input: &str,
    ds_label: &str,
) -> Result<Option<String>> {
    let input = input.trim();
    if let Some(edit) = edits.iter().find(|e| e.component_name == input) {
        return Ok(Some(edit.component_name.clone()));
    }
    if declared.is_empty() {
        return Ok(None);
    }
    let component = resolve_declared_component(declared, input, ds_label)?;
    Ok(pending_edit_for(edits, component, declared).map(|e| e.component_name.clone()))
}

/// The components a design system declares, read out of its YAML, by name.
///
/// Reads `components:` only, deliberately not the bundle's export list. A
/// component the design system does not declare is not in the canvas palette
/// either, so offering to edit it would produce a project whose frames can
/// never render.
///
/// `components:` is a sequence of maps rather than a mapping keyed by name.
/// See `ComponentZ` and `components: z.array(ComponentZ)` in
/// `src/adapters/yamlSchema.ts`, the schema's only definition. The name is each
/// entry's `tagName`, because that is what the design system page's Edit
/// action uses (`componentTarget` in
/// `src/components/componentEditing/componentTarget.ts`) and therefore what is
/// stored as `componentContext.componentName`. The server finds an open
/// component project by that name, so the CLI must use the same one.
fn declared_components(yaml: &str) -> Vec<DeclaredComponent> {
    let Ok(doc) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return Vec::new();
    };
    let Some(seq) = doc.get("components").and_then(|c| c.as_sequence()) else {
        return Vec::new();
    };
    let mut components: Vec<DeclaredComponent> = Vec::new();
    for entry in seq {
        let Some(name) = entry.get("tagName").and_then(|t| t.as_str()) else {
            continue;
        };
        let label = entry
            .get("label")
            .and_then(|l| l.as_str())
            .filter(|l| !l.is_empty())
            .unwrap_or(name)
            .to_string();
        match components.iter_mut().find(|c| c.name == name) {
            Some(c) => {
                if !c.labels.contains(&label) {
                    c.labels.push(label);
                }
            }
            None => components.push(DeclaredComponent { name: name.to_string(), labels: vec![label] }),
        }
    }
    components.sort_by(|a, b| a.name.cmp(&b.name));
    components
}

/// The declared component `input` names. An exact name match comes first; an
/// exact label match is used only when no name matches. Refuses an input that
/// matches no component, or labels of more than one name. No partial or
/// case-insensitive matching: the result picks which project to open. Spaces
/// around `input` are ignored, as the server ignores them.
fn resolve_declared_component<'a>(
    declared: &'a [DeclaredComponent],
    input: &str,
    ds_label: &str,
) -> Result<&'a DeclaredComponent> {
    let input = input.trim();
    let by_name: Vec<&DeclaredComponent> = declared.iter().filter(|c| c.name == input).collect();
    let matches = if by_name.is_empty() {
        declared.iter().filter(|c| c.labels.iter().any(|l| l == input)).collect()
    } else {
        by_name
    };
    match matches.as_slice() {
        [one] => Ok(one),
        [] => bail!(
            "'{input}' is not a component of {ds_label}. Use one of these names: {}.",
            declared.iter().map(DeclaredComponent::describe).collect::<Vec<_>>().join(", ")
        ),
        several => bail!(
            "'{input}' matches more than one component of {ds_label}: {}. Change the \
             design system's YAML so each component has its own name and label.",
            several.iter().map(|c| c.describe()).collect::<Vec<_>>().join(", ")
        ),
    }
}

/// Where this machine keeps the design system's checkout.
///
/// Two registries, because a design system arrives one of two ways: `kind:
/// live` registers a repo root for continuous publishing, and a folder import
/// (#223) records a binding for serving over the relay. Either is a real
/// checkout, and neither is on the server, which is why `--repo` exists as a
/// third option.
fn resolve_local_checkout(ds: &DesignSystemRow, explicit: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(path) = explicit {
        if !path.is_dir() {
            bail!("--repo {} is not a directory.", path.display());
        }
        return Ok(path);
    }
    if let Ok(entries) = registry::for_workspace(&ds.workspace_id) {
        if let Some(entry) = entries.iter().find(|e| e.slug == ds.slug) {
            return Ok(entry.repo_root.clone());
        }
    }
    if let Ok(Some(entry)) = statecraft_sync_core::folder_sources::resolve(&ds.id) {
        return Ok(entry.root);
    }
    bail!(
        "This machine has no checkout registered for '{}'. Pass --repo <path> to the \
         repository that holds the design system's source.",
        ds.slug
    )
}

/// Find the component's source file inside the design system's own tree.
///
/// Scoped to the tree the manifest's `entry` points at rather than the whole
/// repo. That is the same boundary the write guard uses, so what the CLI will
/// read and what a handoff will write cannot disagree.
///
/// Returns an error rather than guessing when there are several candidates. The
/// path is persisted as the handoff's write scope, so a wrong pick does not
/// fail now; it fails much later by rewriting the wrong file. `--source` is the
/// escape hatch, per "ask, don't detect".
///
/// Either way, the file's real path must be in the repository and outside
/// every `node_modules` folder ([`check_component_source`]). The returned
/// path is that real path, relative to the repository.
///
/// [`check_component_source`]: statecraft_sync_core::component_source::check_component_source
fn locate_component_source(
    repo_root: &Path,
    component: &str,
    explicit: Option<&str>,
) -> Result<String> {
    let found = match explicit {
        Some(source) => source.to_string(),
        None => statecraft_sync_core::component_source::find_component_source(repo_root, component)
            .map_err(|e| anyhow::anyhow!(e))?,
    };
    Ok(statecraft_sync_core::component_source::check_component_source(repo_root, &found)?)
}

async fn cmd_component_list(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let edits = client.list_component_edits(&ds.id).await?;
    let declared = declared_components(&ds.yaml);
    let rows = component_list_rows(&declared, &edits);

    if json {
        let rows: Vec<_> = rows
            .iter()
            .map(|r| {
                serde_json::json!({
                    "component": r.component.map_or_else(
                        || r.edit.map(|e| e.component_name.clone()),
                        |c| Some(c.name.clone()),
                    ),
                    "labels": r.component.map(|c| c.labels.clone()).unwrap_or_default(),
                    "declared": r.component.is_some(),
                    "pending": r.edit.is_some(),
                    "editKey": r.edit.map(|e| e.component_name.clone()),
                    "projectSlug": r.edit.map(|e| e.project_slug.clone()),
                    "sourcePath": r.edit.map(|e| e.component_source_path.clone()),
                })
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }

    if declared.is_empty() && edits.is_empty() {
        println!(
            "'{}/{}' declares no components, so there is nothing to edit. Add a \
             `components:` block to its YAML first.",
            ws_slug, ds.slug
        );
        return Ok(());
    }

    let shown: Vec<String> = rows
        .iter()
        .map(|r| match (r.component, r.edit) {
            (Some(c), _) => c.describe(),
            (None, Some(e)) => e.component_name.clone(),
            (None, None) => String::new(),
        })
        .collect();
    let width = shown.iter().map(|s| s.chars().count()).max().unwrap_or(12);
    for (r, name) in rows.iter().zip(&shown) {
        let note = match (r.component, r.edit) {
            (None, Some(_)) => "  not in the YAML any more".to_string(),
            (Some(c), Some(e)) if e.component_name != c.name => {
                format!("  saved under \"{}\"", e.component_name)
            }
            _ => String::new(),
        };
        match r.edit {
            Some(edit) => println!(
                "{:<width$}  pending edit  {}  ({}){note}",
                name,
                edit.project_slug,
                if edit.component_source_path.is_empty() {
                    "source file not recorded"
                } else {
                    edit.component_source_path.as_str()
                },
                width = width
            ),
            None => println!("{:<width$}  live", name, width = width),
        }
    }
    if !edits.is_empty() {
        println!(
            "\n{} pending edit{} — shared with everyone in this workspace, and not in \
             the repo until a handoff lands.",
            edits.len(),
            if edits.len() == 1 { "" } else { "s" }
        );
    }
    Ok(())
}

/// What to say when the server would not change an existing edit's source
/// file. A server older than `replaceSourcePath` refuses the argument.
fn replace_source_refused(component: &str, err: &anyhow::Error) -> String {
    let text = format!("{err:#}");
    if statecraft_sync_core::convex_client::is_unknown_argument_error(&text, "replaceSourcePath") {
        format!(
            "Your team's Statecraft server is older and kept the stored source file for {component}. \
             Update the server, or discard the edit and start again."
        )
    } else {
        format!("Statecraft could not change the stored source file for {component}: {text}")
    }
}

async fn cmd_component_edit(
    ds_ref: &str,
    component: &str,
    repo: Option<PathBuf>,
    source: Option<&str>,
) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    // The server reuses an open project only for the same key, so a label
    // must become the name before it is sent. An edit saved under a label
    // before 13 December 2026 keeps its label as the key.
    let declared = declared_components(&ds.yaml);
    let component = component.trim();
    let (component, key) = if declared.is_empty() {
        (component.to_string(), component.to_string())
    } else {
        let found = resolve_declared_component(&declared, component, &format!("{ws_slug}/{}", ds.slug))?;
        let edits = client.list_component_edits(&ds.id).await?;
        let key = match pending_edit_for(&edits, found, &declared) {
            Some(edit) if edit.component_name != found.name => {
                println!(
                    "'{}' has a pending edit saved under its label \"{}\". Opening that edit.",
                    found.name, edit.component_name
                );
                edit.component_name.clone()
            }
            _ => found.name.clone(),
        };
        (found.name.clone(), key)
    };
    let component = component.as_str();

    if source.is_none() {
        if let Some(pkg) = ds
            .package_exports
            .as_deref()
            .and_then(|list| list.iter().find(|pe| pe.name == component))
            .map(|pe| pe.package.as_str())
        {
            bail!(
                "'{component}' comes from {pkg}, an installed package, so its source is not in this repository and cannot be edited here."
            );
        }
    }

    let repo_root = resolve_local_checkout(&ds, repo)?;
    let source_path = locate_component_source(&repo_root, component, source)?;

    // The first call never asks to replace the stored path, so a first edit
    // works on a server that does not know `replaceSourcePath`.
    let mut created = client
        .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, false)
        .await?;
    if created.already_editing && source.is_some() {
        match client
            .create_local_component_edit(&ds.workspace_id, &ds.id, &key, &source_path, true)
            .await
        {
            Ok(replaced) => created = replaced,
            Err(err) => println!("{}", replace_source_refused(component, &err)),
        }
    }

    if created.source_path_changed {
        println!("The pending edit for '{component}' now uses {source_path} as its source file.");
    }

    // Seed the folder directly, exactly as `project create` does and for the
    // same reason: the daemon's reconcile is the only other path and it lagged
    // 3-15 minutes in trial runs, which is unusable for a verb whose entire
    // output is a folder you're about to work in. The daemon adopts what it
    // finds; nothing here writes content it owns.
    if let Some(sync_root) = statecraft_sync_core::settings::load_sync_folder() {
        let project_folder = link_new_project(
            &client,
            &sync_root,
            &ds.workspace_id,
            &ws_slug,
            &created.project_id,
            &created.slug,
        )
        .await?;
        if let Err(e) = statecraft_sync_core::serializer::seed_component_json(
            &project_folder,
            &ds.id,
            Some(&ds.slug),
            &key,
            &source_path,
        ) {
            tracing::warn!("Couldn't seed _component.json: {e:#}");
        }
        if created.already_editing {
            println!(
                "'{component}' is already being edited — opening that project rather than \
                 starting a second one."
            );
        }
        println!("Component project: {}", project_folder.display());
        let top = statecraft_sync_core::component_source::repository_root(&repo_root).unwrap_or(repo_root.clone());
        println!("  source of truth: {}/{}", top.display(), source_path);
        // Framework-aware, because the daemon serializes Vue states as `.vue`
        // `<template>` source and React ones as `.jsx` — telling a Vue user to
        // write JSX sends them to a file the watcher will never adopt.
        if ds.framework.as_deref() == Some("vue") {
            println!(
                "\nNext: have your coding agent read that file and write `states/*.vue` — one \
                 frame per meaningful variant, each a `<template>` block. Inline per-variant \
                 rather than declaring helpers."
            );
        } else {
            println!(
                "\nNext: have your coding agent read that file and write `states/*.jsx` — one \
                 frame per meaningful variant. Each frame is a single expression, so inline \
                 per-variant rather than declaring helpers."
            );
        }
    } else {
        println!(
            "Created the component project ({}), but no sync folder is configured on this \
             machine, so there's nothing on disk to edit. Run `statecraft sync <folder>` first.",
            created.slug
        );
    }
    Ok(())
}

async fn cmd_component_revert(ds_ref: &str, component: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    let declared = declared_components(&ds.yaml);
    let edits = client.list_component_edits(&ds.id).await?;
    let Some(component) =
        revert_target(&declared, &edits, component, &format!("{ws_slug}/{}", ds.slug))?
    else {
        println!("'{}' has no pending edit, so there is nothing to revert.", component.trim());
        return Ok(());
    };
    let component = component.as_str();

    let prompt = format!(
        "Revert '{component}' in {}/{} to Live? This deletes its component project — \
         frames, saved versions and any comments — for EVERYONE in the workspace. \
         Pending edits are shared, not personal.",
        ws_slug, ds.slug
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Pending edit kept.");
        std::process::exit(1);
    }

    client.revert_component_to_live(&ds.id, component).await?;
    println!("Reverted '{component}' to Live.");
    Ok(())
}

async fn cmd_preview_status(ds_ref: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    let status = client.preview_status_for_design_system(&ds.id).await?;

    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "designSystem": format!("{}/{}", ws_slug, ds.slug),
                "pendingComponentCount": status.pending_component_count,
                "building": status.active_run.as_ref().map(|r| r.status.clone()),
                "preview": status.preview.as_ref().map(|p| serde_json::json!({
                    "builtAt": p.built_at,
                    "coveredComponents": p.covered_components,
                })),
            }))?
        );
        return Ok(());
    }

    println!("{}/{}", ws_slug, ds.slug);
    println!("  pending edits: {}", status.pending_component_count);
    if let Some(run) = &status.active_run {
        println!(
            "  building now:  {}{}",
            run.status,
            run.current_phase
                .as_deref()
                .map(|p| format!(" ({p})"))
                .unwrap_or_default()
        );
    }
    match &status.preview {
        Some(p) => {
            println!("  preview:       built, covering {}", p.covered_components.join(", "));
            // A preview serves whatever the last build produced until someone
            // rebuilds it. Say so, because the count above can already have
            // moved past it.
            println!("  note:          a snapshot of those edits at build time, not a live view");
        }
        None => println!("  preview:       none built"),
    }
    Ok(())
}

async fn cmd_design_system_list(workspace_ref: Option<&str>) -> Result<()> {
    let client = signed_in_client()?;

    // Build a (workspace_slug, ds_row) pairing so we can show the natural
    // <ws>/<ds> ref. listForWorkspace returns DS rows but no workspace
    // slug, so we resolve workspaces explicitly first.
    let workspaces = if let Some(hint) = workspace_ref {
        let ws = resolve_workspace_summary(&client, hint).await?;
        vec![ws]
    } else {
        client.list_my_workspaces().await?
    };

    if workspaces.is_empty() {
        println!("No workspaces found.");
        return Ok(());
    }

    let mut entries: Vec<(String, DesignSystemRow)> = Vec::new();
    for ws in &workspaces {
        let rows = client
            .list_design_systems_for_workspace(&ws.id)
            .await
            .unwrap_or_default();
        for r in rows {
            entries.push((ws.slug.clone(), r));
        }
    }

    if entries.is_empty() {
        println!(
            "No design systems found. Use `statecraft design-system create …`, \
             `statecraft design-system import …`, or `statecraft live register …` \
             to add one."
        );
        return Ok(());
    }

    entries.sort_by(|(a_ws, a), (b_ws, b)| a_ws.cmp(b_ws).then(a.slug.cmp(&b.slug)));
    let max_ref = entries
        .iter()
        .map(|(ws, ds)| ws.len() + 1 + ds.slug.len())
        .max()
        .unwrap_or(20);
    let max_name = entries
        .iter()
        .map(|(_, ds)| ds.name.len())
        .max()
        .unwrap_or(20);
    for (ws_slug, ds) in &entries {
        let r#ref = format!("{}/{}", ws_slug, ds.slug);
        let kind = ds
            .builtin_key
            .as_deref()
            .map(|k| format!("(builtin: {k})"))
            .unwrap_or_default();
        println!(
            "{:<width_ref$}  {:<width_name$}  {}",
            r#ref,
            ds.name,
            kind,
            width_ref = max_ref,
            width_name = max_name,
        );
    }
    Ok(())
}

/// Resolve a design-system reference: either a Convex id or
/// `<ws-slug>/<ds-slug>`. Returns `(workspace_slug, ds_row)` so the
/// caller can show the natural ref in confirmations.
async fn resolve_design_system(
    client: &ConvexHttpClient,
    hint: &str,
) -> Result<(String, DesignSystemRow)> {
    if let Some((ws_slug, ds_slug)) = hint.split_once('/') {
        let ws = resolve_workspace_summary(client, ws_slug).await?;
        let row = resolve_design_system_row(client, &ws.id, ds_slug).await?;
        return Ok((ws.slug, row));
    }

    // Treat as a Convex id.
    let row = client.get_design_system_by_id(hint).await?;
    let workspaces = client.list_my_workspaces().await.unwrap_or_default();
    let ws_slug = workspaces
        .iter()
        .find(|w| w.id == row.workspace_id)
        .map(|w| w.slug.clone())
        .unwrap_or_else(|| "workspace".to_string());
    Ok((ws_slug, row))
}

async fn cmd_design_system_rename(ds_ref: &str, new_name: &str) -> Result<()> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    client.update_design_system(&ds.id, Some(trimmed), None).await?;
    println!(
        "Renamed design system '{}' → '{}' (in workspace '{}').",
        ds.name, trimmed, ws_slug
    );
    Ok(())
}

async fn cmd_design_system_rm(ds_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;

    let prompt = format!(
        "Delete design system '{}' (slug: {}/{})? This cannot be undone. Projects \
         using this DS will block deletion.",
        ds.name, ws_slug, ds.slug
    );
    if !confirm_destructive(&prompt, yes)? {
        println!("Aborted. Design system not deleted.");
        std::process::exit(1);
    }

    client.delete_design_system(&ds.id).await?;
    println!("Deleted design system {}/{}.", ws_slug, ds.slug);
    println!(
        "Sync daemon will remove {}/_design-systems/{}.yaml on next pass.",
        ws_slug, ds.slug
    );

    // If this DS was a registered live source, tear down its
    // per-machine registry entry too. Deleting only the Convex
    // row leaves the registration orphaned, which caused the slug divergence on
    // a later re-import (#183 Bug C). Most design systems are not live sources,
    // so a missing registry entry is a harmless no-op; `unregister_live` is
    // called only when an entry matches, since it errors on no-match.
    let is_live_source = registry::for_workspace(&ds.workspace_id)
        .map(|entries| entries.iter().any(|e| e.slug == ds.slug))
        .unwrap_or(false);
    if is_live_source {
        match manage::unregister_live(&ds.workspace_id, &ds.slug) {
            Ok(_) => {
                println!("Removed live-source registration for {}/{}.", ws_slug, ds.slug);
            }
            Err(err) => {
                // Raced with another caller, or a corrupt registry — non-fatal;
                // the Convex row is already gone, so don't fail the command.
                eprintln!(
                    "Note: live-source teardown for {}/{} did not complete: {err:#}",
                    ws_slug, ds.slug,
                );
            }
        }
    }
    Ok(())
}

struct InstallPromptInputs<'a> {
    repo_root: &'a Path,
    install_cwd: Option<String>,
    install_command: Option<String>,
    package_manager: Option<String>,
    skip_install: bool,
    run_install_scripts: bool,
    workspace_build_command: Option<String>,
    non_interactive: bool,
}

/// Build an [`InstallConfig`] from CLI flags, optionally prompting for
/// missing fields when stdin is a TTY (and the user didn't pass
/// `--non-interactive`). Per the "ask, don't detect" memo we never walk
/// the filesystem looking for a workspace root or guess at the user's
/// intent — every prompt's default is just "today's behaviour", which the
/// user explicitly confirms or overrides.
///
/// In non-interactive mode (no TTY, or `--non-interactive`) the function
/// returns whatever the flags supply (or all-defaults when nothing is
/// passed) so existing scripted callers behave exactly as before.
fn collect_install_config(inputs: InstallPromptInputs<'_>) -> Result<InstallConfig> {
    use dialoguer::{theme::ColorfulTheme, Confirm, Input};
    use std::io::IsTerminal;

    let any_flag_supplied = inputs.install_cwd.is_some()
        || inputs.install_command.is_some()
        || inputs.package_manager.is_some()
        || inputs.skip_install
        || inputs.workspace_build_command.is_some();

    let interactive =
        !inputs.non_interactive && std::io::stdin().is_terminal() && !any_flag_supplied;

    if !interactive {
        // Either non-interactive mode, no TTY, or the user already supplied
        // some flags (in which case we skip prompts to avoid blocking on
        // stdin in scripts). Whatever they passed is what they get.
        if inputs.install_command.is_some()
            && (inputs.package_manager.is_some() || inputs.skip_install)
        {
            eprintln!(
                "  ⚠  --install-command was supplied; --package-manager and --skip-install \
                 will be ignored at build time."
            );
        }
        // The package manager comes from --package-manager or the
        // `packageManager` field in package.json. Nothing else is read, and
        // there is no default. When neither names one, say what to add: a
        // build that installs fails until one is set.
        let package_manager = inputs.package_manager.clone();
        if package_manager.is_none() && inputs.install_command.is_none() && !inputs.skip_install {
            let probe = match inputs.install_cwd.as_deref() {
                Some(rel) => inputs.repo_root.join(rel),
                None => inputs.repo_root.to_path_buf(),
            };
            if package_json_package_manager(&probe).is_none() {
                eprintln!(
                    "  Statecraft does not know which package manager {} uses. {} \
                     You can also pass --package-manager.",
                    probe.display(),
                    statecraft_sync_core::importer::bundler::PACKAGE_MANAGER_MISSING_FIX,
                );
            }
        }
        return Ok(InstallConfig {
            install_cwd: inputs.install_cwd,
            install_command: inputs.install_command,
            package_manager,
            skip_install: inputs.skip_install,
            run_install_scripts: inputs.run_install_scripts,
            workspace_build_command: inputs.workspace_build_command,
        });
    }

    println!();
    println!(
        "Statecraft will run dependency install in your repo before bundling. Configure that:"
    );
    println!(
        "  (Enter accepts the shown default. Press ctrl-c to abort and re-run with flags.)"
    );

    // 1. Where to run install from.
    let cwd_default = ".".to_string();
    let install_cwd_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt(format!(
            "Where to run install from (relative to {})",
            inputs.repo_root.display()
        ))
        .default(cwd_default.clone())
        .allow_empty(true)
        .interact_text()
        .context("reading install cwd")?;
    let install_cwd = if install_cwd_str.trim().is_empty()
        || install_cwd_str.trim() == "."
        || install_cwd_str.trim() == "./"
    {
        None
    } else {
        Some(install_cwd_str.trim().to_string())
    };

    // 2. Optional verbatim install command (advanced).
    let install_command_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt("Custom install command (advanced; leave blank to choose a package manager next)")
        .default(String::new())
        .allow_empty(true)
        .interact_text()
        .context("reading install command")?;
    let install_command = {
        let t = install_command_str.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    };

    // 3. Package manager — only relevant when install_command isn't set.
    //    The default is the `packageManager` field in package.json, when
    //    there is one. Otherwise there is no default and the user must pick.
    //    Lockfiles are not read. Whatever the user picks is written to the
    //    manifest, so every build uses the same package manager.
    let package_manager = if install_command.is_some() {
        None
    } else {
        let probe = match install_cwd.as_deref() {
            Some(rel) => inputs.repo_root.join(rel),
            None => inputs.repo_root.to_path_buf(),
        };
        let (prompt_label, default): (String, Option<String>) = match package_json_package_manager(&probe) {
            Some(pm) => (
                format!("Package manager (package.json names {pm})"),
                Some(pm.to_string()),
            ),
            None => ("Package manager (npm, pnpm, yarn or bun)".to_string(), None),
        };
        let theme = ColorfulTheme::default();
        let mut prompt = Input::<String>::with_theme(&theme).with_prompt(prompt_label);
        if let Some(d) = default.as_deref() {
            prompt = prompt.default(d.to_string());
        } else {
            prompt = prompt.allow_empty(true);
        }
        let pm_str: String = prompt
            .interact_text()
            .context("reading package manager")?;
        if pm_str.trim().is_empty() {
            bail!("package manager required — pick one of npm | pnpm | yarn | bun (optionally with @<version>)");
        }
        Some(parse_package_manager_flag(&pm_str).map_err(anyhow::Error::msg)?)
    };

    // 4. Skip install. Only relevant when install_command isn't set.
    let skip_install = if install_command.is_some() {
        false
    } else {
        Confirm::with_theme(&ColorfulTheme::default())
            .with_prompt("Skip install (you'll manage node_modules yourself)?")
            .default(false)
            .interact()
            .unwrap_or(false)
    };

    if install_command.is_some() && (package_manager.is_some() || skip_install) {
        eprintln!(
            "  ⚠  Custom install command set; package manager / skip-install settings ignored."
        );
    }

    // 5. Optional workspace build command — same "advanced" flavour as the
    //    install command above. We don't try to detect the right value
    //    (each monorepo uses a different runner — pnpm -r build, turbo,
    //    nx, custom scripts); the user names it themselves or leaves
    //    blank to skip the post-install build step.
    let workspace_build_command_str: String = Input::with_theme(&ColorfulTheme::default())
        .with_prompt(
            "Workspace build command (advanced; for monorepos that need to build siblings first)",
        )
        .default(inputs.workspace_build_command.clone().unwrap_or_default())
        .allow_empty(true)
        .interact_text()
        .context("reading workspace build command")?;
    let workspace_build_command = {
        let t = workspace_build_command_str.trim().to_string();
        if t.is_empty() { None } else { Some(t) }
    };

    Ok(InstallConfig {
        install_cwd,
        install_command,
        package_manager,
        skip_install,
        run_install_scripts: inputs.run_install_scripts,
        workspace_build_command,
    })
}

/// The package manager named by the `packageManager` field in
/// `<dir>/package.json`, such as `yarn` for `yarn@4.5.0`. `None` when the
/// field is missing. Lockfiles are not read.
fn package_json_package_manager(dir: &Path) -> Option<&'static str> {
    use statecraft_sync_core::importer::bundler::{declared_package_manager, InstallOverrides};
    declared_package_manager(dir, &InstallOverrides::default()).map(|(pm, _, _)| pm.as_str())
}

/// Flags for `statecraft live register` (and its hidden `import` alias).
///
/// One struct rather than two: it is the clap definition and the argument
/// bag `cmd_import` takes, so the 40-field destructure-and-rebuild that used
/// to sit in the dispatch is gone, and a flag can no longer be added to the
/// parser but forgotten on the way through.
#[derive(Args)]
struct LiveRegisterArgs {
    /// Path to the repo containing your component library — absolute
    /// or relative to the current directory. Required. When run on a
    /// TTY without `--repo-root`, you'll be prompted with the current
    /// directory as the suggested default; off-TTY this errors out so
    /// scripts can't accidentally register the wrong directory.
    #[arg(long = "repo-root")]
    repo_root: Option<PathBuf>,
    /// Stable id for this design system within the workspace. Lower-case
    /// kebab, 3–32 characters. Becomes the design system's slug on the
    /// server and the key in both the sidecar and registry.
    #[arg(long)]
    slug: String,
    /// Register an existing `statecraft.yaml` as this DS's build source
    /// of truth (issue #49). The manifest carries entry / framework /
    /// frame / install / tailwind / cssEngine / aliases / etc.; the
    /// sidecar just points at it and the daemon reads it on every
    /// rebuild. Mutually exclusive with the build flags below
    /// (`--entry`, `--framework`, `--tailwind`, …), which belong to the
    /// generate path that authors a `statecraft.yaml` for you. Per
    /// "ask, don't detect" this must be an explicit path; the repo is
    /// never auto-walked for a manifest.
    #[arg(long)]
    manifest: Option<PathBuf>,
    /// Where to write the generated `statecraft.yaml` when `--manifest`
    /// is not supplied. Defaults to `<repo-root>/statecraft.yaml`. Paths
    /// inside the manifest are emitted repo-relative, so keep this at
    /// the repo root.
    #[arg(long = "manifest-out")]
    manifest_out: Option<PathBuf>,
    /// Overwrite an existing file at the generated manifest path.
    #[arg(long)]
    force: bool,
    /// Path to the bundle entry file — typically a barrel that re-exports
    /// every component you want available in the canvas. Either absolute
    /// or relative to the current directory. Required in the generate
    /// path; omit it (and pass `--manifest`) to register an existing
    /// manifest.
    #[arg(long)]
    entry: Option<PathBuf>,
    /// Optional provider wrapper module. Default-export a component that
    /// wraps its children in your `<ThemeProvider>`, query client, route
    /// mocks, etc. (React: `{children}`; Vue SFC: `<slot/>`.) The daemon
    /// bakes it into the bundle as `frameComponent` and the iframe wraps
    /// every rendered state in it. Also use this when your entry
    /// barrel doesn't import any CSS (common for libraries built to
    /// consume host-app Tailwind, such as `@plane/ui`): point `--frame`
    /// at a module that imports your `globals.css` / `tailwind.css`,
    /// otherwise the bundle ships with no CSS chunk and canvas
    /// components render unstyled. Watch `_status.md` after the first
    /// build; it flags `bundle has 0 KB CSS` when this happens.
    /// (CI-publish manifests can instead carry the wrapper inline via
    /// `build.frameSource:` when no such file exists in the repo,
    /// mutually exclusive with a `build.frame:` path.)
    #[arg(long = "frame")]
    frame_component: Option<PathBuf>,
    /// Repo-relative path to a Vue app-install hook: a module whose
    /// default export is `(app) => void`. Called on the frame's Vue app
    /// before it mounts, on the canvas and in the agent render harness.
    /// Use this for a library that installs as a plugin rather than as a
    /// wrapper component: Vuetify (`app.use(createVuetify())`), PrimeVue,
    /// vue-i18n. `--frame` wraps the template and cannot call `app.use()`,
    /// so the two are complementary. Vuetify wants both: a `<v-app>`
    /// wrapper via `--frame` and `createVuetify()` via `--frame-install`.
    /// (CI-publish manifests can carry it inline via
    /// `build.frameInstallSource:`, mutually exclusive with a path.)
    #[arg(long = "frame-install")]
    frame_install: Option<PathBuf>,
    /// Target workspace, id or slug. Required only if you belong to
    /// more than one workspace.
    #[arg(long)]
    workspace: Option<String>,
    /// Display name for the design system. Defaults to a Title-Case
    /// rendering of the slug (`acme-ui` → `Acme Ui`).
    #[arg(long)]
    name: Option<String>,
    /// Authoring framework. Picks the bundler plugin chain (Vite +
    /// `@vitejs/plugin-react` for React, `@vitejs/plugin-vue` for Vue),
    /// the externals baseline (`react` / `react-dom` for React, `vue`
    /// for Vue), and the entry-file synthesis shape. Stamped into the
    /// sidecar and onto the design system's `framework` field
    /// server-side. Vue projects can only bind to Vue design systems
    /// and vice versa, so
    /// pick the framework matching the components in `--entry`.
    /// Required: when omitted on a TTY you'll be prompted; off-TTY this
    /// errors rather than defaulting to `react`.
    #[arg(long, value_parser = ["react", "vue"])]
    framework: Option<String>,
    /// Pin the Vue version (e.g. `3.5.13`) for `--framework vue`. Sets
    /// both the scratch `@vue/compiler-sfc` and the in-iframe runtime in
    /// lockstep, so the canvas and the build agree. Omit to use
    /// Statecraft's default (the host-pinned runtime version), which is the
    /// right choice for nearly every repo. Use an exact published version;
    /// the build preflights it against npm and fails fast if it doesn't
    /// exist.
    /// Only valid with `--framework vue`.
    #[arg(long = "vue-version")]
    vue_version: Option<String>,
    /// Repo-relative directory the daemon should run dependency install
    /// from. Defaults to the directory you ran `import` from. Set this
    /// when your `package.json` lives elsewhere. For monorepo
    /// subpackages with pnpm `catalog:` / `workspace:*` deps, point
    /// this at the workspace root (e.g. `--install-cwd ..`). May
    /// include `../` segments. When omitted in non-interactive mode
    /// (no TTY), today's behaviour is preserved.
    #[arg(long)]
    install_cwd: Option<String>,
    /// Verbatim install command the daemon shells out to in place of
    /// the package manager's own install (e.g. `pnpm install
    /// --filter directus-app...`). Suppresses `--package-manager` and
    /// `--skip-install`. Use sparingly — most monorepos work with
    /// `--install-cwd` alone.
    #[arg(long)]
    install_command: Option<String>,
    /// The package manager that installs the repo's packages (`npm`, `pnpm`,
    /// `yarn` or `bun`, optionally with `@<version>` such as `pnpm@9.15.0`).
    /// Written to `install.packageManager`. Without it, the build uses the
    /// `packageManager` field in package.json. Statecraft does not read
    /// lockfiles to choose one, so a repo with neither must set this.
    #[arg(long, value_parser = parse_package_manager_flag)]
    package_manager: Option<String>,
    /// Skip the daemon's install step entirely. Use when you manage
    /// `node_modules` yourself (CI-style flow, or you run `pnpm dev`
    /// continuously and just want Statecraft to bundle the result).
    /// Vite will fail loudly if dependencies really are missing.
    #[arg(long)]
    skip_install: bool,
    /// Run install lifecycle scripts (`postinstall`, `preinstall`,
    /// etc.). Off by default — safer for untrusted repos but
    /// breaks projects that need a postinstall to generate files
    /// (Nuxt's `nuxt prepare`, husky, patch-package, native
    /// rebuilds). Turn it on for those.
    #[arg(long)]
    run_install_scripts: bool,
    /// Shell command the daemon runs after dependency install and
    /// before `vite build`, from the install cwd. For monorepos
    /// where the entry's tsconfig `extends` an unbuilt workspace
    /// config package, or where workspace siblings have `dist/`
    /// exports that don't exist until the workspace builds.
    /// Examples: `--workspace-build-cmd 'pnpm -r build'`,
    /// `'turbo run build --filter=@plane/ui...'`,
    /// `'nx run-many --target=build'`. Off by default; opt in
    /// per-DS.
    #[arg(long = "workspace-build-cmd")]
    workspace_build_command: Option<String>,
    /// Repo-relative path to a SCSS file whose contents are prepended
    /// to every `<style lang="scss">` block during bundling. Mirrors
    /// Vite's `css.preprocessorOptions.scss.additionalData`. Set this
    /// when your app's `vite.config.ts` injects shared variables /
    /// mixins into every component (`$radius`, `@mixin elevation`,
    /// etc.) — without it the daemon's bundle will fail with "undefined
    /// variable" errors. The file's own relative imports
    /// (`@import "./_colors";`) resolve from its directory.
    ///
    /// Repeatable, and order matters: one `@import` is emitted per flag,
    /// in the order given, so a mixins file that uses a functions file
    /// must come after it. Real setups inject several modules.
    #[arg(long = "scss-shared")]
    scss_shared: Vec<PathBuf>,
    /// Repo-relative directory added to Sass's load path, so a shared
    /// file's own bare `@use 'abstracts/mixins'` resolves. Repeatable.
    /// Mirrors Vite's `css.preprocessorOptions.scss.loadPaths`. Needed
    /// when the files you pass to `--scss-shared` aren't self-contained.
    #[arg(long = "scss-load-path")]
    scss_load_paths: Vec<PathBuf>,
    /// Vite `resolve.alias` entry — one `name=path` pair per flag,
    /// repeatable. Use when your app's `vite.config.ts` declares
    /// aliases not mirrored in `tsconfig.json`'s `paths` (which we
    /// already cover via `vite-tsconfig-paths`). Co-exists with
    /// tsconfig-paths; explicit aliases here win on conflict. Examples:
    /// `--alias @=src --alias @acme=packages/shared
    /// --alias @scope/name=packages/name`. Scoped-package names are
    /// supported. Names cannot contain whitespace or `=`. Paths are
    /// repo-relative and must exist as a directory or file.
    #[arg(long = "alias", value_parser = parse_alias_flag)]
    aliases: Vec<(String, String)>,
    /// Extra Vite `resolve.conditions` to honor when reading
    /// package.json `exports` maps. Vite merges these with its
    /// built-in defaults at build time, so pass only the *additional*
    /// conditions your dependencies need. Repeatable. Example:
    /// `--resolve-condition code --resolve-condition source`.
    /// Required when consuming libraries whose exports map uses a
    /// custom condition pointing at unbuilt source — Storybook's
    /// `code`, MUI's `development`, Tailwind UI kits' `source`, etc.
    /// Without the right condition Vite falls back to `default`
    /// which usually points at unbuilt `./dist/...` and the build
    /// fails to resolve subpath imports. Names cannot contain
    /// whitespace, `/`, `\`, `=`, or `,` — Vite condition names are
    /// bare identifiers.
    #[arg(long = "resolve-condition")]
    resolve_conditions: Vec<String>,
    /// Tailwind setup the daemon should configure the scratch build
    /// for — `v3`, `v4`, or `none`. Replaces the old hardcoded-paths
    /// probe that silently mis-classified monorepo layouts and
    /// produced bundles with theme tokens but zero utility classes
    /// (Plane regression, 2026-05). When omitted on a TTY you'll be
    /// prompted; off-TTY defaults to `none` (no Tailwind), which
    /// matches the silent "no tailwind found" branch the old probe
    /// took for most non-Tailwind projects. Pick `v3` if your repo
    /// uses `tailwind.config.{js,ts,mjs,…}` + `@tailwind base /
    /// components / utilities` directives; `v4` if your globals
    /// file does `@import "tailwindcss"` or declares a `@theme`
    /// block.
    #[arg(long = "tailwind", value_parser = ["v3", "v4", "none"])]
    tailwind: Option<String>,
    /// Repo-relative path to your Tailwind globals CSS file —
    /// repeatable when you have more than one (rare). Required when
    /// `--tailwind` is `v3` or `v4`; ignored otherwise. The daemon
    /// `@import`s this into the scratch build (v4) or extracts
    /// `@tailwind` statements from it (v3). On TTY the prompt
    /// prints a hint line listing the conventional paths it found
    /// on disk (`src/index.css`, `app/globals.css`, etc.) for
    /// orientation, but the input itself opens empty — the user
    /// types the path explicitly. Off-TTY with `--tailwind v3|v4`
    /// but no `--tailwind-css`, the import hard-errors rather than
    /// producing a silently-broken bundle.
    #[arg(long = "tailwind-css")]
    tailwind_css: Vec<PathBuf>,
    /// Repo-relative path to your `tailwind.config.{js,ts,mjs,cjs,mts,cts}`.
    /// Used only when `--tailwind v3` — the daemon embeds the path
    /// in the scratch `postcss.config.js`. **Required** when
    /// `--tailwind v3` is set: the daemon's previous silent fallback
    /// to `<repo>/tailwind.config.js` was removed because it
    /// produced working-but-wrong builds in monorepo subpackages
    /// (the config bound to the wrong file). On TTY the prompt
    /// hint lists the conventional paths it found; off-TTY a v3
    /// import without this flag hard-errors.
    #[arg(long = "tailwind-config")]
    tailwind_config: Option<PathBuf>,
    /// Build-time CSS-in-JS engine to wire into the scratch toolchain.
    /// Three families:
    ///
    /// **Compile-time (plugin-wired):** `vanilla-extract`, `linaria`,
    /// `pigment-css`, `stylex`, `compiled`, `macaron`, `windi-css`,
    /// `panda`. The daemon adds the matching devDeps + Vite plugin
    /// (or Babel plugin nested in `@vitejs/plugin-react` for Compiled
    /// / StyleX) + (Panda only) a pre-build `panda codegen`
    /// subprocess. For StyleX / Windi the daemon also prepends the
    /// plugin's virtual CSS module (`virtual:stylex.css` etc.) to
    /// the scratch entry so the emitted CSS lands in the bundle.
    ///
    /// **Hybrid (defaults to runtime):** `kuma-ui`. Default mode
    /// injects styles at render time; static-extract mode requires
    /// declaring the output path via `--css-engine-import`.
    ///
    /// **Runtime CSS-in-JS:** `emotion`, `styled-components`,
    /// `stitches`, `goober`, `jss`, `theme-ui`, `fela`, `aphrodite`.
    /// No plugin
    /// wiring; the engine library's runtime injects `<style>` tags
    /// at render time. Registered so the validator accepts the id
    /// and `_status.md` reports "runtime CSS-in-JS" instead of the
    /// missing-CSS warning. Use this when your components rely on
    /// e.g. `@emotion/styled` and the published bundle has 0 KB CSS
    /// by design.
    ///
    /// UnoCSS uses a dedicated `--unocss-config` flag (and the
    /// `unocss.build:` YAML block) rather than `--css-engine unocss`
    /// — see `--unocss-config` below.
    ///
    /// On TTY you'll be prompted; off-TTY defaults to `none`.
    #[arg(long = "css-engine", value_parser = css_engine_values())]
    css_engine: Option<String>,
    /// Repo-relative path to `panda.config.{ts,js,mjs,cjs}`. Required
    /// when `--css-engine panda`; ignored otherwise. The daemon
    /// passes `--config <abs>` to the pre-build `panda codegen`
    /// subprocess. On TTY a prompt lists conventional paths it
    /// found; off-TTY with `--css-engine panda` and no
    /// `--panda-config`, the import hard-errors rather than
    /// silently falling back to a convention.
    #[arg(long = "panda-config")]
    panda_config: Option<PathBuf>,
    /// Repeatable: each `--css-engine-import <spec>` adds a
    /// side-effect import the bundler prepends to the scratch
    /// entry alongside the engine's registry-default `entry_imports`.
    ///
    /// **Required for `--css-engine panda`** — Panda's `@layer`
    /// directives live in a CSS file at a user-defined path
    /// (typically `src/styles/index.css` or `src/index.css`); the
    /// `@pandacss/postcss` plugin substitutes those layers with
    /// generated CSS at build time. Without an explicit import the
    /// bundle ships 0 KB CSS and the canvas renders unstyled.
    ///
    /// Optional for every other engine. Use cases: extra reset /
    /// global stylesheets you want in the bundle, a remapped
    /// virtual-module name for StyleX/Windi/UnoCSS, a non-default
    /// Panda `outdir`. Each value is emitted verbatim as
    /// `import '<spec>';` at the top of the scratch bundle entry —
    /// relative paths, virtual modules (`virtual:foo.css`), and
    /// bare specifiers all work.
    #[arg(long = "css-engine-import")]
    css_engine_imports: Vec<String>,
    /// When set, the engine's registry-default `entry_imports` are
    /// skipped at bundle time and only the `--css-engine-import`
    /// values are prepended. Escape hatch for non-standard setups
    /// (Panda with a custom `outdir`, StyleX with a remapped
    /// virtual-module name, etc.). Without this flag the registry
    /// defaults always apply — required-by-design for the
    /// engine's plugin to emit CSS.
    #[arg(long = "css-engine-imports-replace-defaults")]
    css_engine_imports_replace_defaults: bool,
    /// Repo-relative path to `uno.config.{ts,js,mjs,cjs}` — enables
    /// the dedicated UnoCSS `unocss.build:` block in the sidecar.
    /// When set, the daemon adds `unocss` to scratch devDeps, wires
    /// the `unocss/vite` plugin before `react()`, and prepends
    /// `import 'virtual:uno.css'` to the scratch entry. UnoCSS
    /// rides its own block rather than `--css-engine unocss`
    /// (rejected by the validator) because its config surface —
    /// presets, theme tokens, transformers, attributify mode — is
    /// rich enough to warrant a dedicated shape, mirroring how
    /// Tailwind has its own `tailwind.build:` block.
    #[arg(long = "unocss-config")]
    unocss_config: Option<PathBuf>,
    /// Repeatable: CSS files the bundler imports alongside
    /// `virtual:uno.css` when the UnoCSS block is active.
    /// Optional — most UnoCSS projects need only the virtual
    /// module. Use this for app-wide resets / typography globals.
    #[arg(long = "unocss-globals-css")]
    unocss_globals_css: Vec<PathBuf>,
    /// Repeatable: UnoCSS preset names (`uno`, `attributify`,
    /// `icons`, `web-fonts`, etc.). Each maps to an
    /// `@unocss/preset-<name>` scratch devDep + a `preset<Pascal>()`
    /// plugin entry in the synthesised vite.config.mjs. Empty
    /// means "trust the user's `uno.config.*` to declare its own
    /// presets" — usually correct when `--unocss-config` points
    /// at a real config file.
    #[arg(long = "unocss-preset")]
    unocss_presets: Vec<String>,
    /// Vite `define:` entry: `KEY=VALUE`, where VALUE is the JSON-encoded
    /// replacement Vite substitutes wherever `KEY` appears as an expression in
    /// source. Repeatable. Mirrors Vite's own `define:` config option.
    ///
    /// Required when your components read a build-time global at module init.
    /// Affine reads `BUILD_CONFIG.foo` at the top of
    /// `packages/frontend/component/src/index.ts`, so without
    /// `--define BUILD_CONFIG={...}` the bundle publishes but the canvas
    /// reports `BUILD_CONFIG is not defined` on first import (round-7 trial).
    /// The daemon does not read your `vite.config.ts` (per "ask, don't
    /// detect"), so copy each entry from your existing `define:` block.
    ///
    /// Examples. VALUE takes the same JSON shape you would write in
    /// `vite.config.ts`:
    /// `--define '__APP_VERSION__="1.0.0"'`,
    /// `--define 'BUILD_CONFIG={"branch":"main","sha":"abc"}'`,
    /// `--define 'process.env.STATIC_FLAG=true'`.
    ///
    /// Keys must be JS identifiers or dotted paths (a-z, A-Z, 0-9, `_`, `$`,
    /// `.`). Values are embedded verbatim, so quoting errors surface at build
    /// time rather than at flag-parse time.
    #[arg(long = "define", value_parser = parse_define_flag)]
    defines: Vec<(String, String)>,
    /// Skip the interactive prompts that ask for the install fields above
    /// when stdin is a TTY. Pass this in scripts where flags or
    /// `package.json#packageManager` already declare what the build needs
    /// (Statecraft never guesses from lockfiles).
    #[arg(long)]
    non_interactive: bool,
    /// Block until the daemon's first build reaches a terminal
    /// state (ok / failed) before exiting. Without this flag, the
    /// CLI returns the moment registration completes and the
    /// build happens asynchronously inside the daemon — fine for
    /// scripts that don't care about the outcome, but for coding
    /// agents and interactive use the typical follow-up question
    /// is "did it build?". Exit codes: 0 = built, 1 = build
    /// failed, 4 = foreign publish observed, 124 = timeout.
    #[arg(long)]
    wait: bool,
    /// Wall-clock timeout in seconds for `--wait`. `0` = wait
    /// forever. Defaults to 900 (15 min) — matches the daemon's
    /// `vite build` 10-minute cap plus install + publish
    /// headroom. Ignored without `--wait`.
    #[arg(long)]
    timeout: Option<u64>,
    /// Emit a single JSON record on stdout instead of streaming
    /// phase transitions to stderr. The record carries `slug`,
    /// `designSystemId`, `workspaceId`, and the full `lastBuild`
    /// payload. Useful for agents; pairs with `--wait`. Without
    /// `--wait`, `--json` falls back to the legacy human output
    /// (registration only — no build state yet).
    #[arg(long)]
    json: bool,
}

/// Custom value parser for `--alias name=path`. Splits on the first `=`,
/// trims both sides, and rejects empties. Path-side validation (file/dir
/// exists) happens later in `validate_bundle_config` against the resolved
/// repo root. Used by both `Cmd::Import` and `LiveCmd::Update::add_alias`.
fn parse_alias_flag(raw: &str) -> std::result::Result<(String, String), String> {
    let (name, path) = raw
        .split_once('=')
        .ok_or_else(|| format!("expected `name=path`, got `{raw}`"))?;
    let n = name.trim();
    let p = path.trim();
    if n.is_empty() {
        return Err(format!("alias name is empty in `{raw}`"));
    }
    if p.is_empty() {
        return Err(format!("alias path is empty in `{raw}`"));
    }
    Ok((n.to_string(), p.to_string()))
}

/// Custom value parser for `--define KEY=VALUE`. Splits on the first `=`
/// only — VALUE may itself contain `=` (e.g. a base64-encoded payload
/// or a JSON object). Trims the key but **preserves the value verbatim**
/// (no trim) so quote-sensitive JSON like `"foo bar"` survives. Key
/// shape validation runs later in `validate_bundle_config` /
/// `update_entry` against the same `validate_define_key` helper, so
/// CLI-side errors and manifest-parse errors stay in sync.
fn parse_define_flag(raw: &str) -> std::result::Result<(String, String), String> {
    let (key, value) = raw
        .split_once('=')
        .ok_or_else(|| format!("expected `KEY=VALUE`, got `{raw}`"))?;
    let k = key.trim();
    if k.is_empty() {
        return Err(format!("define key is empty in `{raw}`"));
    }
    // Value is allowed to be empty (`--define FLAG=`) — that's how Vite
    // expresses an empty string substitution. Don't reject it here.
    Ok((k.to_string(), value.to_string()))
}

/// Value parser for `--package-manager`: accepts `npm`, `pnpm`, `yarn` or
/// `bun`, with an optional `@<version>` pin such as `pnpm@9.15.0`.
fn parse_package_manager_flag(raw: &str) -> std::result::Result<String, String> {
    let trimmed = raw.trim();
    let (name_raw, ver_opt) = match trimmed.split_once('@') {
        Some((n, v)) => (n, Some(v)),
        None => (trimmed, None),
    };
    let name = name_raw.to_lowercase();
    if !matches!(name.as_str(), "npm" | "pnpm" | "yarn" | "bun") {
        return Err(format!(
            "package manager `{trimmed}` is not supported — pick npm, pnpm, yarn or bun (with an optional @<version>)"
        ));
    }
    if let Some(ver) = ver_opt {
        if ver.is_empty()
            || !ver
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'))
        {
            return Err(format!(
                "invalid package manager version in `{trimmed}` — expected `<name>@<version>`, such as `pnpm@9.15.0`"
            ));
        }
        return Ok(format!("{name}@{ver}"));
    }
    Ok(name)
}

async fn cmd_import(args: LiveRegisterArgs) -> Result<()> {
    mention_old_live_files();
    use statecraft_sync_core::live_source::init::{
        AliasEntry, BundleConfig, GenerateArgs, ManifestSource,
    };

    let client = signed_in_client()?;
    let (workspace_id, workspace_slug) =
        resolve_workspace_with_slug(&client, args.workspace.as_deref()).await?;

    let cwd = std::env::current_dir().context("resolving current directory")?;
    let repo_root = resolve_repo_root(args.repo_root, &cwd)?;
    // Two modes (issue #49): point at an existing `statecraft.yaml`
    // (`--manifest`), or generate one from the build flags. The manifest is
    // the single source of truth for the build either way; the sidecar just
    // points at it. `--manifest` and the build flags are mutually exclusive
    // — having both would mean two competing sources of truth in one call.
    let frame_was_passed = args.frame_component.is_some();
    let manifest_source = if let Some(manifest_rel) = args.manifest.clone() {
        let any_build_flag = args.entry.is_some()
            || args.framework.is_some()
            || args.frame_component.is_some()
            || args.frame_install.is_some()
            || args.tailwind.is_some()
            || args.css_engine.is_some()
            || args.panda_config.is_some()
            || !args.scss_shared.is_empty()
            || !args.scss_load_paths.is_empty()
            || args.install_cwd.is_some()
            || args.install_command.is_some()
            || args.package_manager.is_some()
            || args.skip_install
            || args.run_install_scripts
            || args.workspace_build_command.is_some()
            || args.unocss_config.is_some()
            || !args.aliases.is_empty()
            || !args.resolve_conditions.is_empty()
            || !args.tailwind_css.is_empty()
            || args.tailwind_config.is_some()
            || !args.css_engine_imports.is_empty()
            || !args.unocss_globals_css.is_empty()
            || !args.unocss_presets.is_empty()
            || !args.defines.is_empty();
        if any_build_flag {
            bail!(
                "--manifest is mutually exclusive with the build flags (--entry / --framework / \
                 --frame / --tailwind / --css-engine / --install-* / --alias / …). The manifest \
                 already carries all build config; drop the build flags, or omit --manifest to \
                 generate a statecraft.yaml from them instead."
            );
        }
        ManifestSource::Existing {
            manifest_path: absolutise_against_root(&repo_root, &manifest_rel),
        }
    } else {
        let entry_path = args.entry.clone().ok_or_else(|| {
            anyhow::anyhow!(
                "--entry is required (or pass --manifest <path> to register an existing \
                 statecraft.yaml)"
            )
        })?;
        let framework = resolve_framework(args.framework)?;
        // --vue-version only makes sense for Vue. Reject (don't silently
        // ignore) when paired with a React framework so a typo'd flag surfaces.
        if args.vue_version.is_some() && framework != "vue" {
            bail!(
                "--vue-version only applies to --framework vue (resolved framework: {framework})"
            );
        }
        // `--entry` / `--frame` are documented as repo-relative; resolve
        // them against `--repo-root` so the user can run from anywhere.
        let entry = absolutise_against_root(&repo_root, &entry_path);
        let frame_component = args
            .frame_component
            .as_deref()
            .map(|p| absolutise_against_root(&repo_root, p));
        let frame_install = args
            .frame_install
            .as_deref()
            .map(|p| absolutise_against_root(&repo_root, p));

        let install = collect_install_config(InstallPromptInputs {
            repo_root: &repo_root,
            install_cwd: args.install_cwd,
            install_command: args.install_command,
            package_manager: args.package_manager,
            skip_install: args.skip_install,
            run_install_scripts: args.run_install_scripts,
            workspace_build_command: args.workspace_build_command,
            non_interactive: args.non_interactive,
        })?;

        let tailwind = resolve_tailwind(
            &repo_root,
            args.tailwind,
            args.tailwind_css,
            args.tailwind_config,
            args.non_interactive,
        )?;

        let css_engine = resolve_css_engine(
            &repo_root,
            args.css_engine,
            args.panda_config,
            args.css_engine_imports.clone(),
            args.css_engine_imports_replace_defaults,
            &framework,
            args.non_interactive,
        )?;

        let bundle = BundleConfig {
            vue_version: args.vue_version.clone(),
            scss_shared: args
                .scss_shared
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            scss_load_paths: args
                .scss_load_paths
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            aliases: args
                .aliases
                .into_iter()
                .map(|(name, path)| AliasEntry { name, path })
                .collect(),
            resolve_conditions: args.resolve_conditions,
            tailwind_mode: tailwind.mode,
            tailwind_globals_css: tailwind.globals_css,
            tailwind_config: tailwind.config,
            css_engine: css_engine.id,
            panda_config: css_engine.panda_config,
            css_engine_imports: css_engine.imports,
            css_engine_imports_replace_defaults: css_engine.imports_replace_defaults,
            unocss_build_config: args
                .unocss_config
                .as_deref()
                .map(|p| p.to_string_lossy().into_owned()),
            unocss_build_globals_css: args
                .unocss_globals_css
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect(),
            unocss_build_presets: args.unocss_presets,
            defines: args
                .defines
                .into_iter()
                .map(|(key, value)| statecraft_sync_core::live_source::init::DefineEntry {
                    key,
                    value,
                })
                .collect(),
        };

        ManifestSource::Generate(GenerateArgs {
            entry,
            frame_component,
            frame_install,
            name: args.name,
            framework,
            install,
            bundle,
            manifest_out: args
                .manifest_out
                .as_deref()
                .map(|p| absolutise_against_root(&repo_root, p)),
            force_overwrite: args.force,
        })
    };

    let workspace_id_for_wait = workspace_id.clone();
    let outcome = init_live(InitLiveArgs {
        client: &client,
        workspace_id: workspace_id.clone(),
        repo_root: repo_root.clone(),
        slug: args.slug,
        manifest: manifest_source,
    })
    .await?;

    if outcome.already_initialised {
        println!(
            "✓ `{}` is already registered in this workspace ({}). Registration refreshed → {}.",
            outcome.slug, outcome.design_system_id, outcome.manifest_path,
        );
    } else if outcome.generated_manifest {
        println!(
            "✓ Wrote {} and registered `{}` (id={}).",
            outcome.manifest_path, outcome.slug, outcome.design_system_id,
        );
        println!("  Edit that file and save — the daemon rebuilds; commit it + `statecraft publish` reads the same file from CI.");
    } else {
        println!(
            "✓ Registered `{}` from {} (id={}).",
            outcome.slug, outcome.manifest_path, outcome.design_system_id,
        );
    }

    if args.wait {
        // The user asked us to block on the first build. Skip the
        // "Next: start daemon" advisories — they're noise when we're
        // about to stream phase transitions inline — and hand off to
        // the shared wait runner. The runner `process::exit`s with the
        // outcome code so this branch never returns normally.
        let config = wait::WaitConfig::for_active_trigger(parse_timeout_flag(args.timeout));
        return run_live_status_wait(
            &client,
            &workspace_id_for_wait,
            &outcome.slug,
            config,
            args.json,
        )
        .await;
    }

    println!();
    println!(
        "Next: make sure sync is running so it can build and publish your bundle."
    );
    println!("  The desktop app and `statecraft local start` run it for you.");
    println!("  Otherwise run: statecraft sync <folder>");
    println!();
    println!("Once published, every save in your repo rebuilds and pushes within ~2s.");
    println!(
        "If the first build hasn't started after 30 seconds, save any file in the repo \
         (or run `statecraft live build --slug {}`) to nudge it.",
        outcome.slug,
    );
    println!();
    println!(
        "To watch the build status (catches install/bundle errors that won't appear here):"
    );
    // If the user has already chosen a sync folder (via the tray, or a
    // previous `statecraft sync <folder>` run), print the concrete
    // resolved path so they can `tail` / `cat` it without guessing.
    // Otherwise fall back to the explanatory placeholder form.
    match statecraft_sync_core::settings::load_sync_folder() {
        Some(folder) => {
            let status_path = statecraft_sync_core::folder_links::find_workspace_folder(
                &folder,
                &workspace_id,
                &workspace_slug,
            )
                .join("_design-systems")
                .join("_status.md");
            println!("  {}", status_path.display());
        }
        None => {
            println!(
                "  <sync-folder>/{}/_design-systems/_status.md",
                workspace_slug
            );
            println!(
                "where <sync-folder> is the path you pass to `statecraft sync`,"
            );
            println!(
                "or the folder set in the desktop app's App settings."
            );
        }
    }
    // Catalog reminder. Both `scope:` (names the editor exposes in state
    // JSX) and `components:` (palette catalog with snippets/props) are
    // engineer-authored — the daemon used to auto-fill scope from the
    // bundle's named exports, but that path was removed because it let
    // hooks / contexts / utilities leak in as broken palette entries. The
    // daemon now just writes `<slug>.exports.txt` next to the YAML as a
    // copy-from reference. Half of Statecraft's value (drag/insert in the
    // canvas) depends on `components:` — so we mention both loudly.
    // `_status.md` flags catalog-incomplete with the same reminder.
    println!();
    println!(
        "After `Status: OK`, populate `scope:` and `components:` in the YAML."
    );
    println!(
        "`<slug>.exports.txt` next to the YAML lists the bundle's named exports —"
    );
    println!(
        "copy the components you want exposed in state JSX into `scope:`. Then"
    );
    println!(
        "author `components:` (catalog with snippets, props, categories) so the"
    );
    println!(
        "editor's palette can render them — without it the palette stays empty."
    );

    // Frame discoverability. The `--frame` flag is what wraps every
    // canvas state in your ThemeProvider / QueryClient / mock-router
    // chain. Designers without one staring at unstyled components is
    // the most-common "why doesn't it look right" question in the
    // trial run. This is a generic always-print heads-up; specific
    // post-build observations (e.g. "bundle has 0 KB CSS") surface in
    // `_status.md` once the daemon has actually built and we can
    // observe the bundle rather than guess from the source tree.
    if outcome.generated_manifest && !frame_was_passed {
        println!();
        println!(
            "Heads up: if your components need a ThemeProvider, QueryClient, mock"
        );
        println!(
            "router, etc. to render, re-run `live register` with `--frame <path>` pointing"
        );
        println!(
            "at a module whose default export wraps `{{children}}` (React) or"
        );
        println!(
            "`<slot/>` (Vue) in the provider chain. If after the first build"
        );
        println!(
            "`_status.md` flags `bundle has 0 KB CSS`, that's a strong signal"
        );
        println!(
            "you need `--frame` pointing at a module that imports your CSS."
        );
    }
    Ok(())
}

/// Tell the user, once for each repo, that the old `<repo>/.statecraft/live.json`
/// is no longer used. The file is left in place for the user to delete.
fn mention_old_live_files() {
    match registry::old_files_to_mention() {
        Ok(files) => {
            for old in files {
                eprintln!("{}", registry::old_file_message(&old));
            }
        }
        Err(err) => tracing::debug!("checking for old live.json files: {err:#}"),
    }
}

async fn cmd_local_list() -> Result<()> {
    mention_old_live_files();
    let entries = registry::read().context("reading local-sources registry")?;
    if entries.is_empty() {
        println!(
            "No live design systems registered on this machine.\n\
             Run `statecraft live register` from a repo to register one."
        );
        return Ok(());
    }

    // Try to resolve workspace ids → slugs for friendly display, but don't
    // hard-fail if we can't reach Convex (e.g. offline) — the registry is
    // useful even without server context.
    let workspace_lookup: std::collections::HashMap<String, String> = match signed_in_client() {
        Ok(client) => client
            .list_my_workspaces()
            .await
            .map(|ws| ws.into_iter().map(|w| (w.id, w.slug)).collect())
            .unwrap_or_default(),
        Err(_) => Default::default(),
    };

    // The manifest path comes from the registry and the framework from the
    // manifest itself, so the list tells the user *what* is registered, not
    // just where. A missing manifest shows as `?` rather than aborting.
    fn read_facts(entry: &registry::RegistryEntry) -> (String, String) {
        let Some(manifest_path) = entry.manifest_path.clone() else {
            return ("?".into(), "(manifest not recorded)".into());
        };
        let framework = match statecraft_sync_core::live_source::manifest::load_manifest(
            &entry.repo_root.join(&manifest_path),
        ) {
            Ok(m) => m.build.framework.as_str().to_string(),
            Err(_) => "?".into(),
        };
        (framework, manifest_path)
    }

    let any_unknown_workspace = entries
        .iter()
        .any(|e| !workspace_lookup.contains_key(&e.workspace_id));
    if any_unknown_workspace && workspace_lookup.is_empty() {
        println!("(offline — workspace ids shown for unresolved entries)");
    }

    println!(
        "{:<24} {:<20} {:<6} {:<28} {}",
        "WORKSPACE", "SLUG", "FW", "MANIFEST", "REPO"
    );
    for entry in &entries {
        let workspace_label = workspace_lookup
            .get(&entry.workspace_id)
            .cloned()
            .unwrap_or_else(|| entry.workspace_id.clone());
        let (framework, entry_path) = read_facts(entry);
        let repo_status = if entry.repo_root.is_dir() {
            entry.repo_root.display().to_string()
        } else {
            format!("{} (missing!)", entry.repo_root.display())
        };
        println!(
            "{:<24} {:<20} {:<6} {:<28} {}",
            workspace_label, entry.slug, framework, entry_path, repo_status
        );
    }
    Ok(())
}

async fn cmd_local_build(
    slug: String,
    workspace_hint: Option<String>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    // Same workspace-resolution shape as cmd_local_rm: accept a registry
    // workspace_id directly, fall back to a network round-trip for slugs.
    let entries = registry::read().context("reading live-sources registry")?;
    let target_workspace_id: Option<String> = match workspace_hint.as_deref() {
        None => None,
        Some(hint) => {
            if entries.iter().any(|e| e.workspace_id == hint) {
                Some(hint.to_string())
            } else if let Ok(client) = signed_in_client() {
                let ws = client.list_my_workspaces().await.unwrap_or_default();
                ws.into_iter()
                    .find(|w| w.slug == hint || w.id == hint)
                    .map(|w| w.id)
            } else {
                None
            }
        }
    };

    let matches: Vec<_> = entries
        .iter()
        .filter(|e| {
            e.slug == slug
                && target_workspace_id
                    .as_deref()
                    .map(|w| e.workspace_id == w)
                    .unwrap_or(true)
        })
        .cloned()
        .collect();

    if matches.is_empty() {
        anyhow::bail!(
            "No registry entry matches slug `{}`{}.\n\
             Run `statecraft live list` to see what's registered.",
            slug,
            workspace_hint
                .as_deref()
                .map(|w| format!(" in workspace `{w}`"))
                .unwrap_or_default(),
        );
    }
    if matches.len() > 1 {
        let workspaces: Vec<&str> = matches
            .iter()
            .map(|e| e.workspace_id.as_str())
            .collect();
        anyhow::bail!(
            "Slug `{slug}` is registered against multiple workspaces ({}). \
             Pass `--workspace <id-or-slug>` to disambiguate.",
            workspaces.join(", "),
        );
    }
    let entry = matches.into_iter().next().unwrap();

    let entry_path = manual_trigger::touch_entry_for_slug(&entry.workspace_id, &entry.slug)?;
    if !json {
        println!(
            "✓ Nudged build for `{}` (touched {}).",
            entry.slug,
            entry_path.display(),
        );
        if !wait {
            println!(
                "  Watch <sync-folder>/<workspace>/_design-systems/_status.md for build progress."
            );
            println!(
                "  If nothing happens within a few seconds, sync may not be running. \
                 Open the desktop app, run `statecraft local start`, or run `statecraft sync <folder>`."
            );
        }
    }
    if !wait {
        return Ok(());
    }

    // With `--wait`: poll until the daemon's next build reaches a
    // terminal state. The signed-in client is required for the
    // `getMetaBySlug` query — bail with a clear error if absent.
    let client = signed_in_client().context(
        "`--wait` needs a signed-in session — run `statecraft login` first",
    )?;
    let config = wait::WaitConfig::for_active_trigger(parse_timeout_flag(timeout_secs));
    run_live_status_wait(&client, &entry.workspace_id, &slug, config, json).await
}

/// Query a live design system's build status. With `--wait`,
/// block until the row reaches a terminal state. Without it, print a
/// one-shot snapshot of `lastBuild` (plus publishedBundle hint when
/// nothing has built yet).
async fn cmd_local_status(
    slug: String,
    workspace_hint: Option<String>,
    wait: bool,
    timeout_secs: Option<u64>,
    json: bool,
) -> Result<()> {
    let client = signed_in_client()?;

    // Workspace resolution: prefer the explicit hint, then fall back to
    // the per-machine registry, then to the user's accessible workspaces.
    let workspace_id = resolve_workspace_for_status(&client, &slug, workspace_hint.as_deref())
        .await?;

    if !wait {
        // One-shot snapshot.
        let meta = client
            .get_design_system_meta_by_slug(&workspace_id, &slug)
            .await?;
        let Some(meta) = meta else {
            if json {
                println!("{}", serde_json::json!({ "slug": slug, "found": false }));
            } else {
                eprintln!(
                    "Design system `{slug}` not found in workspace `{workspace_id}`."
                );
            }
            std::process::exit(3);
        };
        if json {
            let payload = serde_json::json!({
                "slug": meta.slug,
                "designSystemId": meta.id,
                "workspaceId": workspace_id,
                "lastBuild": meta.last_build,
                "publishedAt": meta.published_at,
                "publisherKind": meta.publisher_kind,
            });
            println!("{}", payload);
        } else {
            print_status_snapshot(&meta);
        }
        return Ok(());
    }

    let config = wait::WaitConfig::for_passive_status(parse_timeout_flag(timeout_secs));
    run_live_status_wait(&client, &workspace_id, &slug, config, json).await
}

/// Translate the `--timeout <n>` flag to a `Duration` per the contract
/// in [`wait::WaitConfig`]: `Some(0)` → no timeout, `Some(n)` → that many
/// seconds, `None` → fall back to the WaitConfig default.
fn parse_timeout_flag(secs: Option<u64>) -> Option<std::time::Duration> {
    match secs {
        None => None,
        Some(0) => Some(std::time::Duration::from_secs(60 * 60 * 24 * 365)), // ~1 year — effectively "forever"
        Some(n) => Some(std::time::Duration::from_secs(n)),
    }
}

async fn resolve_workspace_for_status(
    client: &ConvexHttpClient,
    slug: &str,
    workspace_hint: Option<&str>,
) -> Result<String> {
    // First: try the per-machine registry. If we registered the slug
    // locally (via `statecraft import`), this is fast + offline.
    let registry_entries = registry::read().unwrap_or_default();
    if let Some(hint) = workspace_hint {
        if registry_entries.iter().any(|e| e.workspace_id == hint) {
            return Ok(hint.to_string());
        }
        // Hint isn't a registry workspace_id — try to resolve as a slug.
        let workspaces = client.list_my_workspaces().await.unwrap_or_default();
        if let Some(w) = workspaces.into_iter().find(|w| w.slug == hint || w.id == hint) {
            return Ok(w.id);
        }
        anyhow::bail!(
            "Workspace `{hint}` not found among your accessible workspaces."
        );
    }
    // No hint: try registry first.
    let matches: Vec<_> = registry_entries.iter().filter(|e| e.slug == slug).collect();
    if matches.len() == 1 {
        return Ok(matches[0].workspace_id.clone());
    }
    if matches.len() > 1 {
        anyhow::bail!(
            "Slug `{slug}` is registered against multiple workspaces on this machine. \
             Pass `--workspace <id-or-slug>` to disambiguate."
        );
    }
    // Not in registry — walk accessible workspaces and try to find a row.
    let workspaces = client.list_my_workspaces().await?;
    let mut hits = Vec::new();
    for ws in workspaces {
        if client
            .get_design_system_meta_by_slug(&ws.id, slug)
            .await?
            .is_some()
        {
            hits.push(ws);
        }
    }
    match hits.len() {
        0 => {
            eprintln!(
                "Design system `{slug}` not found in any workspace you can access."
            );
            std::process::exit(3);
        }
        1 => Ok(hits.into_iter().next().unwrap().id),
        _ => {
            let names: Vec<String> = hits.iter().map(|w| w.slug.clone()).collect();
            anyhow::bail!(
                "Slug `{slug}` exists in multiple workspaces ({}). \
                 Pass `--workspace <slug>` to disambiguate.",
                names.join(", ")
            )
        }
    }
}

/// The build log at `log_path` on this computer, or `None` when it is not
/// here. The server stores the path with `~` for the home folder of the
/// computer that ran the build, which may be another member's.
fn log_on_this_computer(log_path: &str, home: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let path = match (log_path.strip_prefix("~/"), home) {
        (Some(rest), Some(home)) => home.join(rest),
        (Some(_), None) => return None,
        (None, _) => std::path::PathBuf::from(log_path),
    };
    path.is_file().then_some(path)
}

fn print_status_snapshot(meta: &statecraft_sync_core::convex_client::DesignSystemMetaSlim) {
    match &meta.last_build {
        None => {
            println!("`{}`: no build observed yet.", meta.slug);
            if let Some(ts) = meta.published_at {
                println!(
                    "  Last publish (pre-lastBuild): {} by {}",
                    format_age_ms(now_ms() - ts),
                    meta.publisher_kind.as_deref().unwrap_or("desktop"),
                );
            }
        }
        Some(lb) => match lb.status.as_str() {
            "ok" => {
                println!(
                    "`{}`: ok (phase `{}`, completed {}).",
                    meta.slug,
                    lb.phase,
                    format_age_ms(now_ms() - lb.completed_at_ms.unwrap_or(lb.started_at_ms)),
                );
            }
            "failed" => {
                println!("`{}`: failed.", meta.slug);
                if let Some(err) = &lb.error {
                    println!("  {}", err.title);
                    for line in err.detail.lines().take(3) {
                        println!("    {line}");
                    }
                    if let Some(sug) = &err.suggestion {
                        println!("  suggestion: {sug}");
                    }
                    if let Some(log) = &err.log_path {
                        let home = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
                        match log_on_this_computer(log, home.as_deref()) {
                            Some(path) => println!("  log: {}", path.display()),
                            None => println!("  log: on the computer that ran the build"),
                        }
                    }
                }
            }
            "building" => {
                println!(
                    "`{}`: building (phase `{}`, started {}).",
                    meta.slug,
                    lb.phase,
                    format_age_ms(now_ms() - lb.started_at_ms),
                );
            }
            other => {
                println!("`{}`: status `{other}` (phase `{}`).", meta.slug, lb.phase);
            }
        },
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Shared wait runner. Polls until terminal, streams phase transitions
/// to stderr on TTY (non-JSON mode), emits the structured result on
/// stdout when `json` is set, and finally `process::exit`s with the
/// appropriate code (0 / 1 / 4 / 124 / 3).
async fn run_live_status_wait(
    client: &ConvexHttpClient,
    workspace_id: &str,
    slug: &str,
    config: wait::WaitConfig,
    json: bool,
) -> Result<()> {
    let workspace_id_owned = workspace_id.to_string();
    let slug_owned = slug.to_string();
    let stream_to_stderr = !json && is_tty();
    let start = std::time::Instant::now();

    let outcome = wait::wait_for_live_build(
        client,
        workspace_id,
        slug,
        config,
        |event| {
            if !stream_to_stderr {
                return;
            }
            match event {
                wait::WaitEvent::WaitingForDaemon => {
                    eprintln!("→ waiting for daemon to pick up build…");
                }
                wait::WaitEvent::DaemonStarting(phase) => {
                    eprintln!("→ daemon is {phase}; still waiting…");
                }
                wait::WaitEvent::Phase(p) => {
                    eprintln!("→ {p}");
                }
                wait::WaitEvent::TerminalOk(lb) => {
                    let dur = lb
                        .completed_at_ms
                        .map(|c| (c - lb.started_at_ms) / 1000.0)
                        .unwrap_or(0.0);
                    eprintln!("✓ ok ({:.1}s)", dur);
                }
                wait::WaitEvent::TerminalFailed(lb) => {
                    let title = lb
                        .error
                        .as_ref()
                        .map(|e| e.title.as_str())
                        .unwrap_or("build failed");
                    eprintln!("✗ failed: {title}");
                }
                wait::WaitEvent::ForeignPublish => {
                    eprintln!(
                        "⚠  bundle published by another publisher — local daemon may not have rebuilt"
                    );
                }
            }
        },
    )
    .await?;

    // Emit JSON / human output + exit code.
    match &outcome {
        wait::LiveBuildOutcome::Ok(lb) => {
            if json {
                emit_terminal_json(&workspace_id_owned, &slug_owned, Some(lb), "ok");
            } else if !stream_to_stderr {
                // Off-TTY non-JSON: stream-to-stderr was suppressed
                // above, so the TerminalOk callback never printed.
                // Stamp one summary line so scripts have something to
                // show users besides the exit code.
                let dur = lb
                    .completed_at_ms
                    .map(|c| (c - lb.started_at_ms) / 1000.0)
                    .unwrap_or(0.0);
                println!("`{}`: ok ({:.1}s).", slug_owned, dur);
            }
            std::process::exit(0);
        }
        wait::LiveBuildOutcome::Failed(lb) => {
            if json {
                emit_terminal_json(&workspace_id_owned, &slug_owned, Some(lb), "failed");
            } else if !stream_to_stderr {
                // Off-TTY non-JSON: stream-to-stderr was suppressed
                // above. Print a final human-readable line to stdout.
                println!("`{}`: failed.", slug_owned);
                if let Some(err) = &lb.error {
                    println!("  {}", err.title);
                    if let Some(sug) = &err.suggestion {
                        println!("  suggestion: {sug}");
                    }
                }
            }
            std::process::exit(1);
        }
        wait::LiveBuildOutcome::ForeignPublish {
            published_at,
            publisher_kind,
        } => {
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "foreign-publish",
                    "publishedAt": published_at,
                    "publisherKind": publisher_kind,
                });
                println!("{}", payload);
            } else {
                eprintln!(
                    "Bundle for `{}` was published by `{}` while we were waiting. \
                     Exit 4 — the local daemon may not have rebuilt.",
                    slug_owned,
                    publisher_kind.as_deref().unwrap_or("another publisher"),
                );
            }
            std::process::exit(4);
        }
        wait::LiveBuildOutcome::Timeout => {
            let secs = start.elapsed().as_secs();
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "timeout",
                    "elapsedSecs": secs,
                });
                println!("{}", payload);
            } else {
                eprintln!("Timed out after {secs}s waiting for `{}` to reach a terminal state.", slug_owned);
            }
            std::process::exit(124);
        }
        wait::LiveBuildOutcome::WaitingForDaemonTimeout => {
            let secs = start.elapsed().as_secs();
            if json {
                let payload = serde_json::json!({
                    "slug": slug_owned,
                    "workspaceId": workspace_id_owned,
                    "outcome": "no-daemon",
                    "elapsedSecs": secs,
                });
                println!("{}", payload);
            } else {
                eprintln!(
                    "Timed out after {secs}s — no build started for `{}`.\n\
                     Check sync with `statecraft sync status`. Sync that has \
                     just started writes out projects before it runs builds. \
                     `--timeout 0` waits with no limit.",
                    slug_owned,
                );
            }
            std::process::exit(124);
        }
        wait::LiveBuildOutcome::NotFound => {
            if json {
                println!(
                    "{}",
                    serde_json::json!({
                        "slug": slug_owned,
                        "workspaceId": workspace_id_owned,
                        "outcome": "not-found",
                    })
                );
            } else {
                eprintln!("Design system `{}` not found.", slug_owned);
            }
            std::process::exit(3);
        }
    }
}

fn emit_terminal_json(
    workspace_id: &str,
    slug: &str,
    last_build: Option<&statecraft_sync_core::convex_client::LastBuild>,
    outcome_label: &str,
) {
    let payload = serde_json::json!({
        "slug": slug,
        "workspaceId": workspace_id,
        "outcome": outcome_label,
        "lastBuild": last_build,
    });
    println!("{}", payload);
}

async fn cmd_local_rm(
    slug: String,
    workspace_hint: Option<String>,
) -> Result<()> {
    let entries = registry::read().context("reading local-sources registry")?;

    // Resolve the workspace filter if given. We accept an id directly or a
    // slug — the latter requires a network round-trip to translate, but
    // failing that we fall back to substring matching against ids.
    let target_workspace_id: Option<String> = match workspace_hint.as_deref() {
        None => None,
        Some(hint) => {
            // Try to resolve via the workspaces query first. If the hint
            // already matches a registry workspace_id, accept it without
            // a network call.
            if entries.iter().any(|e| e.workspace_id == hint) {
                Some(hint.to_string())
            } else if let Ok(client) = signed_in_client() {
                let ws = client.list_my_workspaces().await.unwrap_or_default();
                ws.into_iter()
                    .find(|w| w.slug == hint || w.id == hint)
                    .map(|w| w.id)
            } else {
                None
            }
        }
    };

    let matches: Vec<_> = entries
        .iter()
        .filter(|e| {
            e.slug == slug
                && target_workspace_id
                    .as_deref()
                    .map(|w| e.workspace_id == w)
                    .unwrap_or(true)
        })
        .cloned()
        .collect();

    if matches.is_empty() {
        anyhow::bail!(
            "No registry entry matches slug `{}`{}.\n\
             Run `statecraft live list` to see what's registered.",
            slug,
            workspace_hint
                .as_deref()
                .map(|w| format!(" in workspace `{w}`"))
                .unwrap_or_default(),
        );
    }
    if matches.len() > 1 {
        let workspaces: Vec<&str> = matches
            .iter()
            .map(|e| e.workspace_id.as_str())
            .collect();
        anyhow::bail!(
            "Slug `{slug}` is registered against multiple workspaces ({}). \
             Pass `--workspace <id-or-slug>` to disambiguate.",
            workspaces.join(", "),
        );
    }
    let entry = matches.into_iter().next().unwrap();

    let removed = registry::remove(&entry.workspace_id, &entry.slug)?;
    if !removed {
        // Race: another caller already removed it between our list + remove.
        anyhow::bail!("Registry entry vanished mid-call — re-run if needed.");
    }
    println!("✓ Removed registry entry for slug `{}`.", entry.slug);

    use statecraft_sync_core::importer::dev_server::{stop_for_removed_source, RemovedSourceStop};
    match stop_for_removed_source(&entry.workspace_id, &entry.slug).await {
        Ok(RemovedSourceStop::NotRunning) => {}
        Ok(RemovedSourceStop::StoppedByDaemon) => println!("✓ The sync daemon stopped its dev server."),
        Ok(RemovedSourceStop::StoppedFromRecord) => println!("✓ Stopped its dev server."),
        Err(err) => eprintln!("Warning: {err:#}"),
    }
    clear_personal_dev_server_when_no_daemon(&entry.workspace_id, &entry.slug).await;

    println!();
    println!(
        "Note: the design system `{}` itself still exists on the server. Delete it \
         from the editor UI if you want it gone for collaborators too — the daemon \
         will no longer publish updates from this machine.",
        entry.slug,
    );
    Ok(())
}

/// Resolve a user-supplied workspace identifier (id or slug) to a concrete
/// id. When no hint is given:
///  - if the user has exactly one workspace, auto-pick it and tell the user;
///  - if they have multiple and stdin is a TTY, show a picker;
///  - otherwise error pointing at the `--workspace` flag.
/// Resolve a workspace from an optional slug/id hint, returning `(id, slug)`
/// so callers can surface a human-readable workspace name afterwards (e.g. in
/// the `_status.md` pointer printed by `cmd_import`). Falls back to an
/// interactive picker when no hint is given and stdin is a TTY.
async fn resolve_workspace_with_slug(
    client: &ConvexHttpClient,
    hint: Option<&str>,
) -> Result<(String, String)> {
    use dialoguer::{theme::ColorfulTheme, Select};

    let workspaces = client.list_my_workspaces().await?;
    if workspaces.is_empty() {
        anyhow::bail!(
            "No workspaces found. Create one in the browser first, then rerun this command."
        );
    }

    if let Some(h) = hint {
        if let Some(w) = workspaces.iter().find(|w| w.id == h || w.slug == h) {
            return Ok((w.id.clone(), w.slug.clone()));
        }
        anyhow::bail!(
            "Workspace '{h}' not found. Available: {}",
            workspaces.iter().map(|w| w.slug.as_str()).collect::<Vec<_>>().join(", ")
        );
    }

    if workspaces.len() == 1 {
        eprintln!("→ using workspace `{}` (only one)", workspaces[0].slug);
        return Ok((workspaces[0].id.clone(), workspaces[0].slug.clone()));
    }

    if !can_prompt() {
        let avail = workspaces
            .iter()
            .map(|w| w.slug.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        anyhow::bail!(
            "--workspace is required when you belong to multiple workspaces \
             (off-TTY or --non-interactive). Available: {avail}"
        );
    }

    let labels: Vec<String> = workspaces
        .iter()
        .map(|w| format!("{} ({})", w.name, w.slug))
        .collect();
    let picked = Select::with_theme(&ColorfulTheme::default())
        .with_prompt("Pick a workspace")
        .items(&labels)
        .interact()?;
    Ok((workspaces[picked].id.clone(), workspaces[picked].slug.clone()))
}

/// Strict workspace resolver — accepts a slug or id and errors if the user
/// belongs to no workspace by that name. Unlike [`resolve_workspace_with_slug`]
/// there is no interactive picker fallback; the caller is expected to require an
/// explicit ref. Returns the full summary so callers can show name/slug in
/// confirmation prompts and errors.
async fn resolve_workspace_summary(
    client: &ConvexHttpClient,
    hint: &str,
) -> Result<WorkspaceSummary> {
    let workspaces = client.list_my_workspaces().await?;
    if let Some(w) = workspaces.iter().find(|w| w.id == hint || w.slug == hint) {
        return Ok(w.clone());
    }
    let avail = workspaces
        .iter()
        .map(|w| w.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if avail.is_empty() {
        anyhow::bail!(
            "Workspace '{hint}' not found. You don't belong to any workspaces yet — \
             create one with `statecraft workspace create --name <name>`."
        );
    }
    anyhow::bail!("Workspace '{hint}' not found. Available: {avail}");
}

/// Resolve a design-system reference (slug or id) within a specific
/// workspace. Returns the full row so callers can show the name in prompts.
async fn resolve_design_system_row(
    client: &ConvexHttpClient,
    workspace_id: &str,
    hint: &str,
) -> Result<DesignSystemRow> {
    let rows = client.list_design_systems_for_workspace(workspace_id).await?;
    if let Some(r) = rows.iter().find(|r| r.id == hint || r.slug == hint) {
        return Ok(r.clone());
    }
    let avail = rows
        .iter()
        .map(|r| r.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if avail.is_empty() {
        anyhow::bail!(
            "Design system '{hint}' not found — this workspace has no design systems yet. \
             Run `statecraft design-system import …` or `statecraft live register …` first."
        );
    }
    anyhow::bail!("Design system '{hint}' not found in this workspace. Available: {avail}");
}

/// Resolve a project reference: either a Convex `_id` or `<ws-slug>/<proj-slug>`.
async fn resolve_project_summary(
    client: &ConvexHttpClient,
    hint: &str,
) -> Result<ProjectSummary> {
    let projects = client.list_accessible_projects().await?;
    if let Some(p) = projects.iter().find(|p| p.id == hint) {
        return Ok(p.clone());
    }
    if let Some((ws, ps)) = hint.split_once('/') {
        if let Some(p) = projects
            .iter()
            .find(|p| p.workspace_slug == ws && p.slug == ps)
        {
            return Ok(p.clone());
        }
        // A folder name, which differs from the slug when the name was in use.
        if let Some(root) = statecraft_sync_core::settings::load_sync_folder() {
            let folder = root.join(ws).join(ps);
            let ids = statecraft_sync_core::serializer::read_folder_ids(&folder);
            if let Some(p) = projects.iter().find(|p| ids.project_id.as_deref() == Some(&p.id)) {
                return Ok(p.clone());
            }
        }
    }
    anyhow::bail!(
        "Project '{hint}' not found. Use `<workspace-slug>/<project-slug>` or a \
         project id. Run `statecraft project list` to see available projects."
    );
}

/// Resolve the repo root for `import`. The flag (`--repo-root`) is the
/// canonical input. If absent on a TTY, we prompt with the cwd as the
/// suggested default; off-TTY we error out so scripts can't accidentally
/// register the wrong directory. Past detection has rabbit-holed (per the
/// "ask, don't detect" memo), so we never silently fall back to cwd.
/// `--repo-root` and `--scratch-dir` with every symlink resolved, so every
/// path the build computes from them uses the same real folders.
fn resolve_publish_paths(args: &mut PublishCliArgs) {
    use statecraft_sync_core::importer::bundler::real_path;
    args.repo_root = args.repo_root.as_deref().map(real_path);
    args.scratch_dir = args.scratch_dir.as_deref().map(real_path);
}

fn resolve_repo_root(flag: Option<PathBuf>, cwd: &Path) -> Result<PathBuf> {
    let path = match flag {
        Some(p) => p,
        None => {
            if !can_prompt() {
                bail!(
                    "--repo-root is required (off-TTY or --non-interactive). \
                     Pass `--repo-root <path>` — for the current directory use `--repo-root .`."
                );
            }
            use dialoguer::{theme::ColorfulTheme, Input};
            let s: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("Repo root")
                .default(cwd.display().to_string())
                .interact_text()
                .context("reading repo root")?;
            PathBuf::from(s.trim().to_string())
        }
    };
    let canonical = path
        .canonicalize()
        .with_context(|| format!("resolving --repo-root `{}`", path.display()))?;
    if !canonical.is_dir() {
        bail!("--repo-root `{}` is not a directory", canonical.display());
    }
    if !looks_like_repo(&canonical) {
        eprintln!(
            "⚠  {} doesn't look like a repo root (no .git or package.json). Continuing anyway.",
            canonical.display()
        );
    }
    Ok(canonical)
}

/// Cheap sanity check for `--repo-root`. A failure only prints a warning and
/// never refuses, because there are valid cases: just-cloned bare directories,
/// monorepos where the package.json lives in a sibling, and so on.
fn looks_like_repo(p: &Path) -> bool {
    p.join(".git").exists()
        || p.join("package.json").is_file()
        || p.join("Cargo.toml").is_file()
        || p.join("pnpm-workspace.yaml").is_file()
}

/// Resolve a user-supplied path (e.g. `--entry`, `--frame`) against the
/// repo root. Absolute paths flow through unchanged; relative paths are
/// joined to the root so `import` can be invoked from anywhere on disk
/// and still accept `./src/index.ts`-style flags.
fn absolutise_against_root(repo_root: &Path, p: &Path) -> PathBuf {
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        repo_root.join(p)
    }
}

/// Resolve the authoring framework for `import`. Required input
/// (no default) — when omitted on a TTY we prompt; off-TTY we error.
fn resolve_framework(flag: Option<String>) -> Result<String> {
    if let Some(f) = flag {
        validate_framework(&f)?;
        return Ok(f);
    }
    if !can_prompt() {
        bail!(
            "--framework is required (off-TTY or --non-interactive). \
             Pass `--framework react` or `--framework vue`."
        );
    }
    use dialoguer::{theme::ColorfulTheme, Select};
    let opts = ["react", "vue"];
    let i = Select::with_theme(&ColorfulTheme::default())
        .with_prompt("Authoring framework")
        .items(&opts)
        .default(0)
        .interact()
        .context("reading framework")?;
    Ok(opts[i].to_string())
}

fn validate_framework(s: &str) -> Result<()> {
    match s {
        "react" | "vue" => Ok(()),
        other => bail!("--framework must be `react` or `vue` (got `{other}`)"),
    }
}

/// Resolved Tailwind configuration captured at `import` time and threaded
/// into the sidecar via `BundleConfig`. `mode` is `None` when the user
/// chose "no Tailwind" (the most common case); `globals_css` lists
/// repo-relative paths the build will `@import` / read; `config` is the
/// repo-relative tailwind.config.* path (v3 only). All three end up on
/// the sidecar verbatim so the build loop never has to guess.
struct ResolvedTailwind {
    mode: Option<String>,
    globals_css: Vec<String>,
    config: Option<String>,
}

/// Resolve the Tailwind setup for `import` — flag-then-prompt for the
/// mode, then conditional flag-then-prompt for the globals path(s) and
/// (v3 only) the config path. Off-TTY without `--tailwind` silently
/// defaults to `none` (most DSes don't use Tailwind; this is the
/// happy-path default). Off-TTY with `--tailwind v3|v4` but no
/// `--tailwind-css`, we hard-error pointing at the flag — that's the
/// silent-miss case the rewrite exists to prevent.
fn resolve_tailwind(
    repo_root: &Path,
    mode_flag: Option<String>,
    css_flag: Vec<PathBuf>,
    config_flag: Option<PathBuf>,
    non_interactive: bool,
) -> Result<ResolvedTailwind> {
    use dialoguer::{theme::ColorfulTheme, Input, Select};
    use statecraft_sync_core::importer::bundler::{
        existing_tailwind_config, existing_tailwind_globals, TAILWIND_CONFIG_CONVENTIONS,
        TAILWIND_GLOBALS_CSS_CONVENTIONS,
    };
    use statecraft_sync_core::live_source::sidecar::normalise_tailwind_mode;

    let interactive = !non_interactive && can_prompt();

    // 1. Mode.
    let mode_raw: Option<String> = match mode_flag {
        Some(m) => Some(normalise_tailwind_mode(&m)?),
        None => {
            if interactive {
                let opts = ["none", "v3", "v4"];
                let i = Select::with_theme(&ColorfulTheme::default())
                    .with_prompt("Tailwind setup")
                    .items(&opts)
                    .default(0)
                    .interact()
                    .context("reading tailwind mode")?;
                Some(opts[i].to_string())
            } else {
                None
            }
        }
    };

    // `None` and `Some("none")` collapse to "no Tailwind".
    let mode = match mode_raw.as_deref() {
        Some("v3") => Some("v3".to_string()),
        Some("v4") => Some("v4".to_string()),
        _ => None,
    };

    if mode.is_none() {
        // No Tailwind path — ignore any CSS / config flags so a stray
        // flag in a script doesn't end up in the sidecar.
        return Ok(ResolvedTailwind {
            mode: None,
            globals_css: Vec::new(),
            config: None,
        });
    }

    // 2. Globals CSS path(s). CLI may supply zero or more; for any
    // explicit flag we keep all of them. If none were supplied we prompt
    // (TTY) or hard-error (off-TTY). The on-TTY prompt deliberately
    // ships with NO pre-filled default — we used to seed it with the
    // first conventional match (`src/index.css` etc.) and users were
    // Entering through and shipping the auto-picked path even when it
    // belonged to a different package in a monorepo. The conventional
    // list now surfaces only as hint text above the prompt.
    let mode_label = mode.as_deref().unwrap();
    let globals_css: Vec<String> = if !css_flag.is_empty() {
        css_flag
            .into_iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    } else if interactive {
        print_tailwind_path_hint(
            "Globals CSS",
            &existing_tailwind_globals(repo_root),
            TAILWIND_GLOBALS_CSS_CONVENTIONS,
        );
        let raw: String = Input::with_theme(&ColorfulTheme::default())
            .with_prompt("Globals CSS path (repo-relative)")
            .allow_empty(true)
            .interact_text()
            .context("reading globals CSS path")?;
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            Vec::new()
        } else {
            vec![trimmed]
        }
    } else {
        Vec::new()
    };

    if globals_css.is_empty() {
        bail!(
            "--tailwind {mode} requires at least one --tailwind-css <path>. \
             Point at your Tailwind globals (e.g. `src/index.css`, `app/globals.css`, or a monorepo \
             subpath like `packages/ui/styles/globals.css`); without it the build would produce a \
             silently-broken bundle with theme tokens but no utility classes.",
            mode = mode_label,
        );
    }

    // 3. tailwind.config.* path — v3 only. v4 doesn't use a config file.
    // Hard-required for v3 on both TTY and off-TTY: the daemon's
    // previous silent fallback to `<repo>/tailwind.config.js` was
    // removed in lockstep with the bundler — `tailwindConfig: None` now
    // means "no config file at all," not "fall back to convention."
    let config: Option<String> = if matches!(mode.as_deref(), Some("v3")) {
        if let Some(p) = config_flag {
            Some(p.to_string_lossy().into_owned())
        } else if interactive {
            print_tailwind_path_hint(
                "tailwind.config.*",
                &existing_tailwind_config(repo_root),
                TAILWIND_CONFIG_CONVENTIONS,
            );
            let raw: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("tailwind.config.* path (repo-relative)")
                .allow_empty(true)
                .interact_text()
                .context("reading tailwind.config.* path")?;
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                bail!(
                    "--tailwind v3 requires a tailwind.config.* path. Re-run with \
                     `--tailwind-config <path>` or enter the path at the prompt — the \
                     previous silent fallback to `<repo>/tailwind.config.js` was removed \
                     because it masked the real config location in monorepo subpackages."
                );
            }
            Some(trimmed)
        } else {
            bail!(
                "--tailwind v3 requires --tailwind-config <path>. Pass it explicitly, \
                 or switch to `--tailwind v4` (no config file) or `--tailwind none`. \
                 The previous off-TTY behaviour silently bound to \
                 `<repo>/tailwind.config.js`, which produced working builds in \
                 conventional layouts but masked the real path in monorepo subpackages."
            );
        }
    } else {
        // v4 mode — `--tailwind-config` is silently ignored.
        None
    };

    Ok(ResolvedTailwind {
        mode,
        globals_css,
        config,
    })
}

/// Outcome of `resolve_css_engine`: an engine id stored verbatim in the
/// sidecar (`None` = no engine), the optional `panda.config.*` path
/// Panda needs, and the resolved list of side-effect imports the
/// bundler prepends to the scratch entry. All four end up on the
/// sidecar so the build loop looks them up from the registry on every
/// build.
struct ResolvedCssEngine {
    id: Option<String>,
    panda_config: Option<String>,
    imports: Vec<String>,
    imports_replace_defaults: bool,
}

/// Resolve the CSS-in-JS engine for `import` — flag-then-prompt for the
/// engine, then conditional flag-then-prompt for the Panda config
/// path. Off-TTY without `--css-engine` silently defaults to `none`
/// (most DSes don't use a build-time CSS engine; this is the
/// happy-path default). Off-TTY with `--css-engine panda` but no
/// `--panda-config` we hard-error pointing at the flag — same
/// silent-miss-prevention shape as the Tailwind v3 config gate.
///
/// The on-TTY select filters out engines whose `FrameworkScope`
/// doesn't permit the project's framework. Vue projects don't see
/// Compiled / Pigment CSS / StyleX as options; picking one off-TTY
/// errors at preflight inside `build_live_bundle`.
fn resolve_css_engine(
    repo_root: &Path,
    engine_flag: Option<String>,
    panda_config_flag: Option<PathBuf>,
    css_engine_imports_flag: Vec<String>,
    css_engine_imports_replace_defaults_flag: bool,
    framework: &str,
    non_interactive: bool,
) -> Result<ResolvedCssEngine> {
    use dialoguer::{theme::ColorfulTheme, Confirm, Input, Select};
    use statecraft_sync_core::importer::bundler::Framework;
    use statecraft_sync_core::importer::css_engines::{
        existing_panda_config, lookup, ALL, PANDA_CONFIG_CONVENTIONS,
    };
    use statecraft_sync_core::live_source::sidecar::normalise_css_engine;

    let interactive = !non_interactive && can_prompt();
    let project_framework = Framework::from_str_or_default(Some(framework));

    // 1. Engine id.
    let id: Option<String> = match engine_flag {
        Some(raw) => normalise_css_engine(&raw)?,
        None => {
            if interactive {
                // Build the option list dynamically: `none` first, then
                // every engine whose framework scope permits this
                // project's framework, grouped to set expectations.
                // Vue users don't see Compiled / Pigment / StyleX —
                // picking those would only hit a preflight error at
                // first build anyway.
                let mut labels: Vec<String> = vec!["none".to_string()];
                let mut ids: Vec<Option<&'static str>> = vec![None];
                let mut compile_section_added = false;
                let mut runtime_section_added = false;
                for spec in ALL {
                    if !spec.framework.permits(project_framework) {
                        continue;
                    }
                    // Visual separator between compile-time and runtime
                    // engines so users know which family they're picking
                    // from. The separator entry resolves to `None` and
                    // is rejected at the post-select normalisation
                    // step if someone happens to hit Enter on it.
                    if spec.runtime && !runtime_section_added {
                        labels.push("──── Runtime CSS-in-JS (no extraction) ────".to_string());
                        ids.push(None);
                        runtime_section_added = true;
                    } else if !spec.runtime && !compile_section_added {
                        labels.push("──── Compile-time / plugin-wired ────".to_string());
                        ids.push(None);
                        compile_section_added = true;
                    }
                    labels.push(spec.display.to_string());
                    ids.push(Some(spec.id));
                }
                let i = Select::with_theme(&ColorfulTheme::default())
                    .with_prompt("CSS-in-JS engine")
                    .items(&labels)
                    .default(0)
                    .interact()
                    .context("reading css engine")?;
                ids[i].map(|s| s.to_string())
            } else {
                None
            }
        }
    };

    let Some(engine_id) = id else {
        // No engine path — ignore any panda-config / css-engine-import
        // flag so a stray flag in a script doesn't end up in the
        // sidecar.
        return Ok(ResolvedCssEngine {
            id: None,
            panda_config: None,
            imports: Vec::new(),
            imports_replace_defaults: false,
        });
    };

    // Framework-scope check fires here so off-TTY users get the same
    // clean error the on-TTY prompt avoids by filtering the list.
    let engine_spec = lookup(&engine_id);
    if let Some(spec) = engine_spec {
        if !spec.framework.permits(project_framework) {
            bail!(
                "--css-engine {engine} doesn't support {fw} projects — it only supports {scope}. \
                 Pick a framework-compatible engine (vanilla-extract / linaria / macaron / panda \
                 work for both React and Vue) or run with `--css-engine none`.",
                engine = engine_id,
                fw = framework,
                scope = spec.framework.as_label(),
            );
        }
    }

    // 2. Panda config path — required when engine = panda. Mirrors the
    // tailwind-config gate exactly.
    let panda_config: Option<String> = if engine_id == "panda" {
        if let Some(p) = panda_config_flag {
            Some(p.to_string_lossy().into_owned())
        } else if interactive {
            print_tailwind_path_hint(
                "panda.config.*",
                &existing_panda_config(repo_root),
                PANDA_CONFIG_CONVENTIONS,
            );
            let raw: String = Input::with_theme(&ColorfulTheme::default())
                .with_prompt("panda.config.* path (repo-relative)")
                .allow_empty(true)
                .interact_text()
                .context("reading panda.config.* path")?;
            let trimmed = raw.trim().to_string();
            if trimmed.is_empty() {
                bail!(
                    "--css-engine panda requires a panda.config.* path. Re-run with \
                     `--panda-config <path>` or enter the path at the prompt."
                );
            }
            Some(trimmed)
        } else {
            bail!(
                "--css-engine panda requires --panda-config <path> (off-TTY). \
                 Pass it explicitly, or switch to `--css-engine none` (or a different engine)."
            );
        }
    } else {
        // Other engines silently ignore --panda-config.
        None
    };

    // 3. cssEngineImports — declared user imports the bundler prepends
    // to the scratch entry alongside the engine's registry-default
    // `entry_imports`. The defaults handle the common case (`virtual:
    // stylex.css` for StyleX, etc.); this prompt covers the engines
    // where the path is genuinely user-defined (Panda) plus optional
    // augmentation (extra resets, custom Panda outdir).
    let mut imports: Vec<String> = css_engine_imports_flag
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if interactive && imports.is_empty() {
        // Surface the engine's registry defaults so the user knows
        // what's already being auto-imported and can decide whether
        // to add more.
        if let Some(spec) = engine_spec {
            if !spec.entry_imports.is_empty() {
                eprintln!(
                    "  Auto-imported by `--css-engine {}`: {} (registered as the engine's CSS glue).",
                    engine_id,
                    spec.entry_imports.join(", "),
                );
            } else if !spec.runtime {
                eprintln!(
                    "  `--css-engine {}` self-discovers styles across the bundled tree (no virtual module). \
                     Add extra CSS files here only if you need resets / globals reachable from the bundle.",
                    engine_id,
                );
            }
        }
        // Panda is the only engine where this prompt is required
        // (no registry default exists — the user MUST point at a
        // CSS file with `@layer` directives). For every other
        // engine it's optional; the user can press Enter to skip.
        let panda = engine_id == "panda";
        let prompt_label = if panda {
            "CSS file path with Panda `@layer` directives (e.g. src/styles/index.css)"
        } else {
            "Extra CSS imports for the bundle entry (comma-separated, blank to skip)"
        };
        let raw: String = Input::with_theme(&ColorfulTheme::default())
            .with_prompt(prompt_label)
            .allow_empty(!panda)
            .interact_text()
            .context("reading css engine imports")?;
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            imports.extend(
                trimmed
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
            );
        }
    }
    // Off-TTY Panda gate: same shape as the panda_config gate. We
    // can't proceed without an import path because the bundle would
    // ship 0 KB CSS.
    if !interactive && engine_id == "panda" && imports.is_empty() {
        bail!(
            "--css-engine panda requires at least one --css-engine-import pointing at \
             a CSS file with Panda's `@layer` directives (off-TTY). Pass e.g. \
             `--css-engine-import ./src/styles/index.css`."
        );
    }

    // 4. replaceDefaults — only ask when the user supplied imports AND
    // the engine has non-empty defaults (otherwise the flag has no
    // effect). Defaults to false; explicit flag wins over the prompt.
    let imports_replace_defaults: bool = if css_engine_imports_replace_defaults_flag {
        true
    } else if interactive
        && !imports.is_empty()
        && engine_spec
            .map(|spec| !spec.entry_imports.is_empty())
            .unwrap_or(false)
    {
        Confirm::with_theme(&ColorfulTheme::default())
            .with_prompt(
                "Replace the registry-default imports instead of appending? \
                 (Only check if your setup remaps the engine's standard CSS module.)",
            )
            .default(false)
            .interact()
            .context("reading replaceDefaults flag")?
    } else {
        false
    };

    Ok(ResolvedCssEngine {
        id: Some(engine_id),
        panda_config,
        imports,
        imports_replace_defaults,
    })
}

/// Print a one-line orientation hint above a Tailwind path prompt — the
/// scanned conventional list reframed from "default that auto-fills the
/// input" (previous behaviour, easy to Enter through with wrong path)
/// to "candidates to inform the user typing their own path." When some
/// conventional candidates exist on disk, show those; otherwise show
/// the full conventional set as "checked but none present" orientation.
fn print_tailwind_path_hint(label: &str, found: &[&'static str], conventions: &[&str]) {
    if !found.is_empty() {
        eprintln!(
            "  {label}: found candidates: {}",
            found.join(", "),
        );
    } else {
        eprintln!(
            "  {label}: no conventional path on disk (checked: {}).",
            conventions.join(", "),
        );
    }
}

#[derive(Default)]
struct PublishCliArgs {
    slug: Option<String>,
    manifest: PathBuf,
    token: Option<String>,
    /// `--dry-run` — schema-validate the manifest, exit.
    dry_run: bool,
    /// `--build-only` — full install + build, no upload. Mutually
    /// exclusive with `dry_run` (enforced by clap).
    build_only: bool,
    /// `--yaml-for-row` — alternative yaml uploaded as the row's
    /// `yaml` field. See the Publish command's flag docstring.
    yaml_for_row: Option<PathBuf>,
    url: Option<String>,
    strict_scope: bool,
    skip_install: bool,
    status_file: Option<PathBuf>,
    /// `--emit-bundle` — write the built JS bundle to this path (BuildOnly).
    emit_bundle: Option<PathBuf>,
    /// `--emit-css` — write the built CSS bundle to this path (BuildOnly).
    emit_css: Option<PathBuf>,
    /// `--clear-pending-edits` — resolve this design system's pending component
    /// edits after a successful publish (issue #164, decision 11). Never set by
    /// the daemon's continuous publish.
    clear_pending_edits: bool,
    /// `--repo-root`: the repository the manifest describes.
    repo_root: Option<PathBuf>,
    /// `--scratch-dir`: the build scratch folder.
    scratch_dir: Option<PathBuf>,
    /// `--leave-repo-unchanged`: run no command that writes into the repository.
    leave_repo_unchanged: bool,
    /// `--statecraft-clone`: the repository is a clone Statecraft made.
    statecraft_clone: bool,
}

/// CI-mode publish. Non-interactive by design — every config field comes
/// from a flag or env var; no sidecar, no registry, no prompts. Emits a
/// single-line JSON object to stdout describing the outcome (always, even
/// on failure) plus optionally a copy to `--status-file`. Exit code is
/// 0 for `published` / `nochange` and 1 for `failed`.
async fn cmd_publish(mut args: PublishCliArgs) -> Result<()> {
    use serde_json::json;
    use statecraft_sync_core::convex_client::ConvexHttpClient;
    use statecraft_sync_core::publish::{
        run_ci_publish, CiPublishError, CiPublishSpec, PublishMode, PublishOutcome,
    };

    // A symlinked `--repo-root` or `--scratch-dir`, such as `/tmp` on macOS,
    // made the scratch import the entry through a path Vite could not follow.
    resolve_publish_paths(&mut args);

    // Derive the mode once so every downstream branch reads the same
    // value. clap's `conflicts_with` guarantees at most one of dry_run /
    // build_only is set.
    let mode = if args.dry_run {
        PublishMode::Validate
    } else if args.build_only {
        PublishMode::BuildOnly
    } else {
        PublishMode::Real
    };

    // The slug can come from `--slug` or from the manifest's own top-level
    // `slug:` — the manifest is the source of truth for the build (issue
    // #49), and the row it publishes to is part of that. Repeating it in a
    // workflow file is how CI and a laptop end up publishing to two
    // different rows. Resolved here, before the token gate, because the Real
    // path needs it earlier than `run_ci_publish` touches the manifest; the
    // extra parse costs a few ms and keeps `CiPublishSpec.slug` a plain
    // String for every downstream use.
    let mut resolved_slug = args.slug.clone();
    // A manifest that won't parse is reported in full by `run_ci_publish`
    // below. Track the failure so the slug gate stays quiet and lets the
    // real error through, rather than blaming a missing `--slug`.
    let mut manifest_unreadable = false;
    if resolved_slug.is_none() {
        let root = args.repo_root.as_deref();
        match statecraft_sync_core::live_source::manifest::load_manifest_with_root(&args.manifest, root) {
            Ok(m) => resolved_slug = m.slug,
            Err(_) => manifest_unreadable = true,
        }
    }

    let started_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    let emit = |payload: serde_json::Value| -> Result<()> {
        let serialized = serde_json::to_string(&payload)?;
        println!("{serialized}");
        if let Some(path) = args.status_file.as_ref() {
            std::fs::write(path, format!("{serialized}\n"))
                .with_context(|| format!("writing status file {}", path.display()))?;
        }
        Ok(())
    };

    let mode_label = match mode {
        PublishMode::Validate => "validate",
        PublishMode::BuildOnly => "buildonly",
        PublishMode::Real => "real",
    };
    // `command` is a command the error offers the user to run, such as the
    // folder's install command. The DS-import worker shows it on the run.
    let emit_failure_with_command = |title: &str,
                                     detail: String,
                                     suggestion: Option<String>,
                                     command: Option<&statecraft_sync_core::setup_command::SetupCommand>| {
        let payload = json!({
            "status": "failed",
            "designSystem": resolved_slug,
            "mode": mode_label,
            // Back-compat field — consumers that key off `dryRun: true`
            // still read correctly for the Validate path. BuildOnly +
            // Real both report `false` here; new consumers should switch
            // to the `mode` field.
            "dryRun": matches!(mode, PublishMode::Validate),
            "buildOnly": matches!(mode, PublishMode::BuildOnly),
            "startedAtMs": started_ms,
            "error": {
                "title": title,
                "detail": detail,
                "suggestion": suggestion,
                "command": command,
            },
        });
        let _ = emit(payload);
    };
    let emit_failure = |title: &str, detail: String, suggestion: Option<String>| {
        emit_failure_with_command(title, detail, suggestion, None)
    };

    // Validate + BuildOnly skip the token entirely (no Convex roundtrip).
    // Real publishes require the workspace bearer.
    let token = if matches!(mode, PublishMode::Real) {
        if resolved_slug.is_none() && !manifest_unreadable {
            return Err(anyhow::anyhow!(
                "--slug is required for a real publish. Pass `--slug <name>`, or declare a top-level `slug:` in {} (or `--dry-run` / `--build-only` to skip Convex entirely).",
                args.manifest.display()
            ));
        }
        args.token
            .clone()
            .or_else(|| ENV_TOKEN.get().cloned())
            .ok_or_else(|| {
                anyhow::anyhow!(
                    "Token required. Pass `--token <value>` or set STATECRAFT_TOKEN. Create with `statecraft tokens create`."
                )
            })?
    } else {
        String::new()
    };

    let deployment_url = match args.url {
        Some(u) => u,
        None => std::env::var("VITE_CONVEX_URL")
            .unwrap_or_else(|_| statecraft_sync_core::deployment::convex_url()),
    };

    let client = ConvexHttpClient::for_ci(deployment_url);

    let spec = CiPublishSpec {
        // Validate + BuildOnly never resolve the slug — pass an empty
        // placeholder so the spec struct stays uniform.
        slug: resolved_slug.clone().unwrap_or_default(),
        manifest_path: args.manifest.clone(),
        mode,
        yaml_for_row: args.yaml_for_row.clone(),
        // Build config (install / aliases / tailwind / cssEngine / …) all
        // comes from the manifest now (issue #49). The only publish-time
        // override is `--skip-install` for CI that installs in a prior step.
        skip_install_override: args.skip_install,
        strict_scope: args.strict_scope,
        // BuildOnly-only artifact emission for the DS-import render harness.
        // clap's `requires = "build_only"` guarantees these are None outside
        // BuildOnly; run_ci_publish ignores them on other modes regardless.
        emit_bundle_js: args.emit_bundle.clone(),
        emit_bundle_css: args.emit_css.clone(),
        repo_root: args.repo_root.clone(),
        scratch_dir: args.scratch_dir.clone(),
        leave_repo_unchanged: args.leave_repo_unchanged,
        statecraft_clone: args.statecraft_clone,
    };

    let outcome = run_ci_publish(&client, &token, spec).await;

    // Decision 11: publish is where an edit that has landed in the repo stops
    // being "pending". Only after a real publish — a dry-run or build-only
    // proved nothing, and a failure means the change ISN'T in the repo, which
    // is exactly when the pending edits still matter.
    //
    // Reported on stderr and never fatal. The bundle is already live; failing
    // the command here would tell CI the publish didn't happen when it did.
    if args.clear_pending_edits {
        let published_ds_id = match &outcome {
            Ok(PublishOutcome::Published {
                design_system_id, ..
            })
            | Ok(PublishOutcome::NoChange {
                design_system_id, ..
            }) => Some(design_system_id.clone()),
            _ => None,
        };
        if let Some(ds_id) = published_ds_id {
            match client.clear_pending_component_edits(&token, &ds_id).await {
                Ok(cleared) if cleared.is_empty() => {
                    eprintln!("--clear-pending-edits: no pending component edits to clear.");
                }
                Ok(cleared) => {
                    // Name them. This deletes other people's work by design
                    // (edits are workspace-wide), so the log is the only record
                    // anyone gets that it happened.
                    eprintln!(
                        "--clear-pending-edits: cleared {} pending component edit{} — {}.",
                        cleared.len(),
                        if cleared.len() == 1 { "" } else { "s" },
                        cleared.join(", ")
                    );
                }
                Err(e) => {
                    eprintln!(
                        "--clear-pending-edits: the publish succeeded but clearing pending \
                         edits failed: {e:#}. Clear them from the design system's page, or \
                         re-run this command."
                    );
                }
            }
        }
    }

    // Stderr-visible signal when this publish also bootstrapped the
    // `designSystems` row (no row existed at the slug in the token's
    // workspace before this run). Catches slug typos that would
    // otherwise silently create an orphan row. Stderr — not stdout —
    // keeps the JSON stdout contract clean for CI parsers.
    let announce_bootstrap = |slug: &str| {
        eprintln!(
            "First publish — bootstrapped design system '{slug}' in token's workspace."
        );
    };

    match outcome {
        Ok(PublishOutcome::Published {
            design_system_id,
            js_hash,
            css_hash,
            js_size,
            css_size,
            duration_ms,
            warnings,
            bootstrapped,
        }) => {
            if bootstrapped {
                announce_bootstrap(&resolved_slug.clone().unwrap_or_default());
            }
            emit(json!({
                "status": "published",
                "designSystem": resolved_slug,
                "designSystemId": design_system_id,
                "jsHash": js_hash,
                "cssHash": css_hash,
                "bytes": { "js": js_size, "css": css_size },
                "durationMs": duration_ms,
                "startedAtMs": started_ms,
                "warnings": warnings,
                "bootstrapped": bootstrapped,
            }))
        }
        Ok(PublishOutcome::NoChange {
            design_system_id,
            js_hash,
            duration_ms,
            warnings,
            bootstrapped,
        }) => {
            if bootstrapped {
                announce_bootstrap(&resolved_slug.clone().unwrap_or_default());
            }
            emit(json!({
                "status": "nochange",
                "designSystem": resolved_slug,
                "designSystemId": design_system_id,
                "jsHash": js_hash,
                "durationMs": duration_ms,
                "startedAtMs": started_ms,
                "warnings": warnings,
                "bootstrapped": bootstrapped,
            }))
        }
        Ok(PublishOutcome::Validated {
            duration_ms,
            warnings,
        }) => emit(json!({
            "status": "dryrun_ok",
            "designSystem": resolved_slug,
            "mode": "validate",
            "dryRun": true,
            "durationMs": duration_ms,
            "startedAtMs": started_ms,
            "warnings": warnings,
        })),
        Ok(PublishOutcome::BuildOnly {
            js_hash,
            css_hash,
            js_size,
            css_size,
            duration_ms,
            bundle_exports,
            warnings,
        }) => emit(json!({
            // Keep the existing `buildonly_ok` status string so worker /
            // CI consumers can key off a single value. The matching
            // `dryrun_ok` from the Validate path above is a deliberately
            // distinct value — Validate produces no bundle metadata, so
            // a single status would conflate two very different shapes.
            "status": "buildonly_ok",
            "designSystem": resolved_slug,
            "mode": "buildonly",
            "buildOnly": true,
            "jsHash": js_hash,
            "cssHash": css_hash,
            "bytes": { "js": js_size, "css": css_size },
            "bundleExports": bundle_exports,
            "durationMs": duration_ms,
            "startedAtMs": started_ms,
            "warnings": warnings,
        })),
        Err(CiPublishError::Manifest(err)) => {
            emit_failure(
                "Manifest error",
                format!("{err}"),
                Some("Check that --manifest points at a valid statecraft.yaml with a `build:` block (entry + framework).".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::FrameworkMismatch {
            slug,
            registered,
            requested,
        }) => {
            emit_failure(
                "Framework mismatch",
                format!(
                    "Design system `{slug}` is registered as `{registered}`, but the manifest declares `build.framework: {requested}`."
                ),
                Some(format!(
                    "Edit the manifest to set `build.framework: {registered}` to match the design system's registered framework, or re-import with the correct one."
                )),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::RowSchemaInvalid { summary }) => {
            emit_failure(
                "Manifest rejected by the canvas schema",
                format!(
                    "The manifest parses under the build's own structs but not under the schema the \
                     canvas enforces at render time, so publishing it would leave every frame in \
                     this workspace blank.\n\n{summary}"
                ),
                Some(
                    "Fix the paths named above. The usual causes are in `components[].props`: \
                     `type:` accepts only string | number | boolean | expression | color | token | \
                     icon (`enum` is not a prop type — use `type: string` with `options:`), \
                     `options:` entries are `{ label, value }` objects rather than bare strings, \
                     and the key for a preset value is `defaultValue:`, not `default:`."
                        .to_string(),
                ),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::ScopeMismatch { missing, .. }) => {
            emit_failure(
                "Scope mismatch (--strict-scope)",
                format!(
                    "Bundle exports {} name(s) not declared in the manifest's `scope:` block: {}.",
                    missing.len(),
                    missing.join(", "),
                ),
                Some("Add the names to the manifest's `scope:` block (only the ones you want to expose in state JSX), or re-run without --strict-scope to publish anyway.".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::ScopeMissingFromBundle { missing, .. }) => {
            emit_failure(
                "Scope references unknown bundle exports",
                format!(
                    "The manifest's `scope:` block declares {} name(s) that aren't exported by the built bundle: {}. The canvas resolver throws \"Named export not found in bundle: <name>\" when binding state JSX against these, so the published DS would be broken.",
                    missing.len(),
                    missing.join(", "),
                ),
                Some("Remove the unknown names from `scope:` (and from any `components:` entries that reference them). Common causes: compound-component access patterns (`CardList.Card` is not a separate export named `CardListCard`), internal-only exports the barrel doesn't re-export, or typos.".to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::BundleLoadFailed { message }) => {
            emit_failure(
                "The bundle fails to load",
                format!("The bundle built, but loading it threw: {message}"),
                Some(statecraft_sync_core::render_check::BUNDLE_LOAD_SUGGESTION.to_string()),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::Build(import_err)) => {
            emit_failure_with_command(
                &import_err.title,
                import_err.detail.clone(),
                import_err.suggestion.clone(),
                import_err.command.as_ref(),
            );
            std::process::exit(1);
        }
        Err(CiPublishError::Publish(err)) => {
            emit_failure(
                "Publish failed",
                format!("{err:#}"),
                Some("Check STATECRAFT_TOKEN (recognized, not revoked, scope includes `bundle:publish`). If the message above mentions membership, the token's creator may have left the workspace. Other failures are often transient — retry.".to_string()),
            );
            std::process::exit(1);
        }
    }
}

// -----------------------------------------------------------------------------
// `statecraft journey ...` — CLI front-end to the journey worker.
//
// These verbs are thin wrappers around the same Convex mutations the editor
// uses (`journeyImports:create`, `markJourneysPicked`, `submitRefinement`).
// The agent runs on the server's worker; the CLI just triggers and observes.
// -----------------------------------------------------------------------------

/// Validate a repo argument, mirroring `convex/lib/repoPath.ts`.
///
/// GitHub really is exactly two segments and stays strict — loosening it there
/// would accept paths the GitHub API can't address, failing much later as a
/// confusing 404. Any other host may nest (issue #207): GitLab groups go
/// several deep. No regex dep on the CLI crate, so this is a manual check.
fn validate_repo_spec(repo: &str, host: Option<&str>) -> Result<()> {
    let parts: Vec<&str> = repo.split('/').collect();
    let segments_ok = parts.iter().all(|p| is_valid_repo_segment(p));
    match host {
        None => {
            if parts.len() != 2 || !segments_ok {
                anyhow::bail!(
                    "Repo must be in `owner/name` form (got: {repo}). Example: `vercel/next.js`. \
                     For a repo on another host, pass --host (e.g. --host gitlab.com) and a path \
                     on that host.",
                );
            }
        }
        Some(h) => {
            if parts.len() < 2 || !segments_ok {
                anyhow::bail!(
                    "Repo must be a path on {h} with at least two segments (got: {repo}). \
                     Example: `group/subgroup/project`.",
                );
            }
        }
    }
    Ok(())
}

/// Reject an unusable `--host` before it reaches the server, with the git
/// address rules the server uses (`statecraft_sync_core::git_address`, a copy of
/// `convex/lib/ssrfGuard.ts`). The server checks again with its own settings,
/// and the worker checks the addresses the host resolves to. So this allows
/// private hosts and SSH addresses, which a server may refuse.
fn validate_host(host: Option<&str>) -> Result<()> {
    let Some(h) = host else { return Ok(()) };
    let opts = statecraft_sync_core::git_address::GitHostOptions { allow_private: true, allow_ssh: true };
    statecraft_sync_core::git_address::check_git_host(h, opts).map_err(|e| anyhow::anyhow!("--host {h:?}: {e}"))
}

/// Trim + bound-check the optional `--message` brief on `propose`/`export`.
/// Mirrors the Convex-side cap (brief-too-long at 4000 chars) so bad input
/// fails here with a friendly message instead of a server validation error.
fn validate_outbound_message(message: Option<&str>) -> Result<Option<&str>> {
    match message.map(str::trim) {
        None | Some("") => Ok(None),
        Some(m) if m.chars().count() > 4_000 => {
            anyhow::bail!("--message must be 4000 characters or fewer")
        }
        Some(m) => Ok(Some(m)),
    }
}

fn is_valid_repo_segment(seg: &str) -> bool {
    if seg.is_empty() {
        return false;
    }
    let chars: Vec<char> = seg.chars().collect();
    // First and last char must be alphanumeric; middle chars can also be
    // `.`, `_`, or `-`. Matches GitHub's user/repo naming with a tightened
    // boundary that matches the editor form's regex.
    let head_tail_ok = chars[0].is_ascii_alphanumeric()
        && chars[chars.len() - 1].is_ascii_alphanumeric();
    let mid_ok = chars
        .iter()
        .all(|c| c.is_ascii_alphanumeric() || matches!(*c, '.' | '_' | '-'));
    head_tail_ok && mid_ok
}

#[allow(clippy::too_many_arguments)]
async fn cmd_journey_import(
    repo: Option<&str>,
    folder: Option<&Path>,
    host: Option<&str>,
    workspace: &str,
    design_system: &str,
    journey: &str,
    summary: &str,
    repo_ref: Option<&str>,
    wait: bool,
    json: bool,
) -> Result<()> {
    let journey_trimmed = journey.trim();
    let summary_trimmed = summary.trim();
    if journey_trimmed.is_empty() {
        anyhow::bail!("--journey cannot be empty");
    }
    if summary_trimmed.is_empty() {
        anyhow::bail!("--summary cannot be empty");
    }
    // Resolve the folder BEFORE the run row exists, the same ordering
    // `cmd_ds_import_start` uses: a typo'd path should fail here rather than
    // leave a queued run nobody will ever serve.
    let folder_root = match folder {
        Some(f) => Some(resolve_import_folder(f)?),
        None => None,
    };
    let source = match (&folder_root, repo) {
        (Some((_, label)), _) => AgentImportSource::Folder { label },
        (None, Some(r)) => {
            validate_host(host)?;
            validate_repo_spec(r, host)?;
            AgentImportSource::Repo {
                repo_path: r,
                host,
                git_ref: repo_ref,
            }
        }
        (None, None) => anyhow::bail!(
            "pass a repository (`owner/name`) or `--folder <path>`. \
             A folder is read by this process and never leaves your machine, \
             but the command has to stay running for the whole import."
        ),
    };
    let label = match &source {
        AgentImportSource::Repo { repo_path, .. } => (*repo_path).to_string(),
        AgentImportSource::Folder { label } => format!("folder `{label}`"),
    };
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace).await?;
    let ds_row = resolve_design_system_row(&client, &ws.id, design_system).await?;
    let framework = ds_row
        .framework
        .clone()
        .unwrap_or_else(|| "react".into());
    if !json {
        eprintln!("→ starting targeted run on {label}");
    }
    let run_id = client
        .journey_create(
            &ws.id,
            &ds_row.id,
            &framework,
            &source,
            Some((journey_trimmed, summary_trimmed)),
        )
        .await?;
    // Start serving immediately: the worker may be on an ephemeral machine
    // that is already booting, and it blocks on the relay pairing.
    let serve = folder_root.as_ref().map(|(root, _)| {
        spawn_folder_serve(client.clone(), run_id.clone(), "journey", root.clone())
    });
    if json {
        // `repo` stays on the repo arm rather than being renamed: it is a
        // documented `--json` key and a script reading it predates --folder.
        let mut rec = serde_json::json!({ "runId": run_id, "mode": "import" });
        match &source {
            AgentImportSource::Repo { repo_path, .. } => {
                rec["repo"] = serde_json::json!(repo_path);
            }
            AgentImportSource::Folder { label } => {
                rec["folderLabel"] = serde_json::json!(label);
            }
        }
        println!("{rec}");
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!(
            "→ open: <editor>/w/{workspace}/journey-import/{run_id}",
        );
        if serve.is_some() {
            eprintln!("→ serving {label} — keep this command running until the run finishes");
        }
    }
    let result = if wait {
        journey_wait_for_terminal(&client, &run_id, json, None).await
    } else {
        if serve.is_some() && !json {
            eprintln!(
                "→ without --wait this command exits now and the folder stops being \
                 served. Re-run with --wait for a folder import."
            );
        }
        Ok(())
    };
    if let Some(handle) = serve {
        handle.abort();
    }
    result
}

async fn cmd_journey_survey(
    repo: &str,
    host: Option<&str>,
    workspace: &str,
    design_system: &str,
    repo_ref: Option<&str>,
    wait: bool,
    json: bool,
) -> Result<()> {
    validate_host(host)?;
    validate_repo_spec(repo, host)?;
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace).await?;
    let ds_row = resolve_design_system_row(&client, &ws.id, design_system).await?;
    let framework = ds_row
        .framework
        .clone()
        .unwrap_or_else(|| "react".into());
    if !json {
        eprintln!("→ starting survey run on {repo}");
    }
    let run_id = client
        .journey_create(
            &ws.id,
            &ds_row.id,
            &framework,
            // Survey has no `--folder` arm: `journey pick` spawns child build
            // runs on the worker, each of which needs the folder served, so a
            // folder survey means holding the serve across a user decision.
            // That is a design question, not plumbing.
            &AgentImportSource::Repo {
                repo_path: repo,
                host,
                git_ref: repo_ref,
            },
            None, // survey mode
        )
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "mode": "survey", "repo": repo })
        );
    } else {
        eprintln!("→ run id: {run_id}");
    }
    if wait {
        journey_wait_for_terminal(&client, &run_id, json, None).await
    } else {
        Ok(())
    }
}

async fn cmd_journey_pick(
    parent_run_id: &str,
    journey_ids: &[String],
    json: bool,
) -> Result<()> {
    if journey_ids.is_empty() {
        anyhow::bail!("Provide at least one journey id");
    }
    let client = signed_in_client()?;
    let child_run_ids = client
        .journey_pick(parent_run_id, journey_ids)
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({
                "parentRunId": parent_run_id,
                "childRunIds": child_run_ids,
            })
        );
    } else {
        eprintln!(
            "→ spawned {} child run{}",
            child_run_ids.len(),
            if child_run_ids.len() == 1 { "" } else { "s" }
        );
        for id in &child_run_ids {
            println!("{id}");
        }
    }
    Ok(())
}

async fn cmd_journey_refine(
    run_id: &str,
    text: &str,
    wait: bool,
    json: bool,
) -> Result<()> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        anyhow::bail!("Refinement text cannot be empty");
    }
    let client = signed_in_client()?;
    client.journey_submit_refinement(run_id, trimmed).await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "queued": true })
        );
    } else {
        eprintln!("→ refinement queued; worker will re-claim on its next poll");
    }
    if wait {
        journey_wait_for_terminal(&client, run_id, json, None).await
    } else {
        Ok(())
    }
}

async fn cmd_journey_status(
    run_id: &str,
    wait: bool,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let client = signed_in_client()?;
    if !wait {
        let run = match client.journey_get(run_id).await? {
            Some(r) => r,
            None => {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "not_found" })
                    );
                } else {
                    eprintln!("Run not found: {run_id}");
                }
                std::process::exit(3);
            }
        };
        emit_journey_status(&run, json);
        match run.status.as_str() {
            "failed" => std::process::exit(1),
            _ => Ok(()),
        }
    } else {
        journey_wait_for_terminal(&client, run_id, json, timeout_seconds).await
    }
}

/// Print one snapshot of a journey-import run. JSON mode is one record on
/// stdout; TTY mode is a small multi-line summary on stderr (so callers
/// that capture stdout for piping aren't polluted).
fn emit_journey_status(run: &JourneyImportRun, json: bool) {
    if json {
        let mut obj = serde_json::Map::new();
        obj.insert("runId".into(), serde_json::json!(run.id));
        obj.insert("status".into(), serde_json::json!(run.status));
        obj.insert("framework".into(), serde_json::json!(run.framework));
        if let Some(h) = &run.host_kind {
            obj.insert("hostKind".into(), serde_json::json!(h));
        }
        obj.insert("workspaceId".into(), serde_json::json!(run.workspace_id));
        if let Some(p) = &run.current_phase {
            obj.insert("currentPhase".into(), serde_json::json!(p));
        }
        if let Some(e) = &run.last_error {
            obj.insert("lastError".into(), serde_json::json!(e));
        }
        if let Some(pid) = &run.project_id {
            obj.insert("projectId".into(), serde_json::json!(pid));
        }
        if let Some(parent) = &run.parent_run_id {
            obj.insert("parentRunId".into(), serde_json::json!(parent));
        }
        if let Some(j) = &run.targeted_journey {
            obj.insert(
                "targetedJourney".into(),
                serde_json::json!({ "name": j.name, "summary": j.summary }),
            );
        }
        if !run.journeys.is_empty() {
            obj.insert(
                "journeys".into(),
                serde_json::json!(run
                    .journeys
                    .iter()
                    .map(|j| serde_json::json!({
                        "id": j.id,
                        "name": j.name,
                        "summary": j.summary,
                        "estStateCount": j.est_state_count,
                        "picked": j.picked,
                        "childRunId": j.child_run_id,
                    }))
                    .collect::<Vec<_>>()),
            );
        }
        obj.insert("updatedAt".into(), serde_json::json!(run.updated_at));
        println!("{}", serde_json::Value::Object(obj));
    } else {
        eprintln!("Run {}", run.id);
        eprintln!("  status: {}", run.status);
        if let Some(p) = &run.current_phase {
            eprintln!("  phase:  {p}");
        }
        if let Some(j) = &run.targeted_journey {
            eprintln!("  journey: {} — {}", j.name, j.summary);
        }
        if let Some(pid) = &run.project_id {
            eprintln!("  project: {pid}");
        }
        if let Some(e) = &run.last_error {
            eprintln!("  error:  {e}");
        }
        if !run.journeys.is_empty() {
            eprintln!("  proposed journeys ({}):", run.journeys.len());
            for j in &run.journeys {
                let pick_mark = if j.picked { " ✓" } else { "" };
                eprintln!(
                    "    {}{pick_mark}  {} — {}",
                    j.id, j.name, j.summary
                );
            }
        }
    }
}

/// Adaptive poll loop. Cadence: 500ms < 30s elapsed; 1s < 5min; 2s after.
/// Default outer timeout is 15 minutes; `--timeout 0` disables it.
///
/// Exit codes (process::exit):
///   0 — landed in `idle` / `done` / `awaiting_pick` (success for that mode)
///   1 — landed in `failed`
///   3 — run not found
/// 124 — timeout reached
async fn journey_wait_for_terminal(
    client: &ConvexHttpClient,
    run_id: &str,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let timeout = match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None => Some(std::time::Duration::from_secs(15 * 60)),
    };
    let start = std::time::Instant::now();
    let mut last_phase: Option<String> = None;

    loop {
        let elapsed = start.elapsed();
        if let Some(t) = timeout {
            if elapsed >= t {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "timeout" })
                    );
                } else {
                    eprintln!("→ timed out after {}s", elapsed.as_secs());
                }
                std::process::exit(124);
            }
        }

        let run = match client.journey_get(run_id).await? {
            Some(r) => r,
            None => {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "not_found" })
                    );
                } else {
                    eprintln!("→ run not found: {run_id}");
                }
                std::process::exit(3);
            }
        };

        // Streaming phase line on stderr (TTY only) when the phase
        // changes. JSON mode stays quiet until terminal.
        if !json {
            let phase_label = run
                .current_phase
                .clone()
                .unwrap_or_else(|| run.status.clone());
            if last_phase.as_deref() != Some(phase_label.as_str()) {
                eprintln!("→ {phase_label}");
                last_phase = Some(phase_label);
            }
        }

        // Terminal states. `awaiting_pick` is success-for-survey; `idle` /
        // `done` are success-for-build; `failed` is the failure verdict.
        match run.status.as_str() {
            "idle" | "done" | "awaiting_pick" => {
                emit_journey_status(&run, json);
                return Ok(());
            }
            "failed" => {
                emit_journey_status(&run, json);
                std::process::exit(1);
            }
            _ => {}
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        tokio::time::sleep(sleep_for).await;
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// `statecraft design-system import ...` — CLI front-end to the brownfield
// design-system import agent (issue #247).
//
// This was the last agent run in the product that required a browser, which
// mattered more than the asymmetry suggests: a design system is the first
// thing a workspace needs (`project create` and `journey import` both require
// `--design-system`), so a terminal-driven setup stopped at step one.
//
// Shape follows `journey import` above — same user-auth mutations the editor
// calls, same adaptive wait, same exit codes. The one thing it does that the
// journey verbs don't is serve a local folder itself; see
// `spawn_folder_serve`.
// ─────────────────────────────────────────────────────────────────────────────

/// What a wait loop is waiting *for*. The two goals differ only in whether
/// `idle` counts as arrival: the agent parks there deliberately, holding a
/// staged manifest for the user to review, so it's the finish line for `start`
/// and a waypoint for `--publish`.
#[derive(Debug, Clone, Copy, PartialEq)]
enum DsImportGoal {
    /// Agent has staged a config (or given up).
    Staged,
    /// Design system is live in the workspace (or the publish failed).
    Published,
}

/// Serve `root` to an import agent for the lifetime of one worker
/// connection, on a background task. `run_kind` is `"designSystem"` or
/// `"journey"`; it only steers which `authorizeFolderServe` mutation is
/// called, and the enforcement boundary inside `serve_folder_run` is the same
/// for both.
///
/// The tray guards the equivalent call with `is_authorized_import_root`,
/// because there the request arrives over IPC from a cross-origin editor page
/// that chose the path. Here the path came from this process's own argv — the
/// user typed it — so the picker check has nothing to add. Everything that
/// actually protects the folder (confinement, the secret deny-list, the
/// `.gitignore` prune, the size cap) lives inside `serve_folder_run` and
/// applies identically.
fn spawn_folder_serve(
    client: ConvexHttpClient,
    run_id: String,
    run_kind: &'static str,
    root: PathBuf,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        // Local mode: record the path on the run for the worker to read
        // directly. A team server gets the relay serve as before.
        match statecraft_sync_core::folder_serve::record_local_folder_if_local(
            &client, &run_id, run_kind, &root,
        )
        .await
        {
            Ok(true) => return,
            Ok(false) => {}
            Err(err) => {
                eprintln!("→ folder serve ended: {err:#}");
                return;
            }
        }
        if let Err(err) =
            statecraft_sync_core::folder_serve::serve_folder_run(&client, &run_id, run_kind, &root)
                .await
        {
            // Not fatal on its own: the run row carries the real verdict, and
            // the wait loop is watching it. A serve that never paired shows up
            // there as a clone/read failure with a message the user can act on.
            eprintln!("→ folder serve ended: {err:#}");
        }
    })
}

/// Canonicalize a `--folder` argument the same way the serve loop will, and
/// derive the display label. Rejecting here (rather than after the run row
/// exists) keeps a typo'd path from costing a queued run.
fn resolve_import_folder(folder: &Path) -> Result<(PathBuf, String)> {
    let root = std::fs::canonicalize(folder)
        .with_context(|| format!("Not a folder: {}", folder.display()))?;
    if !root.is_dir() {
        anyhow::bail!("Not a folder: {}", root.display());
    }
    let label = root
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "folder".to_string());
    Ok((root, label))
}

#[allow(clippy::too_many_arguments)]
async fn cmd_ds_import_start(
    repo: Option<&str>,
    folder: Option<&Path>,
    host: Option<&str>,
    workspace: &str,
    repo_ref: Option<&str>,
    framework: Option<&str>,
    publish: bool,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    // clap enforces that --folder excludes the rest; this catches the other
    // half — neither source given.
    if repo.is_none() && folder.is_none() {
        anyhow::bail!(
            "Give a repository (`acme/bazaar-ui`) or a local checkout (`--folder .`)."
        );
    }
    validate_host(host)?;
    if let Some(r) = repo {
        validate_repo_spec(r, host)?;
    }

    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace).await?;

    // Resolve the folder BEFORE creating the run, so a bad path fails without
    // leaving a queued row nobody will ever serve.
    let folder_root = match folder {
        Some(f) => Some(resolve_import_folder(f)?),
        None => None,
    };

    let source = match (&folder_root, repo) {
        (Some((_, label)), _) => AgentImportSource::Folder { label },
        (None, Some(r)) => AgentImportSource::Repo {
            repo_path: r,
            host,
            git_ref: repo_ref,
        },
        (None, None) => unreachable!("guarded above"),
    };

    if !json {
        match &folder_root {
            Some((root, _)) => eprintln!("→ importing from {}", root.display()),
            None => eprintln!("→ importing from {}", repo.unwrap_or("")),
        }
    }

    let run_id = client
        .ds_import_create(&ws.id, &source, framework)
        .await?;

    // Start serving immediately. The relay holds a serve socket for ~120s
    // waiting for the worker to join, and the worker can be dispatched the
    // moment the row lands — so this races the worker and needs to be
    // first. (Same ordering the editor uses.)
    let serve = match &folder_root {
        Some((root, _)) => Some(spawn_folder_serve(
            client.clone(),
            run_id.clone(),
            "designSystem",
            root.clone(),
        )),
        None => None,
    };

    if json {
        // Seed record, mirroring `journey import` / `propose` / `export`.
        println!(
            "{}",
            serde_json::json!({
                "runId": run_id,
                "workspaceId": ws.id,
                "source": match &folder_root {
                    Some((_, label)) => serde_json::json!({ "kind": "folder", "label": label }),
                    None => serde_json::json!({ "kind": "repo", "repo": repo, "host": host }),
                },
            })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{workspace}/design-system-import/{run_id}");
        if serve.is_some() {
            eprintln!("→ serving this folder to the agent — keep this terminal open");
        }
    }

    if !wait && !publish {
        if serve.is_some() && !json {
            eprintln!(
                "→ note: a folder import needs this command running. Re-run with --wait, or publish later with `design-system import publish {run_id} --folder <path>`."
            );
        }
        return Ok(());
    }

    // --publish is "don't stop for review", not "don't wait" — it implies the
    // wait, otherwise the process would exit before there was anything to
    // publish.
    ds_import_wait_for_terminal(&client, &run_id, DsImportGoal::Staged, json, timeout).await?;

    if !publish {
        return Ok(());
    }

    let run = ds_import_require_run(&client, &run_id).await?;
    if run.generated_manifest.is_none() {
        // Staged-goal wait returns Ok on `idle`, but idle without a manifest
        // means the agent gave up rather than paused for review, and there is
        // nothing to publish.
        if !json {
            eprintln!("→ nothing staged to publish");
        }
        std::process::exit(1);
    }

    ds_import_publish_and_wait(
        &client,
        &run_id,
        folder_root.as_ref().map(|(root, _)| root.as_path()),
        true,
        json,
        timeout,
    )
    .await
}

async fn cmd_ds_import_status(
    run_id: &str,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let client = signed_in_client()?;
    if wait {
        return ds_import_wait_for_terminal(&client, run_id, DsImportGoal::Staged, json, timeout)
            .await;
    }
    let run = ds_import_require_run(&client, run_id).await?;
    emit_ds_import_status(&run, json);
    Ok(())
}

async fn cmd_ds_import_publish(
    run_id: &str,
    folder: Option<&Path>,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let client = signed_in_client()?;
    let run = ds_import_require_run(&client, run_id).await?;

    // A folder run's publish is a SECOND worker invocation that re-materializes
    // the tree, so somebody has to be serving again. If this process didn't
    // start the run it has no idea where the checkout is — say so rather than
    // flipping the run to `publishing` and letting it time out at the relay.
    let root = match (run.repo_source.kind.as_str(), folder) {
        ("folder", Some(f)) => Some(resolve_import_folder(f)?.0),
        ("folder", None) => anyhow::bail!(
            "This run imported a local folder, so publishing needs it served again — pass `--folder <path>`."
        ),
        _ => None,
    };

    ds_import_publish_and_wait(&client, run_id, root.as_deref(), wait, json, timeout).await
}

async fn cmd_ds_import_refine(
    run_id: &str,
    text: &str,
    folder: Option<&Path>,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        anyhow::bail!("Refinement text cannot be empty");
    }
    let client = signed_in_client()?;
    let run = ds_import_require_run(&client, run_id).await?;

    // Same story as publish: re-running the agent means re-reading the code.
    let root = match (run.repo_source.kind.as_str(), folder) {
        ("folder", Some(f)) => Some(resolve_import_folder(f)?.0),
        ("folder", None) => anyhow::bail!(
            "This run imported a local folder, so refining needs it served again — pass `--folder <path>`."
        ),
        _ => None,
    };

    let _serve = root
        .as_ref()
        .map(|r| spawn_folder_serve(client.clone(), run_id.to_string(), "designSystem", r.clone()));

    client.ds_import_submit_refinement(run_id, trimmed).await?;
    if !json {
        eprintln!("→ refinement submitted");
    }
    if wait {
        ds_import_wait_for_terminal(&client, run_id, DsImportGoal::Staged, json, timeout).await
    } else {
        Ok(())
    }
}

async fn cmd_ds_import_cancel(run_id: &str, json: bool) -> Result<()> {
    let client = signed_in_client()?;
    client.ds_import_cancel(run_id).await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "status": "cancel_requested" })
        );
    } else {
        eprintln!("→ cancellation requested; the worker stops at its next turn");
    }
    Ok(())
}

/// Fetch a run or exit 3. `getById` returns null both for a missing row and for
/// one the caller can't see, so the two collapse into the same message.
async fn ds_import_require_run(
    client: &ConvexHttpClient,
    run_id: &str,
) -> Result<DesignSystemImportRun> {
    match client.ds_import_get(run_id).await? {
        Some(r) => Ok(r),
        None => {
            eprintln!("→ run not found: {run_id}");
            std::process::exit(3);
        }
    }
}

/// Re-serve (folder runs), flip the run to `publishing`, optionally wait.
///
/// Serving comes first and deliberately so: `publishToWorkspace` schedules the
/// worker immediately, so the daemon has to be parked at the relay before the
/// flip, not after. This mirrors `DesignSystemImportRoute.tsx`'s `onPublish`.
async fn ds_import_publish_and_wait(
    client: &ConvexHttpClient,
    run_id: &str,
    folder_root: Option<&Path>,
    wait: bool,
    json: bool,
    timeout: Option<u64>,
) -> Result<()> {
    let _serve = folder_root
        .map(|root| {
            spawn_folder_serve(client.clone(), run_id.to_string(), "designSystem", root.to_path_buf())
        });

    let ack = client.ds_import_publish(run_id).await?;
    if !json {
        match ack.status.as_deref() {
            Some("done") => eprintln!("→ already published"),
            _ => eprintln!("→ publishing"),
        }
    }
    if wait {
        ds_import_wait_for_terminal(client, run_id, DsImportGoal::Published, json, timeout).await
    } else {
        if json {
            println!(
                "{}",
                serde_json::json!({
                    "runId": run_id,
                    "status": ack.status,
                    "designSystemId": ack.design_system_id,
                })
            );
        }
        Ok(())
    }
}

/// Adaptive poll loop, same cadence + timeout semantics as
/// [`journey_wait_for_terminal`]: 500ms < 30s elapsed; 1s < 5min; 2s after.
///
/// Exit codes (process::exit):
///   0 — reached the goal
///   1 — landed in `failed`
///   3 — run not found
/// 124 — timeout reached
async fn ds_import_wait_for_terminal(
    client: &ConvexHttpClient,
    run_id: &str,
    goal: DsImportGoal,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let timeout = match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None => Some(std::time::Duration::from_secs(15 * 60)),
    };
    let start = std::time::Instant::now();
    let mut last_phase: Option<String> = None;

    loop {
        let elapsed = start.elapsed();
        if let Some(t) = timeout {
            if elapsed >= t {
                if json {
                    println!(
                        "{}",
                        serde_json::json!({ "runId": run_id, "error": "timeout" })
                    );
                } else {
                    eprintln!("→ timed out after {}s", elapsed.as_secs());
                }
                std::process::exit(124);
            }
        }

        let run = ds_import_require_run(client, run_id).await?;

        if !json {
            let phase_label = run
                .current_phase
                .clone()
                .unwrap_or_else(|| run.status.clone());
            if last_phase.as_deref() != Some(phase_label.as_str()) {
                eprintln!("→ {phase_label}");
                last_phase = Some(phase_label);
            }
        }

        match run.status.as_str() {
            "failed" => {
                emit_ds_import_status(&run, json);
                std::process::exit(1);
            }
            "done" => {
                emit_ds_import_status(&run, json);
                return Ok(());
            }
            // The review pause. Terminal for `start`, a waypoint for --publish.
            "idle" if goal == DsImportGoal::Staged => {
                emit_ds_import_status(&run, json);
                return Ok(());
            }
            _ => {}
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        tokio::time::sleep(sleep_for).await;
    }
}

/// One snapshot of a DS-import run. JSON mode is a single record on stdout;
/// human mode is stderr lines, so `--json` stays pipeable.
fn emit_ds_import_status(run: &DesignSystemImportRun, json: bool) {
    let included: Vec<&DsImportProposedComponent> =
        run.proposed_components.iter().filter(|c| c.included).collect();

    if json {
        let mut obj = serde_json::Map::new();
        obj.insert("runId".into(), serde_json::json!(run.id));
        obj.insert("status".into(), serde_json::json!(run.status));
        obj.insert("workspaceId".into(), serde_json::json!(run.workspace_id));
        obj.insert("sourceKind".into(), serde_json::json!(run.repo_source.kind));
        if let Some(p) = &run.current_phase {
            obj.insert("currentPhase".into(), serde_json::json!(p));
        }
        if let Some(e) = &run.last_error {
            obj.insert("lastError".into(), serde_json::json!(e));
        }
        if let Some(h) = &run.classified_hint {
            obj.insert("classifiedHint".into(), serde_json::json!(h));
        }
        obj.insert(
            "staged".into(),
            serde_json::json!(run.generated_manifest.is_some()),
        );
        if !run.proposed_components.is_empty() {
            obj.insert(
                "components".into(),
                serde_json::json!(included
                    .iter()
                    .map(|c| serde_json::json!({ "name": c.name, "category": c.category }))
                    .collect::<Vec<_>>()),
            );
        }
        if let Some(id) = &run.final_design_system_id {
            obj.insert("designSystemId".into(), serde_json::json!(id));
        }
        obj.insert("updatedAt".into(), serde_json::json!(run.updated_at));
        println!("{}", serde_json::Value::Object(obj));
    } else {
        eprintln!("Run {}", run.id);
        eprintln!("  status: {}", run.status);
        if let Some(p) = &run.current_phase {
            eprintln!("  phase:  {p}");
        }
        if !included.is_empty() {
            eprintln!("  components ({}):", included.len());
            for chunk in included.chunks(6) {
                eprintln!(
                    "    {}",
                    chunk
                        .iter()
                        .map(|c| c.name.as_str())
                        .collect::<Vec<&str>>()
                        .join("  ")
                );
            }
        }
        if let Some(id) = &run.final_design_system_id {
            eprintln!("  design system: {id}");
        }
        if let Some(e) = &run.last_error {
            eprintln!("  error:  {e}");
        }
        if let Some(h) = &run.classified_hint {
            eprintln!("  hint:   {h}");
        }
        // The one thing the status line can't convey on its own: `idle` means
        // two different things depending on whether a manifest got staged.
        if run.status == "idle" {
            if run.generated_manifest.is_some() {
                eprintln!("  → staged and waiting for you: `design-system import publish {}`", run.id);
            } else {
                eprintln!("  → the agent stopped without a workable config");
            }
        }
    }
}

// ── Outbound agents (issue #208 propose / #186 export) ──────────────────────

/// Resolve a project reference (slug / id / name) within a workspace.
async fn resolve_project_in_workspace(
    client: &ConvexHttpClient,
    workspace_id: &str,
    hint: &str,
) -> Result<ProjectSummary> {
    let projects = client.list_accessible_projects().await?;
    let in_ws: Vec<&ProjectSummary> = projects
        .iter()
        .filter(|p| p.workspace_id == workspace_id)
        .collect();
    if let Some(p) = in_ws
        .iter()
        .find(|p| p.id == hint || p.slug == hint || p.name == hint)
    {
        return Ok((*p).clone());
    }
    let avail = in_ws
        .iter()
        .map(|p| p.slug.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    if avail.is_empty() {
        anyhow::bail!("Project '{hint}' not found in this workspace (it has no projects yet).");
    }
    anyhow::bail!("Project '{hint}' not found in this workspace. Available: {avail}");
}

#[allow(clippy::too_many_arguments)]
async fn cmd_propose(
    project: &str,
    workspace: &str,
    repo: &str,
    host: Option<&str>,
    base: Option<&str>,
    unit: &str,
    state: Option<&str>,
    destination: &str,
    team: Option<&str>,
    parent: Option<&str>,
    message: Option<&str>,
    out: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    validate_host(host)?;
    validate_repo_spec(repo, host)?;
    let message = validate_outbound_message(message)?;
    if unit != "project" && unit != "state" {
        anyhow::bail!("--unit must be 'project' or 'state'");
    }
    if unit == "state" && state.is_none() {
        anyhow::bail!("--state is required when --unit state");
    }
    const DESTINATIONS: [&str; 4] = ["github-issue", "markdown", "linear", "notion"];
    if !DESTINATIONS.contains(&destination) {
        anyhow::bail!(
            "--destination must be one of: {}",
            DESTINATIONS.join(", ")
        );
    }
    // The id-carrying destinations need their coordinate, and it's specific to
    // them — reject a mismatched flag loudly rather than dropping it silently,
    // and catch the missing one here so it fails before the network call rather
    // than as an opaque server ArgumentValidationError (the C2 bug).
    match destination {
        "linear" if team.is_none() => {
            anyhow::bail!("--destination linear requires --team <teamId>")
        }
        "notion" if parent.is_none() => {
            anyhow::bail!("--destination notion requires --parent <parentId>")
        }
        _ => {}
    }
    if team.is_some() && destination != "linear" {
        anyhow::bail!("--team only applies to --destination linear");
    }
    if parent.is_some() && destination != "notion" {
        anyhow::bail!("--parent only applies to --destination notion");
    }
    if out.is_some() && !wait {
        anyhow::bail!("--out requires --wait (the plan isn't ready until the run finishes)");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace).await?;
    let proj = resolve_project_in_workspace(&client, &ws.id, project).await?;
    if !json {
        eprintln!("→ proposing {} to {repo} ({destination})", proj.slug);
    }
    let run_id = client
        .proposal_create(
            &ws.id, &proj.id, unit, state, repo, host, base, destination, team, parent, message,
        )
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "mode": "propose", "repo": repo, "destination": destination })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{workspace}/proposal/{run_id}");
    }
    if !wait {
        return Ok(());
    }
    outbound_wait_for_terminal(&client, &run_id, "proposal", json, timeout).await?;
    // Reaching here means the run landed idle/done (failed/timeout/not-found
    // exit the process inside the wait loop). If asked, write the plan out.
    if let Some(out_path) = out {
        match client.proposal_get(&run_id).await? {
            Some(run) => match run.plan_markdown {
                Some(md) => {
                    std::fs::write(out_path, md)
                        .with_context(|| format!("writing plan to {out_path}"))?;
                    if !json {
                        eprintln!("→ wrote plan to {out_path}");
                    }
                }
                None => {
                    if !json {
                        eprintln!("→ no plan Markdown to write (the run produced none)");
                    }
                }
            },
            None => {
                if !json {
                    eprintln!("→ run not found when reading plan: {run_id}");
                }
            }
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn cmd_export(
    project: &str,
    workspace: &str,
    repo: &str,
    host: Option<&str>,
    base: &str,
    unit: &str,
    state: Option<&str>,
    verify_cmd: Option<&str>,
    allow_dependency_changes: bool,
    message: Option<&str>,
    wait: bool,
    timeout: Option<u64>,
    json: bool,
) -> Result<()> {
    // The same two guards `propose` runs. Whether a host can actually TAKE a
    // change request isn't decided here — the CLI can't know a connection's
    // provider, so `exportRuns:create` refuses a non-GitLab git host at create
    // time (`git-write-unsupported`), before any tokens are spent.
    validate_host(host)?;
    validate_repo_spec(repo, host)?;
    let message = validate_outbound_message(message)?;
    if unit != "single" && unit != "feature" {
        anyhow::bail!("--unit must be 'single' or 'feature'");
    }
    if unit == "single" && state.is_none() {
        anyhow::bail!("--state is required when --unit single");
    }
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace).await?;
    let proj = resolve_project_in_workspace(&client, &ws.id, project).await?;
    let state_ids: Vec<String> = state.map(|s| vec![s.to_string()]).unwrap_or_default();
    // What to CALL the target. On another host the repo argument is only half
    // the coordinates, so print (and report in --json) the same `host/path`
    // string the run page and Activity feed show.
    let target_display = match host {
        Some(h) => format!("{h}/{repo}"),
        None => repo.to_string(),
    };
    if !json {
        eprintln!("→ exporting {} to {target_display} (base {base})", proj.slug);
    }
    let run_id = client
        .export_create(
            &ws.id,
            &proj.id,
            unit,
            &state_ids,
            repo,
            host,
            base,
            verify_cmd,
            allow_dependency_changes,
            message,
        )
        .await?;
    if json {
        println!(
            "{}",
            serde_json::json!({ "runId": run_id, "mode": "export", "repo": target_display })
        );
    } else {
        eprintln!("→ run id: {run_id}");
        eprintln!("→ open: <editor>/w/{workspace}/export/{run_id}");
    }
    if wait {
        outbound_wait_for_terminal(&client, &run_id, "export", json, timeout).await
    } else {
        Ok(())
    }
}

fn emit_outbound_status(run: &OutboundRun, kind: &str, json: bool) {
    let link = run.issue_url.clone().or_else(|| run.pr_url.clone());
    if json {
        println!(
            "{}",
            serde_json::json!({
                "runId": run.id,
                "status": run.status,
                "currentPhase": run.current_phase,
                "issueNumber": run.issue_number,
                "issueUrl": run.issue_url,
                "prNumber": run.pr_number,
                "prUrl": run.pr_url,
                "planTitle": run.plan_title,
                "hasPlan": run.plan_markdown.is_some(),
                "lastError": run.last_error,
            })
        );
    } else {
        eprintln!("→ {kind} {} ({})", run.status, run.id);
        if let Some(url) = link {
            eprintln!("→ {url}");
        } else if run.plan_markdown.is_some() {
            // Markdown destination — no external link. Point at the app (or
            // suggest --out to save it locally).
            eprintln!("→ plan ready — view/copy it in the app, or re-run with --out <file>");
        }
        if let Some(err) = &run.last_error {
            eprintln!("→ error: {err}");
        }
    }
}

/// Adaptive poll loop for outbound runs. Exit codes mirror the import
/// taxonomy: 0 = idle/done, 1 = failed, 3 = not found, 124 = timeout.
async fn outbound_wait_for_terminal(
    client: &ConvexHttpClient,
    run_id: &str,
    kind: &str,
    json: bool,
    timeout_seconds: Option<u64>,
) -> Result<()> {
    let timeout = match timeout_seconds {
        Some(0) => None,
        Some(s) => Some(std::time::Duration::from_secs(s)),
        None => Some(std::time::Duration::from_secs(15 * 60)),
    };
    let start = std::time::Instant::now();
    let mut last_phase: Option<String> = None;

    loop {
        let elapsed = start.elapsed();
        if let Some(t) = timeout {
            if elapsed >= t {
                if json {
                    println!("{}", serde_json::json!({ "runId": run_id, "error": "timeout" }));
                } else {
                    eprintln!("→ timed out after {}s", elapsed.as_secs());
                }
                std::process::exit(124);
            }
        }

        let run = if kind == "proposal" {
            client.proposal_get(run_id).await?
        } else {
            client.export_get(run_id).await?
        };
        let run = match run {
            Some(r) => r,
            None => {
                if json {
                    println!("{}", serde_json::json!({ "runId": run_id, "error": "not_found" }));
                } else {
                    eprintln!("→ run not found: {run_id}");
                }
                std::process::exit(3);
            }
        };

        if !json {
            let phase_label = run.current_phase.clone().unwrap_or_else(|| run.status.clone());
            if last_phase.as_deref() != Some(phase_label.as_str()) {
                eprintln!("→ {phase_label}");
                last_phase = Some(phase_label);
            }
        }

        match run.status.as_str() {
            "idle" | "done" => {
                emit_outbound_status(&run, kind, json);
                return Ok(());
            }
            "failed" => {
                emit_outbound_status(&run, kind, json);
                std::process::exit(1);
            }
            _ => {}
        }

        let sleep_for = if elapsed < std::time::Duration::from_secs(30) {
            std::time::Duration::from_millis(500)
        } else if elapsed < std::time::Duration::from_secs(5 * 60) {
            std::time::Duration::from_secs(1)
        } else {
            std::time::Duration::from_secs(2)
        };
        tokio::time::sleep(sleep_for).await;
    }
}

async fn cmd_tokens_create(
    workspace_ref: &str,
    name: &str,
    scopes: &[String],
) -> Result<()> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        anyhow::bail!("--name cannot be empty");
    }
    // De-dupe scopes client-side so `--scope bundle:publish --scope bundle:publish`
    // doesn't trip the server-side "no duplicates" guard. Clap already
    // restricted to the allowed value set via `value_parser`.
    let mut deduped: Vec<String> = Vec::new();
    for s in scopes {
        if !deduped.iter().any(|x| x == s) {
            deduped.push(s.clone());
        }
    }
    // `None` lets the server default to `['bundle:publish']` (back-compat
    // for existing CI scripts that pre-date the PR-review feature).
    let scopes_arg: Option<&[String]> = if deduped.is_empty() {
        None
    } else {
        Some(&deduped)
    };
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let created = client
        .create_workspace_api_token(&ws.id, trimmed, scopes_arg, None)
        .await
        .context("workspaceApiTokens:create")?;
    let effective_scopes = if deduped.is_empty() {
        vec!["bundle:publish".to_string()]
    } else {
        deduped
    };
    println!();
    println!(
        "API token created for workspace '{}' ({}).",
        ws.name, ws.slug
    );
    println!("Scopes: {}", effective_scopes.join(", "));
    println!("Save this token NOW — it can't be shown again:");
    println!();
    println!("  {}", created.token);
    println!();
    println!("Token id: {}", created.token_id);
    let env_hint = if effective_scopes.iter().any(|s| s == "pr-review:run")
        && !effective_scopes.iter().any(|s| s == "bundle:publish")
    {
        "STATECRAFT_PR_REVIEW_TOKEN"
    } else {
        "STATECRAFT_TOKEN"
    };
    println!("Suggested env var: {}", env_hint);
    Ok(())
}

async fn cmd_tokens_list(workspace_ref: &str) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client
        .list_workspace_api_tokens(&ws.id)
        .await
        .context("workspaceApiTokens:list")?;
    if rows.is_empty() {
        println!(
            "No API tokens for workspace '{}'. Create one with `statecraft tokens create --workspace {} --name <label>`.",
            ws.name, ws.slug
        );
        return Ok(());
    }
    println!(
        "{:<32} {:<24} {:<32} {:<20} STATUS",
        "ID", "NAME", "SCOPES", "LAST USED",
    );
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0);
    for r in rows {
        let status = if let Some(rev) = r.revoked_at {
            format!("revoked ({})", relative_time(rev, now_ms))
        } else if r.expires_at.map(|e| e < now_ms).unwrap_or(false) {
            "expired".to_string()
        } else {
            "active".to_string()
        };
        let last_used = match r.last_used_at {
            Some(ts) => relative_time(ts, now_ms),
            None => "never".to_string(),
        };
        let scopes = if r.scopes.is_empty() {
            "(none)".to_string()
        } else {
            r.scopes.join(",")
        };
        println!(
            "{:<32} {:<24} {:<32} {:<20} {}",
            r.id, r.name, scopes, last_used, status
        );
    }
    Ok(())
}

async fn cmd_tokens_revoke(workspace_ref: &str, token_ref: &str, yes: bool) -> Result<()> {
    let client = signed_in_client()?;
    let ws = resolve_workspace_summary(&client, workspace_ref).await?;
    let rows = client.list_workspace_api_tokens(&ws.id).await?;
    let row = rows
        .iter()
        .find(|r| r.id == token_ref || r.name == token_ref)
        .ok_or_else(|| {
            let names = rows
                .iter()
                .filter(|r| r.revoked_at.is_none())
                .map(|r| r.name.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            if names.is_empty() {
                anyhow::anyhow!("No matching token. Workspace '{}' has no active tokens.", ws.slug)
            } else {
                anyhow::anyhow!(
                    "Token '{token_ref}' not found in workspace '{}'. Active: {names}",
                    ws.slug
                )
            }
        })?;
    if row.revoked_at.is_some() {
        println!("Token '{}' is already revoked.", row.name);
        return Ok(());
    }
    if !confirm_destructive(
        &format!("Revoke token '{}' in workspace '{}'?", row.name, ws.slug),
        yes,
    )? {
        println!("Aborted.");
        return Ok(());
    }
    client.revoke_workspace_api_token(&row.id).await?;
    println!("Revoked token '{}'.", row.name);
    Ok(())
}

fn relative_time(ts_ms: f64, now_ms: f64) -> String {
    let delta = (now_ms - ts_ms).max(0.0);
    let secs = (delta / 1000.0) as u64;
    if secs < 60 {
        format!("{secs}s ago")
    } else if secs < 3600 {
        format!("{}m ago", secs / 60)
    } else if secs < 86400 {
        format!("{}h ago", secs / 3600)
    } else {
        format!("{}d ago", secs / 86400)
    }
}

/// Interactive y/N prompt for destructive operations. `--yes` short-circuits
/// the prompt; otherwise the user must type `y`/`yes` (case-insensitive).
/// Returns `Ok(true)` if confirmed, `Ok(false)` if declined.
///
/// Off-TTY (or with `--non-interactive`) and no `--yes`, returns a
/// helpful error rather than hanging on stdin — scripts must opt in to
/// destructive actions explicitly.
fn confirm_destructive(prompt: &str, yes_flag: bool) -> Result<bool> {
    if yes_flag {
        return Ok(true);
    }
    if !can_prompt() {
        anyhow::bail!(
            "Refusing to delete without confirmation in non-interactive mode. \
             Pass --yes to confirm."
        );
    }
    use dialoguer::{theme::ColorfulTheme, Confirm};
    let confirmed = Confirm::with_theme(&ColorfulTheme::default())
        .with_prompt(prompt)
        .default(false)
        .interact()
        .context("reading confirmation")?;
    Ok(confirmed)
}



// ---------------------------------------------------------------------------
// statecraft local
// ---------------------------------------------------------------------------

async fn cmd_local_stack_start(bundle: Option<PathBuf>, no_open: bool, port: Option<u16>) -> Result<()> {
    use statecraft_sync_core::local_stack;
    let opts = local_stack::StartOptions {
        bundle,
        editor_port: port,
        canvas_port: port.map(|p| p + 1),
        backend_port: None,
        // Folder sync runs as a child of the stack, so the sync folder works
        // with no desktop app.
        sync: true,
    };
    let (mut child, ready) = local_stack::start(&opts, std::process::Stdio::inherit()).await?;
    let editor = ready.editor_url.clone().unwrap_or_default();
    // The stack runs as this process's child and stops when this process
    // exits. A failed sign-in must not end this process, or it takes a
    // working stack down with it. Every later `statecraft` command signs in
    // to a running stack by itself, so a warning is enough.
    let adopted = local_stack::adopt(&ready).await;
    // The launcher has already printed the address on stderr.
    println!("{}", start_message(&editor, adopted.as_ref().err()));
    mention_old_live_files();
    println!();
    println!("Next, import your components:");
    println!("  1. Run `statecraft mcp install` to connect Claude Code, Codex or Cursor.");
    println!("  2. Open your component repository in that agent.");
    println!("  3. Ask it: \"Import this repo's components into Statecraft\"");
    if !no_open {
        let _ = std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" })
            .arg(&editor)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
    }
    // The launcher exits straight away when a stack was already running, and
    // that is success: there is nothing left to wait for.
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    println!("Press Ctrl-C to stop.");
    // Ctrl-C reaches the launcher too (same process group), and it stops its
    // children. Waiting here keeps this command in the foreground until then.
    let status = child.wait().await?;
    if !status.success() {
        bail!("local Statecraft stopped ({status})");
    }
    Ok(())
}

/// What `statecraft local start` prints once the stack is ready.
/// `sign_in_error` is set when this command could not sign in to the stack.
fn start_message(editor: &str, sign_in_error: Option<&anyhow::Error>) -> String {
    match sign_in_error {
        None => format!("Statecraft is running at {editor}. The statecraft command now uses it."),
        Some(err) => format!(
            "Statecraft is running at {editor}. The statecraft command could not sign in to it: {err:#}. \
             It will try again the next time you run a statecraft command."
        ),
    }
}

fn cmd_local_stack_stop() -> Result<()> {
    use statecraft_sync_core::local_stack::{stop_and_wait, Stopped, STOP_WAIT};
    match stop_and_wait(STOP_WAIT)? {
        Stopped::NotRunning => println!("Local Statecraft is not running."),
        Stopped::Stopped => println!("Local Statecraft has stopped."),
        Stopped::StillStopping { pid } => bail!(
            "Local Statecraft is still stopping after {} seconds (process {pid}). Run `statecraft local status` \
             to check, then start it again once it says it is not running.",
            STOP_WAIT.as_secs()
        ),
    }
    Ok(())
}

fn cmd_local_stack_status(json: bool) -> Result<()> {
    let running = statecraft_sync_core::local_stack::running();
    if json {
        let body = match &running {
            Some((pid, r)) => serde_json::json!({
                "running": true,
                "pid": pid,
                "editorUrl": r.editor_url,
                "convexUrl": r.convex_url,
                "version": r.version,
            }),
            None => serde_json::json!({ "running": false }),
        };
        println!("{}", serde_json::to_string_pretty(&body)?);
        return Ok(());
    }
    match running {
        Some((_, r)) => println!(
            "Running at {}",
            r.editor_url.as_deref().unwrap_or(&r.convex_url)
        ),
        None => {
            println!("Not running. Start it with `statecraft local start`.");
            std::process::exit(1);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn an_older_server_that_refuses_replace_source_path_gets_a_plain_message() {
        let old = anyhow::anyhow!("ArgumentValidationError: Object contains extra field `replaceSourcePath` that is not in the validator.");
        assert_eq!(
            replace_source_refused("Button", &old),
            "Your team's Statecraft server is older and kept the stored source file for Button. \
             Update the server, or discard the edit and start again."
        );
        // Another validation error is not taken for an older server.
        let other_field = anyhow::anyhow!("ArgumentValidationError: Object contains extra field `foo` that is not in the validator.");
        assert!(replace_source_refused("Button", &other_field).starts_with("Statecraft could not change"));
        let other = anyhow::anyhow!("not signed in");
        assert_eq!(
            replace_source_refused("Button", &other),
            "Statecraft could not change the stored source file for Button: not signed in"
        );
    }

    /// Another member's log path names their home folder. It is shown only
    /// when the file is on this computer.
    #[test]
    fn a_log_path_is_shown_only_when_the_log_is_on_this_computer() {
        let home = tempfile::tempdir().unwrap();
        let log = home.path().join("code/app/.statecraft-live-build/ui/build.log");
        std::fs::create_dir_all(log.parent().unwrap()).unwrap();
        std::fs::write(&log, "x").unwrap();
        let here = "~/code/app/.statecraft-live-build/ui/build.log";
        assert_eq!(log_on_this_computer(here, Some(home.path())), Some(log));
        assert_eq!(log_on_this_computer("~/elsewhere/build.log", Some(home.path())), None);
        assert_eq!(log_on_this_computer(here, None), None);
    }

    #[cfg(unix)]
    #[test]
    fn publish_resolves_a_symlinked_repo_root_and_scratch_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        std::fs::create_dir_all(&real).unwrap();
        let link = tmp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let real = real.canonicalize().unwrap();
        let mut args = PublishCliArgs {
            repo_root: Some(link.clone()),
            scratch_dir: Some(link.join(".statecraft-live-build/acme")),
            ..Default::default()
        };
        resolve_publish_paths(&mut args);
        assert_eq!(args.repo_root.as_deref(), Some(real.as_path()));
        assert_eq!(args.scratch_dir, Some(real.join(".statecraft-live-build/acme")));
    }

    #[test]
    fn component_edit_source_refuses_a_file_from_a_package() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(std::process::Command::new("git").arg("-C").arg(root).args(["init", "-q"]).status().unwrap().success());
        std::fs::create_dir_all(root.join("node_modules/fakeui/src")).unwrap();
        std::fs::write(root.join("node_modules/fakeui/src/Button.tsx"), "").unwrap();
        let err = locate_component_source(root, "Button", Some("node_modules/fakeui/src/Button.tsx")).unwrap_err();
        assert_eq!(
            err.to_string(),
            "node_modules/fakeui/src/Button.tsx comes from a package, so it cannot be edited here. No files were changed."
        );
    }

    #[test]
    fn component_edit_source_refuses_a_file_outside_the_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("acme");
        std::fs::create_dir_all(&root).unwrap();
        assert!(std::process::Command::new("git").arg("-C").arg(&root).args(["init", "-q"]).status().unwrap().success());
        std::fs::write(tmp.path().join("Button.tsx"), "").unwrap();
        let err = locate_component_source(&root, "Button", Some("../Button.tsx")).unwrap_err();
        assert!(err.to_string().starts_with("../Button.tsx is outside the repository at "), "{err}");
        assert!(err.to_string().ends_with("No files were changed."), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn component_edit_source_keeps_a_linked_workspace_package_as_its_real_path() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(std::process::Command::new("git").arg("-C").arg(root).args(["init", "-q"]).status().unwrap().success());
        std::fs::create_dir_all(root.join("packages/ui/src")).unwrap();
        std::fs::write(root.join("packages/ui/src/Button.tsx"), "").unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::os::unix::fs::symlink(root.join("packages/ui"), root.join("node_modules/ui")).unwrap();
        let rel = locate_component_source(root, "Button", Some("node_modules/ui/src/Button.tsx")).unwrap();
        assert_eq!(rel, "packages/ui/src/Button.tsx");
        let rel = locate_component_source(root, "Button", Some("packages/ui/src/Button.tsx")).unwrap();
        assert_eq!(rel, "packages/ui/src/Button.tsx");
    }

    fn planned(rel: &str, create: bool) -> statecraft_sync_core::folder_apply::PlannedFile {
        statecraft_sync_core::folder_apply::PlannedFile {
            rel: rel.to_string(),
            sha256_before: String::new(),
            sha256_after: String::new(),
            bytes: 1,
            create,
        }
    }

    #[test]
    fn the_folder_apply_confirmation_marks_new_files() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/App.tsx"), b"app").unwrap();
        let files = vec![
            planned("src/App.tsx", false),
            planned("src/assets/hero.png", true),
            planned("src/Checkout.tsx", false),
        ];
        let frame = apply_confirm_frame("twenty-ui", dir.path(), &files);
        assert_eq!(frame["files"], serde_json::json!(["src/App.tsx", "src/assets/hero.png", "src/Checkout.tsx"]));
        assert_eq!(frame["newFiles"], serde_json::json!(["src/assets/hero.png", "src/Checkout.tsx"]));
        assert_eq!(frame["summary"], "1 changed file, 2 new files");

        let text = apply_confirm_text("twenty-ui", dir.path(), &files);
        assert!(text.starts_with("Statecraft wants to write 3 files into twenty-ui: 1 changed file, 2 new files.\n"), "{text}");
        assert!(text.contains("\n  src/App.tsx\n"), "{text}");
        assert!(text.contains("\n  src/assets/hero.png (new)\n"), "{text}");
        assert!(text.contains("\n  src/Checkout.tsx (new)\n"), "{text}");
        assert!(text.ends_with("Type approve and press Enter to write them. Anything else cancels."), "{text}");
    }

    #[test]
    fn project_check_json_says_the_render_ran_in_node() {
        let report = statecraft_sync_core::render_check::RenderReport {
            ok: true,
            ..Default::default()
        };
        let record = project_check_record("acme/app", "p1", "ui", &report);
        assert_eq!(record["outcome"], "ok");
        assert_eq!(record["renderedIn"], "node");
        let note = record["note"].as_str().unwrap();
        assert!(note.contains("not a browser"), "{note}");
        assert!(note.contains("`node:http`"), "{note}");
    }

    #[test]
    fn local_start_reports_a_failed_sign_in_and_carries_on() {
        let ok = start_message("http://127.0.0.1:5173", None);
        assert_eq!(ok, "Statecraft is running at http://127.0.0.1:5173. The statecraft command now uses it.");
        let err = anyhow::anyhow!("renaming cli-auth.json");
        let warn = start_message("http://127.0.0.1:5173", Some(&err));
        assert!(warn.starts_with("Statecraft is running at http://127.0.0.1:5173."), "{warn}");
        assert!(warn.contains("could not sign in to it: renaming cli-auth.json."), "{warn}");
        assert!(warn.contains("try again the next time"), "{warn}");
    }

    /// `sync` takes a positional folder AND has a `status` subcommand, so the
    /// two spellings must not shadow each other. Pinned because the disambiguation
    /// is entirely in clap attributes (`args_conflicts_with_subcommands` +
    /// `subcommand_negates_reqs`) — nothing in the code below would fail if
    /// someone dropped them, it would just silently start reading `status` as a
    /// folder name and try to sync into a directory called "status".
    #[test]
    fn journey_import_takes_a_folder_instead_of_a_repo() {
        let cli = Cli::try_parse_from([
            "statecraft",
            "journey",
            "import",
            "--folder",
            "/tmp/work",
            "--workspace",
            "acme",
            "--design-system",
            "acme-ui",
            "--journey",
            "Domain setup",
            "--summary",
            "Add a custom domain.",
        ])
        .expect("should parse");
        match cli.command {
            Cmd::Journey {
                command: JourneyCmd::Import { repo, folder, .. },
            } => {
                assert!(repo.is_none());
                assert_eq!(folder.as_deref(), Some(Path::new("/tmp/work")));
            }
            _ => panic!("wrong command"),
        }
    }

    #[test]
    fn run_setup_command_takes_a_design_system_or_an_import() {
        let base = ["statecraft", "local", "run-setup-command", "--command", "npm install", "--cwd", "/r"];
        let with = |extra: &[&'static str]| {
            let mut args: Vec<&str> = base.to_vec();
            args.extend_from_slice(extra);
            Cli::try_parse_from(args)
        };
        assert!(with(&["--workspace", "w", "--slug", "acme-ui"]).is_ok());
        assert!(with(&["--manifest", "/c/setup-manifest.yaml", "--repo-root", "/r"]).is_ok());
        assert!(with(&["--workspace", "w"]).is_err(), "a workspace needs a slug");
        assert!(with(&["--manifest", "/c/setup-manifest.yaml"]).is_err(), "a manifest needs a repo root");
        assert!(
            with(&["--workspace", "w", "--slug", "s", "--manifest", "/m", "--repo-root", "/r"]).is_err(),
            "not both"
        );
    }

    #[test]
    fn journey_import_refuses_a_folder_and_a_repo_together() {
        // The two arms are mutually exclusive at the mutation too: a folder run
        // carrying a repo is a server-side validation error, so clap has to
        // make the combination unconstructable.
        let err = Cli::try_parse_from([
            "statecraft",
            "journey",
            "import",
            "acme/app",
            "--folder",
            "/tmp/work",
            "--workspace",
            "acme",
            "--design-system",
            "acme-ui",
            "--journey",
            "J",
            "--summary",
            "S",
        ]);
        assert!(err.is_err(), "repo + --folder must be refused");
    }

    #[test]
    fn sync_status_parses_as_a_subcommand_not_a_folder() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "status"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert!(folder.is_none(), "`status` must not be read as a folder");
                assert!(matches!(command, Some(SyncCmd::Status { json: false })));
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    #[test]
    fn sync_with_a_folder_still_parses() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "/tmp/work"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert_eq!(folder.as_deref(), Some(std::path::Path::new("/tmp/work")));
                assert!(command.is_none());
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    /// The documented escape hatch for a folder actually named `status`.
    #[test]
    fn a_folder_named_status_is_reachable_via_a_path() {
        let cli = Cli::try_parse_from(["statecraft", "sync", "./status"]).expect("should parse");
        match cli.command {
            Cmd::Sync { folder, command, .. } => {
                assert_eq!(folder.as_deref(), Some(std::path::Path::new("./status")));
                assert!(command.is_none());
            }
            _ => panic!("expected Cmd::Sync"),
        }
    }

    #[test]
    fn sync_status_accepts_json() {
        let cli =
            Cli::try_parse_from(["statecraft", "sync", "status", "--json"]).expect("should parse");
        assert!(matches!(
            cli.command,
            Cmd::Sync { command: Some(SyncCmd::Status { json: true }), .. },
        ));
    }

    // Issue #248, registry row A2. `auth status` read the `expired` marker on
    // its own and told the user to re-authenticate — while, three lines above,
    // reporting a token valid for 23 hours and a refresh token present, and
    // while the CLI demonstrably worked. Wrong advice, on exactly the machines
    // the #248 fix exists to rescue, recommending the one action it exists to
    // avoid. The rule this pins is that the marker is terminal only when
    // there's nothing left to refresh with.
    #[test]
    fn a_stale_expired_marker_never_demands_a_login() {
        // The A2 case: poisoned flag, live refresh token. Must not say `login`.
        let line = expired_marker_line(true, true).expect("the flag is still reported");
        assert!(
            !line.contains("statecraft login"),
            "a recoverable session must not be told to re-authenticate: {line}",
        );
        // Still surfaced, though — `auth status` is a diagnostic verb, and
        // silently hiding the flag would make a poisoned file undiagnosable.
        assert!(line.contains("Marked expired"));

        // Genuinely terminal: nothing to refresh with, so the advice is right.
        assert_eq!(
            expired_marker_line(true, false),
            Some("  Marked expired yes — run `statecraft login`"),
        );

        // No marker, no line, either way.
        assert_eq!(expired_marker_line(false, true), None);
        assert_eq!(expired_marker_line(false, false), None);
    }

    // Issue #207. The repo-path assumption lived in eleven places and the whole
    // risk was half-fixing it, so the Rust copy gets the same assertions the TS
    // one does (`scripts/check-repo-guards.ts`).
    #[test]
    fn github_repos_stay_strictly_two_segments() {
        assert!(validate_repo_spec("vercel/next.js", None).is_ok());
        assert!(validate_repo_spec("acme/web-ui", None).is_ok());
        // The point of keeping GitHub strict: this path is unaddressable by the
        // GitHub API, so accepting it here would fail much later as a 404.
        assert!(validate_repo_spec("group/subgroup/project", None).is_err());
        assert!(validate_repo_spec("acme", None).is_err());
        assert!(validate_repo_spec("acme/", None).is_err());
    }

    #[test]
    fn other_hosts_accept_nested_groups() {
        assert!(validate_repo_spec("group/subgroup/project", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("group/project", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("a/b/c/d/e", Some("gitlab.com")).is_ok());
        assert!(validate_repo_spec("project", Some("gitlab.com")).is_err());
    }

    #[test]
    fn repo_paths_reject_traversal_and_shell_metacharacters() {
        for host in [None, Some("gitlab.com")] {
            assert!(validate_repo_spec("acme/../etc", host).is_err());
            assert!(validate_repo_spec("../etc", host).is_err());
            assert!(validate_repo_spec("acme//web", host).is_err());
            assert!(validate_repo_spec("acme/we b", host).is_err());
            assert!(validate_repo_spec("acme/web;rm -rf /", host).is_err());
            assert!(validate_repo_spec("acme/$(whoami)", host).is_err());
        }
    }

    #[test]
    fn host_flag_takes_any_git_host_the_server_might_accept() {
        assert!(validate_host(None).is_ok());
        for ok in [
            "gitlab.com",
            "git.acme.co.uk",
            "https://gitlab.com",
            "git.acme.com:8443",
            "http://git.corp:8080",
            "http://192.168.1.20:3000",
            "ssh://git@git.corp",
        ] {
            assert!(validate_host(Some(ok)).is_ok(), "{ok}");
        }
        for bad in [
            "gitlab.com/group",
            "user@gitlab.com",
            "git lab.com",
            "",
            "ftp://gitlab.com",
            "http://169.254.169.254",
        ] {
            assert!(validate_host(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn format_age_ms_scales_appropriately() {
        assert_eq!(format_age_ms(0.0), "just now");
        assert_eq!(format_age_ms(30_000.0), "just now");
        assert_eq!(format_age_ms(60_000.0), "1 minute ago");
        assert_eq!(format_age_ms(2.0 * 60_000.0), "2 minutes ago");
        assert_eq!(format_age_ms(60.0 * 60_000.0), "1 hour ago");
        assert_eq!(format_age_ms(3.0 * 60.0 * 60_000.0), "3 hours ago");
        assert_eq!(format_age_ms(24.0 * 60.0 * 60_000.0), "1 day ago");
        assert_eq!(format_age_ms(72.0 * 60.0 * 60_000.0), "3 days ago");
    }

    /// `components:` is a sequence of maps keyed by `label`. This shipped
    /// reading it as a mapping, which parses fine and returns nothing, so
    /// `component list` reported "declares no components" for every real
    /// design system and `component edit`'s unknown-name guard — which is
    /// skipped when the list is empty — never ran at all.
    #[test]
    fn declared_components_reads_the_sequence_schema() {
        let yaml = r#"
slug: bazaar-244
components:
  - label: AppShell
    tagName: AppShell
    category: Layout
    snippet: "<AppShell />"
  - label: Auth notice
    tagName: AuthNotice
    category: Feedback
    snippet: "<AuthNotice />"
"#;
        assert_eq!(
            declared_components(yaml),
            vec![
                DeclaredComponent { name: "AppShell".into(), labels: vec!["AppShell".into()] },
                DeclaredComponent { name: "AuthNotice".into(), labels: vec!["Auth notice".into()] },
            ]
        );
    }

    #[test]
    fn declared_components_is_empty_without_a_components_block() {
        assert!(declared_components("slug: x\n").is_empty());
        assert!(declared_components("{{ not yaml").is_empty());
    }

    fn memos_components() -> Vec<DeclaredComponent> {
        declared_components(
            r#"
components:
  - name: AuthNotice
    label: Auth notice
    tagName: AuthNotice
  - name: ConfirmDialog
    label: Confirm dialog
    tagName: ConfirmDialog
  - label: Button
    tagName: Button
"#,
        )
    }

    /// The design system page's Edit action keys a component project by the
    /// name, so `component edit AuthNotice` and the label must both reach the
    /// same project.
    #[test]
    fn a_component_is_found_by_its_name_or_its_exact_label() {
        let declared = memos_components();
        for input in ["AuthNotice", "Auth notice"] {
            let found = resolve_declared_component(&declared, input, "ws/memos").unwrap();
            assert_eq!(found.name, "AuthNotice", "input {input:?}");
        }
    }

    #[test]
    fn an_unknown_component_is_refused_with_the_names_to_use() {
        let declared = memos_components();
        for input in ["authnotice", "Auth", "auth notice"] {
            let err = resolve_declared_component(&declared, input, "ws/memos").unwrap_err().to_string();
            assert_eq!(
                err,
                format!(
                    "'{input}' is not a component of ws/memos. Use one of these names: \
                     AuthNotice (\"Auth notice\"), Button, ConfirmDialog (\"Confirm dialog\")."
                )
            );
        }
    }

    #[test]
    fn a_name_wins_over_another_components_label() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: Panel\n  - label: Plain card\n    tagName: Card\n",
        );
        assert_eq!(resolve_declared_component(&declared, "Card", "ws/ds").unwrap().name, "Card");
    }

    #[test]
    fn an_input_that_matches_several_components_is_refused() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: CardA\n  - label: Card\n    tagName: CardB\n",
        );
        let err = resolve_declared_component(&declared, "Card", "ws/ds").unwrap_err().to_string();
        assert!(
            err.starts_with("'Card' matches more than one component of ws/ds: CardA (\"Card\"), CardB (\"Card\")."),
            "{err}"
        );
    }

    /// The three `Button` entries of `apps.yaml` in the manifest corpus.
    fn apps_buttons() -> Vec<DeclaredComponent> {
        let yaml = std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../core/tests/fixtures/manifest_corpus/apps.yaml"),
        )
        .unwrap();
        declared_components(&yaml)
    }

    #[test]
    fn entries_that_share_a_name_are_one_component() {
        let declared = apps_buttons();
        let buttons: Vec<_> = declared.iter().filter(|c| c.name == "Button").collect();
        assert_eq!(buttons.len(), 1, "{declared:?}");
        assert_eq!(buttons[0].labels, vec!["Button", "Icon button", "Button with icon"]);
        assert_eq!(buttons[0].describe(), "Button (\"Icon button\", \"Button with icon\")");
        for input in ["Button", "Icon button", "Button with icon", " Button "] {
            assert_eq!(resolve_declared_component(&declared, input, "ws/apps").unwrap().name, "Button");
        }
    }

    fn edit(key: &str, id: &str) -> ComponentEditRow {
        ComponentEditRow {
            component_name: key.into(),
            component_source_path: format!("src/{key}.tsx"),
            project_id: id.into(),
            project_slug: format!("{id}-slug"),
            updated_at: 1.0,
            changed_at: None,
        }
    }

    #[test]
    fn list_shows_one_row_per_name_and_edits_saved_under_a_label_or_no_longer_declared() {
        let declared = memos_components();
        let edits = vec![edit("Auth notice", "p1"), edit("Button", "p2"), edit("SignInNotice", "p3")];
        let rows = component_list_rows(&declared, &edits);
        let summary: Vec<(Option<&str>, Option<&str>)> = rows
            .iter()
            .map(|r| (r.component.map(|c| c.name.as_str()), r.edit.map(|e| e.component_name.as_str())))
            .collect();
        assert_eq!(
            summary,
            vec![
                (Some("AuthNotice"), Some("Auth notice")),
                (Some("Button"), Some("Button")),
                (Some("ConfirmDialog"), None),
                (None, Some("SignInNotice")),
            ]
        );
        let buttons = apps_buttons();
        let rows = component_list_rows(&buttons, &[]);
        assert_eq!(rows.iter().filter(|r| r.component.is_some_and(|c| c.name == "Button")).count(), 1);
    }

    #[test]
    fn a_label_that_is_another_components_name_never_reaches_that_components_edit() {
        let declared = declared_components(
            "components:\n  - label: Card\n    tagName: Panel\n  - label: Plain card\n    tagName: Card\n",
        );
        let edits = vec![edit("Card", "p1")];
        assert_eq!(revert_target(&declared, &edits, "Panel", "ws/ds").unwrap(), None);
        assert_eq!(revert_target(&declared, &edits, "Card", "ws/ds").unwrap().as_deref(), Some("Card"));
        let panel = declared.iter().find(|c| c.name == "Panel").unwrap();
        assert!(pending_edit_for(&edits, panel, &declared).is_none());
        let rows = component_list_rows(&declared, &edits);
        let with_edit: Vec<&str> =
            rows.iter().filter(|r| r.edit.is_some()).filter_map(|r| r.component.map(|c| c.name.as_str())).collect();
        assert_eq!(with_edit, ["Card"]);
    }

    #[test]
    fn revert_reaches_an_edit_for_a_removed_component_or_saved_under_a_label() {
        let declared = memos_components();
        let edits = vec![edit("Auth notice", "p1"), edit("SignInNotice", "p2")];
        let target = |input: &str| revert_target(&declared, &edits, input, "ws/memos");
        // Not in the YAML any more, but the edit's key matches exactly.
        assert_eq!(target("SignInNotice").unwrap().as_deref(), Some("SignInNotice"));
        // Saved under the label, reached by the name or the label.
        assert_eq!(target("AuthNotice").unwrap().as_deref(), Some("Auth notice"));
        assert_eq!(target("Auth notice").unwrap().as_deref(), Some("Auth notice"));
        assert_eq!(target("ConfirmDialog").unwrap(), None);
        assert!(target("Nothing").is_err());
    }

    #[test]
    fn package_manager_flag_accepts_optional_version_pins() {
        assert_eq!(parse_package_manager_flag("pnpm").unwrap(), "pnpm");
        assert_eq!(parse_package_manager_flag("PNPM@9.15.0").unwrap(), "pnpm@9.15.0");
        assert_eq!(parse_package_manager_flag("yarn@4.5.0-rc.1").unwrap(), "yarn@4.5.0-rc.1");
        assert_eq!(parse_package_manager_flag("bun@1.1.38").unwrap(), "bun@1.1.38");
        assert!(parse_package_manager_flag("pnpm@").is_err());
        assert!(parse_package_manager_flag("pip@1.0").is_err());
        assert!(parse_package_manager_flag("pnpm@9.15.0;rm").is_err());
    }
}

async fn cmd_design_system_serve(
    manifest: &std::path::Path,
    slug: &str,
    design_system_id: &str,
    base: Option<&str>,
    port: Option<u16>,
) -> Result<()> {
    use statecraft_sync_core::importer::dev_server::{DevServerFailure, FAILED_PREFIX, READY_PREFIX, WARNING_PREFIX};
    use statecraft_sync_core::live_source::build_loop::Shareable;
    use tokio::io::AsyncReadExt;

    let shareable = Shareable::for_manifest(manifest);
    let mut server = match statecraft_sync_core::importer::dev_server::serve_manifest(
        manifest, slug, design_system_id, base, port,
    )
    .await
    {
        Ok(server) => server,
        Err(failure) => {
            let cleaned = shareable.dev_server_failure(&failure);
            println!("{FAILED_PREFIX}{}", serde_json::to_string(&cleaned)?);
            anyhow::bail!("{cleaned}");
        }
    };
    let cleaned_info = shareable.dev_server_info(&server.info);
    println!("{READY_PREFIX}{}", serde_json::to_string(&cleaned_info)?);
    let mut warning_rx = server.take_warning_receiver();
    let mut term_sig = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    // Run until stopped, until stdin closes, or until the child exits
    // unexpectedly, forwarding live warnings along the way.
    let mut stdin = tokio::io::stdin();
    let mut buf = [0u8; 64];
    loop {
        tokio::select! {
            maybe_warning = async {
                match warning_rx.as_mut() {
                    Some(rx) => rx.recv().await,
                    None => None,
                }
            }, if warning_rx.is_some() => {
                match maybe_warning {
                    Some(warning) => {
                        if let Some(cleaned) = shareable.warnings(&[warning]).into_iter().next() {
                            println!("{WARNING_PREFIX}{}", serde_json::to_string(&cleaned)?);
                        }
                    }
                    None => {
                        let code = server.wait_until_stopped().await;
                        let excerpt = server.log_excerpt();
                        let detail = if excerpt.is_empty() {
                            format!(
                                "The dev server exited with code {}.",
                                code.map(|c| c.to_string()).unwrap_or_else(|| "unknown".into())
                            )
                        } else {
                            excerpt
                        };
                        let cleaned = shareable.dev_server_failure(&DevServerFailure::plain(
                            "The dev server stopped",
                            detail,
                        ));
                        println!("{FAILED_PREFIX}{}", serde_json::to_string(&cleaned)?);
                        server.stop_gracefully().await;
                        anyhow::bail!("{cleaned}");
                    }
                }
            }
            _ = tokio::signal::ctrl_c() => break,
            _ = term_sig.recv() => break,
            _ = async { while matches!(stdin.read(&mut buf).await, Ok(n) if n > 0) {} } => break,
        }
    }
    server.stop_gracefully().await;
    Ok(())
}

const LOCAL_MODE_UPDATE_REFUSAL: &str = "Local mode does not update design systems from a repository. \
Publish from the folder on this computer instead, for example with `statecraft publish`.";

async fn cmd_design_system_update(ds_ref: &str, wait: bool) -> Result<()> {
    let client = signed_in_client()?;
    // Local mode never updates from a repository, so nothing would pick the
    // request up. The server says which mode it runs in.
    if client.local_single_user().await? {
        anyhow::bail!("{LOCAL_MODE_UPDATE_REFUSAL}");
    }
    let (ws_slug, ds) = resolve_design_system(&client, ds_ref).await?;
    // A server that refuses explains why. The error carries its message.
    client
        .mutation("repoUpdates:requestRepoUpdate", serde_json::json!({ "designSystemId": ds.id }))
        .await?;
    println!("Requested an update of {ws_slug}/{} from its repo.", ds.slug);
    if !wait {
        return Ok(());
    }
    let mut last_status = String::new();
    loop {
        let update = client
            .query("repoUpdates:getRepoUpdate", serde_json::json!({ "designSystemId": ds.id }))
            .await?;
        let status = update.get("status").and_then(|s| s.as_str()).unwrap_or("").to_string();
        if status != last_status {
            match status.as_str() {
                "queued" => println!("Waiting for the server to start the update."),
                "running" => println!("Fetching, building and publishing. This usually takes 1 to 5 minutes."),
                _ => {}
            }
            last_status = status.clone();
        }
        match status.as_str() {
            "done" => {
                match update.get("commit").and_then(|c| c.as_str()) {
                    Some(commit) => println!("Updated to commit {commit}."),
                    None => println!("Updated."),
                }
                return Ok(());
            }
            "failed" => {
                let error = update.get("error").and_then(|e| e.as_str()).unwrap_or("The update failed.");
                anyhow::bail!("The update failed.\n\n{error}");
            }
            _ => tokio::time::sleep(std::time::Duration::from_secs(2)).await,
        }
    }
}
