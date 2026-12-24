use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use clap::{Args, Parser, Subcommand, ValueEnum};
use crate::{
    AddArgs, COMPONENT_HELP, COMPONENT_REVERT_HELP, ExportAs, LiveRegisterArgs, PublishArgs,
};

#[derive(Parser)]
#[command(name = "statecraft", version, about, after_help = TOP_LEVEL_AFTER_HELP)]
pub(crate) struct Cli {
    /// Fail instead of asking questions. Hidden from each command's help:
    /// the top-level help describes it once, in `TOP_LEVEL_AFTER_HELP`.
    #[arg(long, global = true, hide = true)]
    pub(crate) non_interactive: bool,
    /// Print log lines on stderr. Same as RUST_LOG=info.
    #[arg(long, global = true)]
    pub(crate) verbose: bool,
    #[command(subcommand)]
    pub(crate) command: Cmd,
}

/// The line on `--non-interactive` at the foot of `statecraft --help`. The
/// flag works on every command but is hidden from each command's own help.
pub(crate) const TOP_LEVEL_AFTER_HELP: &str =
    "--non-interactive: fail instead of asking questions. Same as STATECRAFT_NON_INTERACTIVE=1.";

/// The log level when RUST_LOG is not set. Log lines go to stderr.
///
/// `project resync` runs a sync engine once. Its INFO lines, such as
/// `[sync:…] stop`, mean nothing to the person who ran it, so it shows only
/// warnings. A warning gives the reason an edit was not sent. `--verbose`
/// shows every INFO line. Other commands keep INFO lines.
pub(crate) fn default_log_filter(cli: &Cli) -> &'static str {
    const INFO: &str = "info,statecraft_sync_core=info";
    let quiet = matches!(cli.command, Cmd::Project { command: ProjectCmd::Resync { .. } });
    if quiet && !cli.verbose {
        "warn"
    } else {
        INFO
    }
}

/// Global non-interactive switch — set from the `--non-interactive` flag
/// or `STATECRAFT_NON_INTERACTIVE` env var at startup. Read by
/// [`can_prompt`] and the dialoguer call sites.
pub(crate) static NON_INTERACTIVE: AtomicBool = AtomicBool::new(false);

pub(crate) fn set_non_interactive(v: bool) {
    NON_INTERACTIVE.store(v, Ordering::Relaxed);
}

pub(crate) fn is_non_interactive() -> bool {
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

pub(crate) fn is_tty() -> bool {
    use std::io::IsTerminal;
    std::io::stdin().is_terminal()
}

/// True when we may legitimately call dialoguer (`Input` / `Select` /
/// `Confirm`). Off-TTY or `--non-interactive` → false; callers must
/// instead error with a helpful "pass --foo" message.
pub(crate) fn can_prompt() -> bool {
    !is_non_interactive() && is_tty()
}

#[derive(Subcommand)]
pub(crate) enum Cmd {
    /// Sign in through your browser and store a session locally.
    ///
    /// Give the address of your team's Statecraft server to sign in there,
    /// for example `statecraft login https://editor.example.com`. With no
    /// address, signs in to the server this computer already uses.
    ///
    /// Opens the Statecraft sign-in page, which covers Google and GitHub as
    /// well as email and password. Pass `--email` to sign in with a password in
    /// the terminal instead, with the password in `STATECRAFT_PASSWORD`. That
    /// is also the automatic path when there is no TTY.
    Login {
        /// The address you open the editor at, such as
        /// https://editor.example.com. Saved for this computer, so `sync`,
        /// `design-system` and the rest use that server from then on.
        /// `statecraft local start` switches back.
        #[arg(value_name = "SERVER", conflicts_with = "server")]
        address: Option<String>,
        /// The same as giving the address on its own.
        #[arg(long, value_name = "URL")]
        server: Option<String>,
        /// Sign in with this email and a password instead of opening a browser.
        #[arg(long)]
        email: Option<String>,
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
    /// Show which server this machine is signed in to, and when each session
    /// ends. Reads only files on this computer.
    Auth {
        #[command(subcommand)]
        cmd: AuthCmd,
    },
    /// Copy every project you can open into <folder> and keep it in sync.
    ///
    /// Only one sync runs per machine; a second is refused. The desktop app
    /// and `statecraft local start` run one for you.
    ///
    /// `statecraft sync status` instead reports on the running sync's
    /// health. A folder literally named `status` needs `sync ./status`.
    ///
    /// `statecraft sync now` asks the running sync to send and fetch changes
    /// now. A folder literally named `now` needs `sync ./now`.
    #[command(args_conflicts_with_subcommands = true, subcommand_negates_reqs = true)]
    Sync {
        folder: Option<PathBuf>,
        /// Sync for the local stack: sign in as its single user, with the
        /// secret and API URL from STATECRAFT_LOCAL_SIGNIN_SECRET and
        /// STATECRAFT_BACKEND_URL. The folder defaults to ~/Statecraft.
        /// Started by the local stack; not meant to be typed.
        #[arg(long, hide = true)]
        local: bool,
        /// Stop when the process that started this one exits.
        #[arg(long, hide = true)]
        exit_with_parent: bool,
        #[command(subcommand)]
        command: Option<SyncCmd>,
    },
    /// Create, list, rename and delete workspaces.
    ///
    /// A workspace holds projects, design systems and members.
    Workspace {
        #[command(subcommand)]
        command: WorkspaceCmd,
    },
    /// Create, list, update and delete projects.
    ///
    /// A project belongs to a workspace. It holds states, transitions,
    /// saved versions and comments.
    Project {
        #[command(subcommand)]
        command: ProjectCmd,
    },
    /// Add, build, list and delete design systems.
    ///
    /// `add` adds a design system from code on this computer and rebuilds it
    /// each time you save. To have an agent work out how to build your code,
    /// use `import`. `create` makes a design system from an npm package or a
    /// stylesheet, with no code on this computer.
    #[command(name = "design-system", alias = "ds")]
    DesignSystem {
        #[command(subcommand)]
        command: DesignSystemCmd,
    },
    /// Change a design system's components by drawing them on the canvas.
    #[command(long_about = COMPONENT_HELP)]
    Component {
        #[command(subcommand)]
        command: ComponentCmd,
    },
    /// Hidden older name of `live register`, kept so existing scripts work.
    #[command(hide = true)]
    Import(LiveRegisterArgs),
    /// Hidden older names of `design-system add`, `list --this-computer`,
    /// `rebuild`, `status` and `stop-building`, kept so existing scripts
    /// work.
    #[command(hide = true)]
    Live {
        #[command(subcommand)]
        command: LiveCmd,
    },
    /// Hidden older name of `design-system publish`, kept so existing CI
    /// scripts work.
    #[command(hide = true)]
    Publish(PublishArgs),
    /// Create, list and revoke workspace tokens, which CI uses to publish.
    Tokens {
        #[command(subcommand)]
        command: TokensCmd,
    },
    /// Make Statecraft projects from user journeys in your existing code.
    ///
    /// `journey import` builds 1 journey you name. `journey survey` lists the
    /// journeys it finds, so you can pick which to build. These use
    /// Statecraft's Anthropic key if it has one. Otherwise your coding agent
    /// does the work.
    ///
    /// A GitHub repo needs the server's GitHub App installed on its owner, if
    /// the server has one, or a GitHub personal access token connected under
    /// Account → Integrations. `--host` reaches GitLab, Gitea, Bitbucket or a
    /// self-hosted server, with a credential connected under
    /// Account → Integrations.
    Journey {
        #[command(subcommand)]
        command: JourneyCmd,
    },
    /// Review the change in this checkout against a base branch, as the CI
    /// pull request review does.
    ///
    /// Statecraft lists the user journeys the change affects and renders each
    /// one from this folder. Prints the result in the same words as the
    /// comment CI posts.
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
        /// Design system, as its slug, `workspace/slug` or its ID. Defaults
        /// to `slug:` in statecraft.yaml.
        #[arg(long = "design-system")]
        design_system: Option<String>,
        /// Workspace, as a slug or ID. Needed only if you belong to more than 1.
        #[arg(long, alias = "ws")]
        workspace: Option<String>,
        /// Pull request number, if there is one.
        #[arg(long)]
        pr: Option<u32>,
        /// Extra guidance for the survey, for example "only the checkout journeys".
        #[arg(long)]
        scope: Option<String>,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// Seconds to wait for the review. Defaults to 1800 (30 minutes), or
        /// no limit while your coding agent does the review. `0` waits with no
        /// limit. When the time runs out, this command stops your coding agent
        /// and exits with code 1. Ctrl-C also stops your coding agent.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print one JSON record instead of Markdown.
        #[arg(long)]
        json: bool,
    },
    /// Have an agent write an implementation plan for this project, as a
    /// GitHub issue, Markdown, Linear or Notion.
    ///
    /// The agent reads the project and the repo, then writes the plan. It does
    /// not change the repo. Statecraft uses its Anthropic key if it has one.
    /// Otherwise your coding agent (Claude Code or Codex) does the work, and
    /// this command keeps running until the run ends. Press Ctrl-C to stop
    /// both this command and your coding agent.
    ///
    /// A GitHub repo needs the server's GitHub App installed on its owner, if
    /// the server has one, or a GitHub personal access token connected under
    /// Account → Integrations.
    Propose {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        #[arg(
            value_name = "WORKSPACE/PROJECT",
            required_unless_present = "project",
            conflicts_with_all = ["project", "workspace"]
        )]
        project_ref: Option<String>,
        #[arg(long, hide = true, requires = "workspace")]
        project: Option<String>,
        #[arg(long, alias = "ws", hide = true, requires = "project")]
        workspace: Option<String>,
        /// Repository the agent reads. With --destination github-issue, the
        /// issue opens there too. `owner/name` on github.com, or a path on the
        /// host given by --host.
        #[arg(long)]
        repo: String,
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Needs a credential for that host, connected under
        /// Account → Integrations. With --host, --repo is a path on that host
        /// and can be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Branch or tag to read. Defaults to the repo's default branch.
        #[arg(long)]
        base: Option<String>,
        /// Plan 1 state only: its name, its slug in `_order.json` or its ID.
        /// Without --state, the plan covers every state.
        #[arg(long = "state", value_name = "STATE")]
        states: Vec<String>,
        /// Older form of --state: `project` or `state`.
        #[arg(long, hide = true, value_parser = ["project", "state"])]
        unit: Option<String>,
        /// Where the plan goes: `github-issue` (opens or updates an issue),
        /// `markdown` (a plan to copy or download), `linear` (needs --team) or
        /// `notion` (needs --parent).
        #[arg(long, default_value = "github-issue")]
        destination: String,
        /// Linear team ID. Only with `--destination linear`, which needs it.
        #[arg(long)]
        team: Option<String>,
        /// ID of the Notion page or database to add the plan to. Only with
        /// `--destination notion`, which needs it.
        #[arg(long)]
        parent: Option<String>,
        /// A note for the agent about this handoff, for example "these frames
        /// change the existing OrderCard, they are not a new page". Up to
        /// 4,000 characters.
        #[arg(long)]
        message: Option<String>,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// With --wait, save the plan as Markdown to this file when the run
        /// ends.
        #[arg(long)]
        out: Option<String>,
        /// Wait until the run ends (idle, done or failed).
        #[arg(long)]
        wait: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print JSON records on stdout, in place of progress lines: 1 when
        /// the run starts and, with --wait, 1 more when it ends.
        #[arg(long)]
        json: bool,
    },
    /// Have an agent write the code for this project and open a pull request
    /// (GitHub) or merge request (GitLab).
    ///
    /// The agent writes the code in the repo's own style, runs the repo's
    /// check command (see --verify-cmd), and opens the request. It never
    /// changes the base branch. Statecraft uses its Anthropic key if it has
    /// one. Otherwise your coding agent (Claude Code or Codex) does the work,
    /// and this command keeps running until the run ends. Press Ctrl-C to stop
    /// both this command and your coding agent.
    ///
    /// On github.com it needs the server's GitHub App installed with write
    /// access, if the server has one, or a GitHub personal access token with
    /// write access, connected under Account → Integrations. With --host it
    /// needs a credential for that host, connected under
    /// Account → Integrations. Only GitHub and GitLab can take a change
    /// request.
    ///
    /// A component project holds a pending edit to a component. Exporting it
    /// changes that component's source file to match. --as and --state do
    /// not apply to it.
    Export {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        #[arg(
            value_name = "WORKSPACE/PROJECT",
            required_unless_present = "project",
            conflicts_with_all = ["project", "workspace"]
        )]
        project_ref: Option<String>,
        #[arg(long, hide = true, requires = "workspace")]
        project: Option<String>,
        #[arg(long, alias = "ws", hide = true, requires = "project")]
        workspace: Option<String>,
        /// Repository to open the change request in. `owner/name` on
        /// github.com. With --host, a path on that host, which can be a nested
        /// group. Required.
        #[arg(long)]
        repo: Option<String>,
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Needs a credential for that host, connected under
        /// Account → Integrations. With --host, the repo is a path on that host
        /// and can be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Base branch the change request targets. Defaults to `main`.
        #[arg(long, default_value = "main")]
        base: String,
        /// A state to turn into code: its name, its slug in `_order.json` or
        /// its ID. Repeat it for more states. Without --state, every state is
        /// used.
        #[arg(long = "state", value_name = "STATE")]
        states: Vec<String>,
        /// What to write. `route` puts the states into 1 route (a page). This
        /// is the default. `file` writes 1 state as a new component file, and
        /// needs exactly 1 --state.
        #[arg(long = "as", alias = "unit", value_enum)]
        export_as: Option<ExportAs>,
        /// Command that checks the change, for example "pnpm run typecheck".
        /// When omitted, the run uses `install.verifyCommand` from the repo's
        /// statecraft.yaml. If neither is set, the change is not checked.
        /// Statecraft never picks a command from package.json script names.
        #[arg(long)]
        verify_cmd: Option<String>,
        /// Let the agent change package.json and lockfiles. Off by default.
        #[arg(long)]
        allow_dependency_changes: bool,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// A note for the agent about this handoff, for example "these frames
        /// change the existing OrderCard, they are not a new page". Up to
        /// 4,000 characters.
        #[arg(long)]
        message: Option<String>,
        /// Wait until the run ends (idle, done or failed).
        #[arg(long)]
        wait: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print JSON records on stdout, in place of progress lines: 1 when
        /// the run starts and, with --wait, 1 more when it ends.
        #[arg(long)]
        json: bool,
    },
    /// Get or set settings for this computer.
    ///
    /// `sync-folder` is the folder where sync (the desktop app, `statecraft
    /// local start` or `statecraft sync`) writes projects. The desktop app
    /// sets the same value in App settings.
    ///
    /// `deployment` is the server this computer uses. `statecraft local start`
    /// and `statecraft login` set it.
    Config {
        #[command(subcommand)]
        command: ConfigCmd,
    },
    /// Run Statecraft on this machine: database, agent worker and editor,
    /// with no account. Needs Node.js 22.13 or later.
    ///
    /// `local start` points this machine (the CLI and the desktop app) at
    /// Statecraft on this computer and signs you in. `statecraft login
    /// --server <url>` points it at a team server instead.
    Local {
        #[command(subcommand)]
        command: LocalCmd,
    },
}

#[derive(Subcommand)]
pub(crate) enum McpCmd {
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
pub(crate) enum LocalCmd {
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
    /// STATECRAFT_BACKEND_URL. Not meant to be typed: the import verbs take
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
    /// updated machine-status JSON. The browser's local mode calls it
    /// (`scripts/local/lib/localApi.mjs`); people use `statecraft sync now`.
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
pub(crate) enum JourneyCmd {
    /// Build 1 user journey you name as a project.
    #[command(long_about = "\
Start a targeted journey-import run. An agent reads the codebase and
rebuilds one named user flow as a project on the canvas, expressed in your
design system.

SOURCES

  <REPO>            `owner/name` on github.com; with --host, a path on that
                    host (nested groups allowed, credential required).

  --folder <path>   A checkout on this machine. No git host or access grant
                    is needed, so private code works too.
                    In Local mode, Statecraft reads the folder directly, so
                    the command can exit before the run ends.
                    On a team server, this command sends the files to the
                    agent and the path never leaves your machine. Keep the
                    command running for the whole import by passing --wait.

NOT THE ONLY WAY TO GET A PROJECT

  journey import   You want a flow reconstructed from code you have not read.
                   Uses Statecraft's Anthropic key, or your coding agent
                   (Claude Code or Codex) when there is no key. Takes minutes.

  project create   You are going to make the states yourself. Free and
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
        /// A checkout on this machine to read instead of a repository. In
        /// Local mode, Statecraft reads it directly. On a team server, this
        /// command sends its files to the agent, so keep the terminal open and
        /// pass --wait. Only the folder name reaches a team server, not the path.
        #[arg(long, conflicts_with_all = ["repo", "host", "ref"])]
        folder: Option<PathBuf>,
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Needs a credential for that host, connected under
        /// Account → Integrations. With --host, the repo is a path on that host
        /// and can be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Workspace to make the project in, as a slug or ID. Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long, alias = "ws")]
        workspace: Option<String>,
        /// Design system the project uses, as its slug, `workspace/slug` or
        /// its ID.
        #[arg(long, alias = "ds")]
        design_system: String,
        /// Short name of the journey, for example "Custom domain setup".
        #[arg(long)]
        journey: String,
        /// One- to four-sentence description of the user flow.
        #[arg(long)]
        summary: String,
        /// Branch, tag or commit. Defaults to the repo's default branch.
        #[arg(long)]
        r#ref: Option<String>,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// Wait until the run ends (idle, done or failed). Always on while
        /// your coding agent does the work, because it runs inside this
        /// command.
        #[arg(long)]
        wait: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print JSON records on stdout, in place of progress lines on
        /// stderr: 1 when the run starts and, with --wait, 1 more when it ends.
        #[arg(long)]
        json: bool,
    },
    /// List the user journeys in a repo, so you can pick which to build.
    ///
    /// Pick with `--pick` and `--wait`, or later with `journey pick`. Each
    /// journey you pick builds as its own run.
    #[command(after_help = "\
EXAMPLES:

  statecraft journey survey acme/app --design-system acme-ui --wait
  statecraft journey survey acme/app --design-system acme-ui --wait \\
    --pick j-checkout-00,j-signup-01
  statecraft journey survey --folder . --design-system acme-ui --wait --pick all
")]
    Survey {
        /// Repository. `owner/name` on github.com; with --host, a path on that
        /// host (nested groups allowed). Omit when using --folder.
        repo: Option<String>,
        /// Local mode only: a checkout on this machine to read instead of a
        /// repository. A team server refuses it, because each journey you pick
        /// would need this command to send it the files.
        #[arg(long, conflicts_with_all = ["repo", "host", "ref"])]
        folder: Option<PathBuf>,
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Needs a credential for that host, connected under
        /// Account → Integrations. With --host, the repo is a path on that host
        /// and can be a nested group (`group/subgroup/project`).
        #[arg(long)]
        host: Option<String>,
        /// Workspace to make the projects in, as a slug or ID. Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long, alias = "ws")]
        workspace: Option<String>,
        /// Design system the projects use, as its slug, `workspace/slug` or
        /// its ID.
        #[arg(long, alias = "ds")]
        design_system: String,
        /// Branch, tag or commit. Defaults to the repo's default branch.
        #[arg(long)]
        r#ref: Option<String>,
        /// When the list is ready, build these journeys: `all`, or journey IDs
        /// separated by commas, such as `j-checkout-00,j-signup-01`. Needs
        /// --wait. Each journey builds as a separate run, so `all` can start
        /// many runs. The command prints how many before it starts them.
        #[arg(long, requires = "wait", value_delimiter = ',', value_name = "IDS|all")]
        pick: Option<Vec<String>>,
        /// Coding agent to use when Statecraft has no Anthropic key:
        /// `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// Wait until the list of journeys is ready, or the run ends. Always
        /// on while your coding agent does the work. With --pick and your
        /// coding agent, also wait until every picked journey is built.
        #[arg(long)]
        wait: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print JSON records on stdout, in place of progress lines on stderr:
        /// 1 when the run starts, 1 when the list is ready, and 1 for the
        /// builds that --pick starts.
        #[arg(long)]
        json: bool,
    },
    /// Build the journeys you pick from a finished survey.
    ///
    /// Each journey builds as its own run. If the survey used your coding
    /// agent, this command starts it again and waits until every journey is
    /// built. The agent builds them one at a time.
    Pick {
        /// Run ID of the survey, from `journey survey`.
        parent_run_id: String,
        /// IDs of the journeys to build, from the `journey survey` output.
        #[arg(required = true)]
        journey_ids: Vec<String>,
        /// Coding agent to use when the run uses one in place of an Anthropic
        /// key: `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Ask the agent to change a journey it has built.
    ///
    /// The run must be idle, which means its last build finished. If the run
    /// used your coding agent, this command starts it again and waits until
    /// the change is made.
    Refine {
        run_id: String,
        /// Refinement instruction in plain English.
        text: String,
        /// Coding agent to use when the run uses one in place of an Anthropic
        /// key: `claude-code` or `codex`. Needed when both are installed.
        #[arg(long)]
        agent: Option<String>,
        /// Wait until the change is made. Always on while your coding agent
        /// does the work.
        #[arg(long)]
        wait: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes), or no limit while
        /// your coding agent does the work. `0` waits with no limit. When the
        /// time runs out, this command stops your coding agent and exits with
        /// code 124.
        #[arg(long)]
        timeout: Option<u64>,
        #[arg(long)]
        json: bool,
    },
    /// Show a run's status. With `--wait`, wait until it ends.
    Status {
        run_id: String,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes). `0` waits with no limit.
        #[arg(long)]
        timeout: Option<u64>,
    },
}

#[derive(Subcommand)]
pub(crate) enum LiveCmd {
    /// Hidden older form of `design-system add`. It also takes the settings
    /// that apply only to Statecraft's built-in bundler: Tailwind, CSS engine,
    /// UnoCSS, Panda, SCSS and resolve conditions.
    Register(LiveRegisterArgs),
    /// List the design systems that rebuild on this computer.
    List {
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Rebuild a design system on this computer now.
    #[command(after_help = REBUILD_EXIT_CODES)]
    Build(RebuildArgs),
    /// Show the last build of a design system that rebuilds from code.
    #[command(after_help = BUILD_STATUS_EXIT_CODES)]
    Status(BuildStatusArgs),
    /// Stop rebuilding a design system on this computer.
    Rm {
        #[command(flatten)]
        design_system: LiveDesignSystemRef,
    },
}

pub(crate) const REBUILD_EXIT_CODES: &str = "Exit codes with `--wait`:\n  0    the build worked\n  1    the build failed\n  2    the command could not run. For example, you are not signed in or the server cannot be reached. The reason is on stderr\n  4    someone else published the design system while this waited\n  124  the wait timed out";

pub(crate) const BUILD_STATUS_EXIT_CODES: &str = "Exit codes:\n  0    the build worked, or (without `--wait`) the design system exists\n  1    the build failed\n  2    the command could not run. For example, you are not signed in or the server cannot be reached. The reason is on stderr\n  3    the design system or its workspace was not found, or the name matches more than 1\n  4    someone else published the design system while this waited\n  124  the wait timed out";

/// Flags for `design-system rebuild` and its hidden older name `live build`.
#[derive(Args)]
pub(crate) struct RebuildArgs {
    #[command(flatten)]
    pub(crate) design_system: LiveDesignSystemRef,
    /// Wait until the build ends. Without it, the command returns once it
    /// has asked for the build.
    #[arg(long)]
    pub(crate) wait: bool,
    /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
    /// 900. This also limits how long to wait for the build to start.
    #[arg(long)]
    pub(crate) timeout: Option<u64>,
    /// Print 1 JSON record on stdout, in place of progress lines on
    /// stderr. Use it with `--wait`.
    #[arg(long)]
    pub(crate) json: bool,
}

/// Flags for `design-system status` and its hidden older name `live status`.
#[derive(Args)]
pub(crate) struct BuildStatusArgs {
    #[command(flatten)]
    pub(crate) design_system: LiveDesignSystemRef,
    /// Wait until the next build ends. Without it, the command shows the
    /// last build and returns.
    #[arg(long)]
    pub(crate) wait: bool,
    /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
    /// 900. This also limits how long to wait for the build to start.
    #[arg(long)]
    pub(crate) timeout: Option<u64>,
    /// Print 1 JSON record on stdout.
    #[arg(long)]
    pub(crate) json: bool,
}

/// The design system that `design-system rebuild`, `status` and
/// `stop-building` act on.
///
/// The positional `workspace/name` is the form to use. `--slug` with
/// `--workspace` is the older form. It is hidden from help and keeps working.
#[derive(Args)]
pub(crate) struct LiveDesignSystemRef {
    /// The design system, as `workspace/name` or its ID. The name alone works
    /// when you belong to 1 workspace.
    #[arg(
        value_name = "WORKSPACE/NAME",
        required_unless_present = "slug",
        conflicts_with_all = ["slug", "workspace"]
    )]
    pub(crate) design_system: Option<String>,
    #[arg(long, hide = true)]
    pub(crate) slug: Option<String>,
    #[arg(long, hide = true, requires = "slug")]
    pub(crate) workspace: Option<String>,
}

#[derive(Subcommand)]
pub(crate) enum SyncCmd {
    /// Report whether sync on this machine is healthy.
    ///
    /// Covers sync started by the desktop app, `statecraft local start` or
    /// `statecraft sync`. Without using the network, it reports whether sync
    /// is running, whether it is watching the folder you are editing, and
    /// whether file watching has stopped. A stopped watcher is otherwise
    /// invisible, because the sync status still reads "Synced".
    Status {
        /// Print JSON in place of a table.
        #[arg(long)]
        json: bool,
    },
    /// Ask the running sync to send and fetch changes now.
    ///
    /// Use it when `_status.md` says **Sync degraded**.
    ///
    /// Fails if sync is not running on this computer.
    Now,
}

#[derive(Subcommand)]
pub(crate) enum AuthCmd {
    /// Show which credentials this machine holds and when they expire.
    ///
    /// Shows which server the CLI uses, which state folder it reads, and
    /// whether each session has expired. Does not use the network.
    Status {
        /// Print JSON in place of a table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum TokensCmd {
    /// Create a workspace token.
    ///
    /// The token is printed once. Copy it into your CI's secrets now, because
    /// it cannot be shown again. The server keeps only a hash of it.
    Create {
        /// Workspace, as a slug or ID. The token works only in this workspace.
        #[arg(long)]
        workspace: String,
        /// Label for the token, shown in `tokens list`. For example
        /// "ci-production".
        #[arg(long)]
        name: String,
        /// What the token can do. Repeat it to allow more than 1, for
        /// example `--scope bundle:publish --scope pr-review:run`. Defaults
        /// to `bundle:publish`. `bundle:publish` lets CI run `statecraft
        /// design-system publish`. `pr-review:run` lets the pull request review GitHub
        /// Action start reviews.
        #[arg(long = "scope", value_parser = ["bundle:publish", "pr-review:run"])]
        scope: Vec<String>,
    },
    /// List a workspace's tokens, including revoked ones. Never shows the
    /// token itself.
    #[command(alias = "ls")]
    List {
        /// Workspace, as a slug or ID.
        #[arg(long)]
        workspace: String,
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Revoke a token. A `design-system publish` that uses it then fails.
    Revoke {
        /// Workspace, as a slug or ID.
        #[arg(long)]
        workspace: String,
        /// The token's name or ID, from `tokens list`.
        token: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum ConfigCmd {
    /// Print the value of a setting.
    ///
    /// Exits with 1 if the setting has no value, so scripts can use
    /// `if statecraft config get sync-folder; then`. Exits with 2 if there is
    /// no such setting.
    Get {
        /// Setting name: `sync-folder`, the folder sync writes your projects
        /// to, or `deployment`, the server this computer uses. `statecraft
        /// login` and `statecraft local start` set `deployment`.
        key: String,
    },
    /// Set a setting. For `sync-folder`, the folder is made if it does not
    /// exist.
    Set {
        /// Setting name. Only `sync-folder` can be set here.
        key: String,
        /// New value.
        value: String,
    },
    /// Remove a setting's value. Works even if it has none.
    Unset {
        /// Setting name: `sync-folder`, the folder sync writes your projects
        /// to, or `deployment`, the server this computer uses. `statecraft
        /// login` and `statecraft local start` set `deployment`.
        key: String,
    },
    /// Print every setting, one `key = value` per line. A setting with no
    /// value shows as `key = (not set)`.
    ///
    /// `sync-folder` is the folder sync writes your projects to.
    /// `deployment` is the server this computer uses, set by `statecraft
    /// login` or `statecraft local start`.
    List {
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum WorkspaceCmd {
    /// Create a workspace. You become its owner.
    Create {
        /// Name of the workspace. Its slug, the short name commands use, is
        /// made from it in lower case with hyphens.
        #[arg(long)]
        name: String,
    },
    /// List workspaces you belong to.
    #[command(alias = "ls")]
    List {
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Rename a workspace. Only its owner can.
    ///
    /// Its slug changes only if the new name is very different, as in the
    /// editor.
    Rename {
        /// Workspace, as a slug or ID.
        workspace: String,
        /// New display name.
        #[arg(long)]
        name: String,
    },
    /// Delete a workspace and everything in it. Only its owner can.
    ///
    /// Deletes its projects, design systems, saved versions and comments.
    /// Asks you to confirm unless you pass `--yes`.
    #[command(alias = "delete")]
    Rm {
        /// Workspace, as a slug or ID.
        workspace: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum ProjectCmd {
    /// Create a project in a workspace.
    ///
    /// The project starts with 1 empty state, `Initial State`.
    Create {
        /// Workspace, as a slug or ID. Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long)]
        workspace: Option<String>,
        /// Name of the project. Its slug is made from it.
        #[arg(long)]
        name: String,
        /// Design system the project uses, as its slug, `workspace/slug` or
        /// its ID. It must exist already. The project keeps it for good. Leave it
        /// out to list the design systems in the workspace.
        #[arg(long = "design-system")]
        design_system: Option<String>,
        /// What the project is for.
        #[arg(long, default_value = "")]
        goal: String,
        /// What the project must keep or must not do.
        #[arg(long, default_value = "")]
        description: String,
        /// `react` or `vue`. Defaults to the design system's framework. A
        /// value that does not match the design system is an error, so pass it
        /// only to check the design system's framework.
        #[arg(long, value_parser = ["react", "vue"])]
        framework: Option<String>,
    },
    /// Import a project folder as a new project. Brings its states,
    /// transitions, sticky notes and comments. The folder does not change.
    Import {
        /// The project folder: the one with `project.json` in it.
        folder: PathBuf,
        /// Workspace, as a slug or ID. Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long)]
        workspace: Option<String>,
        /// Design system, as its slug, `workspace/slug` or its ID. It must
        /// use the project's framework.
        #[arg(long = "design-system")]
        design_system: String,
        /// Name for the new project. Defaults to the name in the folder.
        #[arg(long)]
        name: Option<String>,
    },
    /// List projects. Without `--workspace`, lists every project you can open.
    #[command(alias = "ls")]
    List {
        /// List only this workspace (slug or ID).
        #[arg(long)]
        workspace: Option<String>,
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Change a project's name, goal, description or design system.
    ///
    /// Settings you leave out stay as they are. Never changes the project's
    /// states or transitions.
    Update {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        project: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        goal: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// Design system, as its slug, `workspace/slug` or its ID. It must be
        /// in the project's workspace.
        #[arg(long = "design-system")]
        design_system: Option<String>,
    },
    /// Move a project to Trash. You can restore it.
    ///
    /// Asks you to confirm unless you pass `--yes`.
    #[command(alias = "delete")]
    Rm {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        project: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
    /// List the projects and component edits in Trash.
    Trash {
        /// Show 1 workspace. Slug or ID.
        #[arg(long)]
        workspace: Option<String>,
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Restore a project or component edit from Trash.
    Restore {
        /// The project, as `workspace/project`, its name, or its ID from
        /// `statecraft project trash`.
        project: String,
    },
    /// Show errors Statecraft has seen in this project's states. Does not run a check.
    ///
    /// Errors come from 3 places. Sync stores one when it saves a state whose
    /// code does not parse or uses a component the design system does not
    /// have. A browser stores one when a state fails to render. An agent
    /// stores one when a state it built fails. This command needs only a
    /// sign-in, not the sync folder. To render every state now, use
    /// `project check`.
    ///
    /// `--wait` waits for a new report, so on a project nobody is editing it
    /// times out.
    #[command(
        alias = "status",
        after_help = "Exit codes:\n  0    no state has a stored error\n  1    at least 1 state has a stored error\n  2    the command could not run. For example, you are not signed in or the server cannot be reached. The reason is on stderr\n  3    the project or state was not found, or more than 1 state has that name\n  124  the wait timed out (with `--wait`)"
    )]
    Errors {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        project: String,
        /// Show only this state. Give its name, its slug in `_order.json`,
        /// or its ID.
        #[arg(long)]
        state: Option<String>,
        /// Wait for a new report. Without it, the command shows the errors
        /// stored now and returns.
        #[arg(long)]
        wait: bool,
        /// Seconds to wait with `--wait`. `0` waits with no limit. Defaults to
        /// 900.
        #[arg(long)]
        timeout: Option<u64>,
        /// Print 1 JSON record on stdout. Without `--wait`, `rows` lists every
        /// state that has a report, with or without errors, and `errors` lists
        /// only the states with an error.
        #[arg(long)]
        json: bool,
    },
    /// Render every state on this computer and report the ones that fail.
    ///
    /// Finds states that fail when they render, for example because a
    /// component needs a provider. Also shows the errors that `project errors`
    /// shows. Those do not change the exit code.
    ///
    /// Renders in Node on this computer, with no browser. It cannot see
    /// effects, layout, a component that renders the wrong thing
    /// without an error, or a build that a browser cannot load. The output
    /// says so each time.
    ///
    /// Needs the design system built on this computer. If the check cannot
    /// find a build, run `statecraft design-system rebuild <workspace/name> --wait`.
    #[command(after_help = "Exit codes:\n  0    every state rendered\n  1    at least 1 state failed to render\n  2    the states could not be rendered. For example, you are not signed in or there is no build. The reason is on stderr\n  3    the project was not found")]
    Check {
        /// The project, as `workspace/project` or its ID. The project name
        /// alone works when you belong to 1 workspace.
        project: String,
        /// Print 1 JSON record on stdout.
        #[arg(long)]
        json: bool,
    },
    /// Send a project's edited files to the server now, and write the app's
    /// changes to the files. Says why if an edit cannot be sent. Safe to run
    /// again, and while sync is running on the same folder.
    Resync {
        /// The project, as `workspace/project` or its ID.
        project: String,
        /// Print 1 JSON record on stdout. Its `outcome` is `resynced` or
        /// `failed`. A failed record has a `reason`.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum DesignSystemCmd {
    /// Add a design system from code on this computer. Statecraft rebuilds
    /// it each time you save.
    #[command(long_about = "\
Add a design system from code on this computer. While sync runs, Statecraft
rebuilds and publishes it each time you save, so others can use the
components without your computer.

Give the folder that holds your component library. Type `.` for the current
folder.

With `--manifest`, the settings come from that statecraft.yaml, and its
`slug:` names the design system. Nothing is asked. Use this in scripts.

Without `--manifest`, the command asks for each setting, including the
bundler your repository uses and its config file. Then it writes
<folder>/statecraft.yaml and adds the design system. Commit that file.

EXAMPLES:

  statecraft design-system add . --manifest statecraft.yaml
  statecraft design-system add packages/ui --manifest statecraft.yaml --workspace acme
  statecraft design-system add .
")]
    Add(AddArgs),
    /// Create a design system from an npm package or a stylesheet. Needs
    /// internet access to esm.sh.
    #[command(long_about = "\
Create a design system from an npm package or a CSS framework on the web.
Neither needs code on this computer. Both load code from esm.sh, so the
editor needs internet access to esm.sh to show them.

For your own component library, use `statecraft design-system add <folder>`
if you know how to build it, or `statecraft design-system import` to have an
agent work it out.

STARTER TEMPLATES (--from):

  none   Empty design system. Only plain HTML tags.
         Required: --name
         (Default if --from is omitted.)

  npm    Pulls components from an npm-published library through esm.sh.
         Required: --name, --package, --version
         Examples:
           --from npm --package react-bootstrap --version 2.10.0
           --from npm --package '@mui/material' --version '^5.15.0'

  css    CSS-only framework (Bootstrap, Bulma, your own kit). Each
         component you list becomes a small React or Vue component
         (from --framework) that renders an HTML tag with the right
         class names.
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
        /// Workspace, as a slug or ID. Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long)]
        workspace: Option<String>,
        /// Name of the design system. Its slug is made from it.
        #[arg(long)]
        name: String,
        /// `react` or `vue`, to match the components. A Vue project can use
        /// only a Vue design system, and a React project only a React one.
        /// If you leave it out, the CLI asks, or fails when it cannot ask.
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
        /// A component to add with `--from css`, in PascalCase. Repeat it for
        /// more. Names that are not PascalCase are left out, as in the
        /// editor.
        #[arg(long = "component")]
        components: Vec<String>,
    },
    /// List design systems. Without `--workspace`, lists them in every
    /// workspace you belong to.
    #[command(alias = "ls")]
    List {
        /// List only this workspace (slug or ID).
        #[arg(long, conflicts_with = "this_computer")]
        workspace: Option<String>,
        /// List only the design systems that rebuild on this computer, with
        /// their folder and statecraft.yaml.
        #[arg(long)]
        this_computer: bool,
        /// Print a JSON array in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Ask Statecraft on this computer to rebuild the design system now.
    /// Sync must be running.
    ///
    /// Use it after you change statecraft.yaml, or when the first build did
    /// not start.
    #[command(
        after_help = REBUILD_EXIT_CODES,
        override_usage = "statecraft design-system rebuild [OPTIONS] <WORKSPACE/NAME>"
    )]
    Rebuild(RebuildArgs),
    /// Show the last build of a design system that rebuilds from code.
    ///
    /// With `--wait`, wait for the next build to end. This works from any
    /// computer, including CI, because the server records each build.
    #[command(
        after_help = BUILD_STATUS_EXIT_CODES,
        override_usage = "statecraft design-system status [OPTIONS] <WORKSPACE/NAME>"
    )]
    Status(BuildStatusArgs),
    /// Stop rebuilding this design system on this computer. The design
    /// system stays on the server.
    ///
    /// Changes nothing in the repo. Others keep using the design system.
    /// Delete it with `statecraft design-system rm` if you want it gone. Run
    /// `statecraft design-system add` to rebuild it here again.
    #[command(override_usage = "statecraft design-system stop-building <WORKSPACE/NAME>")]
    StopBuilding {
        #[command(flatten)]
        design_system: LiveDesignSystemRef,
    },
    /// Build a design system from statecraft.yaml and publish it, from CI.
    ///
    /// Needs a workspace token from `statecraft tokens create`. The first
    /// publish with a name creates the design system. Later publishes replace
    /// its build. The statecraft.yaml in the repo decides what is built.
    Publish(PublishArgs),
    /// Rename a design system. Its slug changes to match, as in the editor.
    Rename {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// New name.
        #[arg(long)]
        name: String,
    },
    /// Delete a design system.
    ///
    /// Fails if a project still uses it, and names those projects. Asks you to
    /// confirm unless you pass `--yes`.
    #[command(alias = "delete")]
    Rm {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// Skip the interactive confirmation prompt.
        #[arg(long)]
        yes: bool,
    },
    /// Record where this design system's code is.
    #[command(long_about = "\
Record where this design system's code is. Use it for a design system made
from YAML, an npm package or a stylesheet, for one added on another
computer, or to point it at a GitHub or GitLab repository.

Component editing needs to know where the code is. Without it, editing fails
with \"no repo on record\". This command does the same as the editor's
Connect source button.

It records a location only. It does not read the components again. If the
components are wrong or out of date, import the design system again.

SOURCES

  --folder <path>   A checkout on this computer. The server records that the
                    design system has a source, and this computer records
                    where it is. Only a label reaches the server, never the
                    path.

  --repo <path>     A repository. `owner/name` on github.com (needs the
                    server's GitHub App on that owner, if the server has one,
                    or a GitHub personal access token); with
                    --host <host>, a path on that host (requires a credential
                    for it). Access is checked now.

EXAMPLES:

  statecraft design-system connect demos/demo-spotify-vue \\
      --folder ~/statecraft-demos/demo-spotify-vue

  statecraft design-system connect acme/bazaar-ui \\
      --repo acme/bazaar-ui --ref main
")]
    Connect {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// A checkout on this computer. Cannot be used with `--repo`.
        #[arg(long, conflicts_with = "repo")]
        folder: Option<PathBuf>,
        /// Repository holding these components. `owner/name` on github.com;
        /// with --host, a path on that host. Cannot be used with --folder.
        #[arg(long)]
        repo: Option<String>,
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// or `http://git.corp:3000` on a private network. Needs a credential
        /// for it under Account → Integrations.
        #[arg(long, requires = "repo")]
        host: Option<String>,
        /// Branch or tag to read, if it is not the repo's default. Only with
        /// `--repo`.
        #[arg(long, requires = "repo")]
        r#ref: Option<String>,
        /// Path to statecraft.yaml in the repo, if it is not at the root.
        /// Only with `--folder`.
        #[arg(long, requires = "folder")]
        manifest: Option<String>,
    },
    /// Show the preview of this design system's pending component edits.
    #[command(hide = true)]
    Preview {
        #[command(subcommand)]
        command: DsPreviewCmd,
    },
    /// Build a design system from existing code, using an agent.
    #[command(long_about = "\
Build a design system from an existing codebase, using the import agent.

An agent reads the code, works out framework / entry / install location /
Tailwind / CSS engine / frame wrapper, curates the component list, and proves
the configuration with real builds before anything is published. It uses
your Anthropic key and takes minutes.

NOT THE SAME AS `statecraft design-system add`

  add      You already know the answers. Sync on this computer rebuilds the
           checkout each time you save. Free and local.

  import   You do not. An agent works the answers out and publishes a design
           system for the whole workspace.

Use both: import once to get a statecraft.yaml you can commit, then
`design-system add . --manifest statecraft.yaml` to rebuild on each save. Get
the file from the Download button on the import's page in the editor, or
with `import accept <run-id> --write-manifest statecraft.yaml`.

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
`import accept` or `import refine \"<what to change>\"`. Pass --publish to
start to skip the review and publish as soon as a manifest is staged.

EXAMPLES:

  statecraft design-system import start acme/bazaar-ui --workspace acme --wait
  statecraft design-system import start --folder . --workspace acme --wait
  statecraft design-system import start group/sub/ui --host gitlab.com --workspace acme
  statecraft design-system import status <run-id>
  statecraft design-system import accept <run-id> --wait --write-manifest statecraft.yaml
")]
    Import {
        #[command(subcommand)]
        command: DsImportCmd,
    },
    /// Update a design system from its GitHub or GitLab repository, on the
    /// server.
    #[command(long_about = "\
Update a design system from its GitHub or GitLab repository on the server.
The server fetches the repo, builds and publishes it, and restarts the
design system's dev server. The same as \"Update from repo\" on the design
system's settings page.

Waits for the update to finish and prints the commit, unless you pass
--no-wait. Exits with code 1 if the update fails.

EXAMPLES:

  statecraft design-system update acme/bazaar-ui
  statecraft design-system update acme/bazaar-ui --no-wait

A name alone, such as `bazaar-ui`, works when you belong to 1 workspace.
")]
    Update {
        /// The design system, as `workspace/name` or its ID.
        design_system: String,
        /// Return once the update is requested.
        #[arg(long)]
        no_wait: bool,
    },
    /// Run the repo's own dev server (Vite, webpack, Rspack, Rsbuild, Next.js, Rollup, tsup or Nuxt) for a design system, in a checkout
    /// that `statecraft design-system publish` has already built. Frames load the design
    /// system from it and see changes without a build. Prints one line,
    /// `STATECRAFT_SERVE_READY <json>`, when the server is ready, and runs
    /// until stopped or until its standard input closes.
    ///
    /// Team servers run this for you. On your own machine, `statecraft sync`
    /// runs it for each design system added with `design-system add`.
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
pub(crate) enum DsImportCmd {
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
        /// Git host, if the repo is not on github.com. For example `gitlab.com`,
        /// `git.acme.com`, or `http://git.corp:3000` on a private network.
        /// Needs a credential for that host, connected under
        /// Account → Integrations.
        #[arg(long)]
        host: Option<String>,
        /// Workspace to publish the design system in, as a slug or ID.
        /// Needed on a team server. In Local mode, defaults to your only workspace.
        #[arg(long, alias = "ws")]
        workspace: Option<String>,
        /// Branch, tag or commit. Defaults to the repo's default branch.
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
        /// Wait until the run stops for your review, or ends with --publish.
        #[arg(long)]
        wait: bool,
        /// Print JSON records on stdout, in place of progress lines on
        /// stderr: 1 when the run starts, then 1 each time it stops or ends
        /// while this command waits.
        #[arg(long)]
        json: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes). `0` waits with no limit.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Show a run's status: its stage, the settings found and the components
    /// chosen.
    Status {
        run_id: String,
        /// Wait until the run ends.
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes). `0` waits with no limit.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Accept the design system the agent worked out and publish it to the
    /// workspace.
    ///
    /// For a folder import, this command serves the folder to the agent
    /// again, so run it on the computer that has the folder. Pass `--folder`
    /// if this is not the terminal that started the run.
    #[command(alias = "publish")]
    Accept {
        run_id: String,
        /// The same folder the run was started with. Only needed for folder
        /// imports being published from a fresh process.
        #[arg(long)]
        folder: Option<PathBuf>,
        /// Wait until the design system is published.
        #[arg(long)]
        wait: bool,
        /// Save the run's statecraft.yaml to this path. With `--wait`, the
        /// file also gets the design system's `slug:`, so
        /// `design-system add --manifest` can use it as it is.
        #[arg(long, value_name = "PATH")]
        write_manifest: Option<PathBuf>,
        /// Replace the `--write-manifest` file if it already exists.
        #[arg(long, requires = "write_manifest")]
        force: bool,
        #[arg(long)]
        json: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes). `0` waits with no limit.
        #[arg(long)]
        timeout: Option<u64>,
    },
    /// Send the agent a follow-up instruction and re-run it.
    Refine {
        run_id: String,
        /// What to change, in plain English.
        text: String,
        /// The folder the run started with. The agent needs it again to read
        /// the code.
        #[arg(long)]
        folder: Option<PathBuf>,
        #[arg(long)]
        wait: bool,
        #[arg(long)]
        json: bool,
        /// Seconds to wait. Defaults to 900 (15 minutes). `0` waits with no limit.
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
pub(crate) enum DsPreviewCmd {
    /// Show whether a preview exists, when it was built, and which
    /// components it covers.
    ///
    /// A preview lets people without the repo see pending component edits.
    /// The editor builds it. If you have the repo, edit the component there
    /// and sync on this computer publishes it when you save.
    Status {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// Print JSON in place of the table.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
pub(crate) enum ComponentCmd {
    /// List a design system's components and their pending edits.
    ///
    /// Also shows whether the design system's preview includes each pending
    /// edit. The preview is a build of the design system with its pending edits, so
    /// people who cannot run the code can see them. It shows the pending edits
    /// as they were when it was built. Build a new one in the editor.
    #[command(alias = "ls")]
    List {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// Print JSON in place of the table.
        #[arg(long)]
        json: bool,
    },
    /// Make a pending edit for a component and print its folder.
    ///
    /// Makes the component's project and writes `_component.json` into its
    /// folder. That file names the component and its source file. A new
    /// project has no states. Write them as `states/*.jsx`, or `states/*.vue`
    /// for a Vue design system.
    ///
    /// If the component already has a pending edit, this opens that project.
    Edit {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// The component's name in the code, such as `AuthNotice`: its `tagName`
        /// in the design system's YAML. Its exact label, such as "Auth notice",
        /// also works.
        component: String,
        /// Folder that holds the design system's code. Needed unless this
        /// computer added the design system with `design-system add` or
        /// imported it from a folder.
        #[arg(long)]
        repo: Option<PathBuf>,
        /// Path to the component's source file, from the root of the
        /// repository. Use it when the file has an unusual name, or when
        /// several files could be the component.
        #[arg(long)]
        source: Option<String>,
    },
    /// Delete a component's pending edit.
    #[command(long_about = COMPONENT_REVERT_HELP)]
    Revert {
        /// The design system, as `workspace/name` or its ID. The name alone
        /// works when you belong to 1 workspace.
        design_system: String,
        /// The component's name in the code, such as `AuthNotice`, or its exact
        /// label.
        component: String,
        /// Delete without asking first.
        #[arg(long)]
        yes: bool,
    },
}

#[derive(Debug, Clone, Copy, ValueEnum)]
pub(crate) enum DsTemplateArg {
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
pub(crate) fn css_engine_values() -> Vec<clap::builder::PossibleValue> {
    std::iter::once("none")
        .chain(statecraft_sync_core::importer::css_engines::engine_ids())
        .map(clap::builder::PossibleValue::new)
        .collect()
}

