//! Scratch directory lifecycle, lockfiles/flock coordination,
//! `RepoWriteProbe`, and build log error-excerpt helpers.

use super::*;

/// What the working tree looked like before the install, so anything the
/// install wrote can be named afterwards.
///
/// Issue #294. `LockfileGuard` restores `LOCKFILE_NAMES` and nothing else, and
/// a package manager writes more than a lockfile: Yarn Berry reordered
/// `package.json`'s `bin:` keys, chmod'd `tailwind/migrate-tokens-v2.js` to
/// 755, and created `.yarnrc.yml` and `.yarn/cache/` in two real repos, on
/// every build. Widening `LOCKFILE_NAMES` would be a guess at a list;
/// `git status --porcelain` is exact and open-ended, which is what a promise
/// not to modify someone's repo needs.
///
/// **Reports rather than restores.** Putting an arbitrary tracked file back is
/// a much bigger promise than putting a lockfile back — a repo's own
/// `postinstall` may legitimately generate into the tree, and
/// `install.runInstallScripts` exists to let it. Naming what changed lets the
/// author decide; silently modifying their checkout is the failure we least
/// want, and until now nothing said it had happened.
pub(crate) struct RepoWriteProbe {
    repo_root: PathBuf,
    /// `None` when this is not a git checkout, or `git` is not on PATH. Both
    /// are ordinary and both mean the probe stays quiet.
    before: Option<std::collections::BTreeSet<String>>,
    /// When the probe started. A file changed after this was written while
    /// the probe ran.
    started: std::time::SystemTime,
}

impl RepoWriteProbe {
    pub(crate) fn capture(repo_root: &Path) -> Self {
        Self {
            repo_root: repo_root.to_path_buf(),
            before: git_dirty_paths(repo_root),
            started: std::time::SystemTime::now(),
        }
    }

    /// Files new or changed since the probe started, sorted, as paths from
    /// the top of the git checkout, or from the repo root outside one.
    /// Includes files that git ignores, which `git status` does not show,
    /// such as the `dist.zip` an archiver plugin writes. Also includes paths
    /// git now calls dirty, which covers deleted files.
    ///
    /// Leaves out `node_modules`, `.git` and Statecraft's own `.statecraft*`
    /// folders, which hold the build folder.
    pub(crate) fn written_since_start(&self) -> Vec<String> {
        let top = git_top_level(&self.repo_root).unwrap_or_else(|| self.repo_root.clone());
        let mut out: BTreeSet<String> = files_changed_since(&top, self.started).into_iter().collect();
        out.extend(self.newly_dirty());
        out.into_iter().collect()
    }

    /// Paths dirty now that were clean before, sorted. Empty when the probe
    /// could not run at either end.
    pub(super) fn newly_dirty(&self) -> Vec<String> {
        let (Some(before), Some(after)) = (&self.before, git_dirty_paths(&self.repo_root)) else {
            return Vec::new();
        };
        after.difference(before).cloned().collect()
    }
}

/// At most this many files are looked at when listing what a build wrote,
/// so a very large checkout cannot slow every build down.
pub(super) const REPO_WALK_MAX_FILES: usize = 200_000;

/// The top folder of the git checkout that holds `dir`.
pub(super) fn git_top_level(dir: &Path) -> Option<PathBuf> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let top = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!top.is_empty()).then(|| PathBuf::from(top))
}

/// Files under `root` changed at or after `since`, as `/`-separated paths
/// from `root`. Does not follow links. Skips `node_modules`, `.git` and
/// folders whose names start with `.statecraft`.
pub(super) fn files_changed_since(root: &Path, since: std::time::SystemTime) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = 0usize;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > REPO_WALK_MAX_FILES {
                return out;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if kind.is_dir() {
                if name != "node_modules" && name != ".git" && !name.starts_with(".statecraft") {
                    stack.push(entry.path());
                }
                continue;
            }
            let changed = entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t >= since);
            if changed {
                if let Ok(rel) = entry.path().strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    out
}

/// At most this many paths in one warning message. Enough to name the fault
/// without pasting a monorepo's whole `.yarn/cache`.
pub(super) const REPO_WRITE_REPORT_MAX: usize = 10;

/// Every path `git status --porcelain` calls dirty, tracked or not.
///
/// `-z` because a path with a space or a quote in it is otherwise re-encoded by
/// git and would not compare equal between the two calls.
///
/// `node_modules` is excluded: it is the one thing an install is *supposed* to
/// write, and a repo that does not gitignore it would otherwise be told off on
/// its first build for the install working.
pub(super) fn git_dirty_paths(repo_root: &Path) -> Option<std::collections::BTreeSet<String>> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo_root)
        .args(["status", "--porcelain", "-z", "--untracked-files=normal"])
        .output()
        .ok()?;
    if !out.status.success() {
        return None; // not a git checkout
    }
    Some(parse_git_status_z(&String::from_utf8_lossy(&out.stdout)))
}

/// The dirty paths in one `git status --porcelain -z` output.
///
/// An entry is `XY <path>`. A rename or copy emits a SECOND, NUL-separated
/// entry holding the source path with no status prefix — so the records have to
/// be consumed **in order**, and the source dropped by position rather than by
/// recognising it. Testing each record independently for "does it have a status
/// prefix?" is what the first version did, and a source path whose third byte
/// happens to be a space (`ab cd/x.js`) passes that test: it was then reported
/// as `cd/x.js`, a file that does not exist, inside a warning whose whole value
/// is naming real files.
///
/// The destination is kept and the source dropped, because the destination is
/// the file that now exists.
pub(super) fn parse_git_status_z(stdout: &str) -> std::collections::BTreeSet<String> {
    let mut out = std::collections::BTreeSet::new();
    let mut entries = stdout.split('\0');
    while let Some(entry) = entries.next() {
        let Some((status, path)) = git_status_entry(entry) else {
            continue;
        };
        if status.bytes().any(|b| b == b'R' || b == b'C') {
            entries.next(); // the source path, in its own record
        }
        if path == "node_modules/" || path.starts_with("node_modules/") {
            continue;
        }
        out.insert(path.to_string());
    }
    out
}

/// The `XY` status and the path out of one `-z` status entry, or `None` if this
/// record is not an entry. Uses `get` rather than a slice so a path whose
/// fourth byte is mid-codepoint cannot panic.
pub(super) fn git_status_entry(entry: &str) -> Option<(&str, &str)> {
    let bytes = entry.as_bytes();
    if bytes.len() <= 3 || bytes[2] != b' ' {
        return None;
    }
    Some((entry.get(..2)?, entry.get(3..)?))
}

/// Report the files the install wrote into the repo, if any.
/// The paths in a repo-write warning: at most `REPO_WRITE_REPORT_MAX`, then a
/// count of the rest.
pub(super) fn repo_write_list(paths: &[String]) -> String {
    let named: Vec<String> = paths.iter().take(REPO_WRITE_REPORT_MAX).cloned().collect();
    let more = paths.len().saturating_sub(named.len());
    if more > 0 {
        format!("{}, +{more} more", named.join(", "))
    } else {
        named.join(", ")
    }
}

/// A warning when the build wrote into the repo. Statecraft writes only to
/// its scratch folder, so the repo's own plugins wrote these files, such as a
/// plugin that generates `.d.ts` files or one that zips the build output.
/// `plugins` are the names of the plugins from the user's config that the
/// build ran, as the build driver reported them.
pub(crate) fn build_repo_write_warning(probe: &RepoWriteProbe, plugins: &[String]) -> Option<BuildWarning> {
    let paths = probe.written_since_start();
    if paths.is_empty() {
        return None;
    }
    let which = if plugins.is_empty() {
        "If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in \
         statecraft.yaml."
            .to_string()
    } else {
        format!(
            "The build ran these plugins from your config: {}. Add the one that wrote the files to \
             `build.pluginFilter.exclude` in statecraft.yaml.",
            plugins.join(", "),
        )
    };
    Some(BuildWarning::new(
        "repo_modified_by_build",
        format!(
            "The build wrote {} path(s) into your repo: {}. Statecraft writes only to its \
             own build folder, so one of the repo's plugins wrote them. {which}",
            paths.len(),
            repo_write_list(&paths),
        ),
    ))
}

/// A warning when the dev server wrote into the repo during start-up.
pub(crate) fn dev_server_repo_write_warning(probe: &RepoWriteProbe, plugins: &[String]) -> Option<BuildWarning> {
    let paths = probe.written_since_start();
    if paths.is_empty() {
        return None;
    }
    let which = if plugins.is_empty() {
        "If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in \
         statecraft.yaml."
            .to_string()
    } else {
        format!(
            "The dev server ran these plugins from your config: {}. Add the one that wrote the files to \
             `build.pluginFilter.exclude` in statecraft.yaml.",
            plugins.join(", "),
        )
    };
    Some(BuildWarning::new(
        "repo_modified_by_dev_server",
        format!(
            "The dev server wrote {} path(s) into your repo: {}. Statecraft writes only to its \
             own build folder, so one of the repo's plugins wrote them. {which}",
            paths.len(),
            repo_write_list(&paths),
        ),
    ))
}

pub(super) fn repo_write_warning(probe: &RepoWriteProbe) -> Option<BuildWarning> {
    let paths = probe.newly_dirty();
    if paths.is_empty() {
        return None;
    }
    let list = repo_write_list(&paths);
    Some(BuildWarning::new(
        "repo_modified_by_install",
        format!(
            "The install wrote {} path(s) into your repo: {list}. Statecraft does not \
             modify the repo it builds, so this is either the package manager making \
             itself at home — Yarn Berry against a v1 lockfile writes `.yarnrc.yml` and \
             `.yarn/`, and reorders `package.json` — or one of the repo's own install \
             scripts. Lockfiles are captured and restored; nothing else is, so these \
             files are as the install left them. If it is the package manager, pinning \
             it with `\"packageManager\": \"<pm>@<version>\"` in `package.json` is the \
             durable fix, and both corepack and this build read it.",
            paths.len(),
        ),
    ))
}

/// Extract the actionable lines from a captured Vite build log so they
/// can be inlined into `ImportError::detail`. Strategy:
///   1. Strip ANSI escape codes (Vite emits coloured output, which makes
///      `_status.md` ugly and harder to grep).
///   2. Walk lines until we hit the first error marker
///      (`error`, `Error`, `failed`, `✗`, `x Build`).
///   3. Collect that line + the next ~25 lines as context, dropping
///      stack-frame lines (`    at fn (file:///…)`) which are very long
///      and rarely useful.
///   4. Cap total length at 2 KiB so a runaway log can't blow up the
///      Backend `DesignSystemStatus` row or the on-disk `_status.md`.
///
/// Returns an empty string when nothing matches — the caller then prints
/// only the exit code, which is the previous behaviour.
#[cfg_attr(not(test), allow(dead_code))]
pub(super) fn extract_error_excerpt(log: &str) -> String {
    extract_error_excerpt_capped(log, 25, 2048)
}

/// Last `n` lines of `s`, for the unclassified fallback, where any text at
/// all is more useful than a bare exit code.
/// The useful part of a failed build's log: the error lines if any, else the
/// last 40 lines.
pub(in crate::importer) fn error_excerpt(log: &str) -> String {
    let e = extract_error_excerpt_capped(log, 60, 8192);
    if e.is_empty() {
        tail_lines(&strip_ansi(log), 40)
    } else {
        e
    }
}

pub(super) fn tail_lines(s: &str, n: usize) -> String {
    let lines: Vec<&str> = s.lines().collect();
    let start = lines.len().saturating_sub(n);
    lines[start..].join("\n").trim().to_string()
}

/// As [`extract_error_excerpt`], with the caps supplied. A classified error
/// wants the tight default; the unclassified fallback wants more, because
/// there the excerpt is the entire message rather than a supplement to a
/// hand-written diagnosis.
pub(super) fn extract_error_excerpt_capped(log: &str, max_lines: usize, max_bytes: usize) -> String {

    // Cheap ANSI-strip: drop `\x1b[…m` runs. Vite/Rollup only use the
    // colour SGR family so this catches everything we care about
    // without pulling in a regex crate.
    let stripped: String = strip_ansi(log);

    fn is_error_line(line: &str) -> bool {
        let t = line.trim_start();
        t.starts_with("error")
            || t.starts_with("Error")
            || t.starts_with("✗")
            || t.starts_with("x Build")
            || t.contains("Build failed")
            || t.contains("failed to resolve")
            || t.contains("Could not resolve")
    }

    let lines: Vec<&str> = stripped.lines().collect();
    let start = match lines.iter().position(|l| is_error_line(l)) {
        Some(i) => i,
        None => return String::new(),
    };

    let mut out = String::new();
    let mut kept = 0;
    for line in lines.iter().skip(start) {
        if kept >= max_lines {
            out.push_str("(log truncated — see full log file referenced below)\n");
            break;
        }
        // Drop V8 stack frames — they balloon the message without
        // explaining what broke.
        let trimmed = line.trim_start();
        if trimmed.starts_with("at ")
            && (trimmed.contains("(file://") || trimmed.contains("(node:"))
        {
            continue;
        }
        if out.len() + line.len() + 1 > max_bytes {
            out.push_str("(log truncated — see full log file referenced below)\n");
            break;
        }
        out.push_str(line);
        out.push('\n');
        kept += 1;
    }
    out.trim_end().to_string()
}

/// Drop ANSI Select Graphic Rendition (SGR) escape sequences — `\x1b[…m`.
/// Cheap state machine, no regex. Keeps every other byte verbatim.
pub(super) fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            // Skip until the SGR terminator `m` (or any other final byte
            // 0x40..=0x7e — be liberal so a malformed sequence doesn't
            // eat the rest of the log).
            i += 2;
            while i < bytes.len() {
                let b = bytes[i];
                i += 1;
                if (0x40..=0x7e).contains(&b) {
                    break;
                }
            }
            continue;
        }
        // UTF-8 safe byte-by-byte append: out is built char-by-char via
        // chars() instead of pushing raw bytes to avoid splitting code points.
        out.push(input[i..].chars().next().unwrap_or('\0'));
        i += input[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
    }
    out
}

// =====================================================================
// Local-source bundle path (Phase 3 of the `kind: live` proposal).
//
// Re-uses the same scratch + Vite + install machinery as `build_bundle`,
// but driven by an explicit entry file (the engineer's barrel) plus an
// optional `frameComponent` wrapper, instead of the importer's auto-walk
// of components dirs. The scratch dir is `<repo>/.statecraft-live-build/<slug>/`.
// The daemon builds there, then moves the results out of the repo and removes
// the rest (`move_live_build_out_of_repo`).
// =====================================================================

pub const LIVE_SCRATCH_DIR: &str = ".statecraft-live-build";
/// Scratch base for `statecraft publish` (CI). Was a bare literal in
/// `publish.rs` until the scratch location became a computed thing.
pub const CI_SCRATCH_DIR: &str = ".statecraft-ci-build";

/// Resolve the manifest's `install.installCwd` against the repo root.
///
/// `None` means the repo root itself. The value may walk up via `../`, which
/// is a legitimate monorepo shape: a subpackage manifest makes `repo_root`
/// the subpackage, and `..` reaches the workspace root where the lockfile
/// lives. Existence was validated at init time; if it's gone now, surface a
/// clean error rather than letting `Command::current_dir` fail obscurely.
pub fn resolve_install_cwd(repo_root: &Path, rel: Option<&str>) -> Result<PathBuf, ImportError> {
    match rel {
        Some(rel) => {
            let abs = repo_root.join(rel);
            abs.canonicalize().map_err(|e| ImportError {
                command: None,
                title: "Install cwd no longer exists".to_string(),
                detail: format!(
                    "The sidecar's `installCwd` (`{rel}`) resolved to `{}` but: {e}",
                    abs.display()
                ),
                suggestion: Some(
                    "Change `install.installCwd` in `statecraft.yaml` to a folder \
                     that exists, then run `statecraft design-system rebuild \
                     <workspace>/<slug>`."
                        .to_string(),
                ),
                log_path: None,
            })
        }
        None => Ok(repo_root.to_path_buf()),
    }
}

/// Where the scratch build directory lives for one slug.
///
/// The scratch nests under `install_cwd` when that differs from the repo root.
/// The three modules we synthesise from inline manifest source —
/// `import-frame.vue` (`frameSource`), `import-frame-install.ts`
/// (`frameInstallSource`) and `statecraft.plugins.mjs` (`pluginsSource`) —
/// resolve their bare imports by walking up from wherever they are written. At
/// the repo root that walk finds `<repo>/node_modules` and never
/// `<install_cwd>/node_modules`, so an app in `client/` or `frontend/` (four of
/// ten repos in the 2026-09-01 Vue batch) could not
/// `import { createVuetify } from 'vuetify'` at all. `frameInstallSource` is
/// hit hardest, since it imports the plugins it installs. Nesting makes the
/// walk hit the app's own tree on its first hop and still reach the repo root
/// afterwards, so resolution only gains paths.
///
/// Everything the scratch emits is anchored through `pathdiff_from(scratch, …)`
/// and `resolve(__dirname, …)`, so a deeper scratch changes no import
/// specifier, only the number of `..` components in already-computed paths.
///
/// Two rules keep this from being a migration:
///
/// 1. `install_cwd == repo_root` keeps the old path, so every repo that builds
///    today keeps its warm scratch, its `node_modules` and its toolchain
///    marker. Only the repos broken today move.
/// 2. An `install_cwd` that escapes the repo root falls back to the repo root.
///    Vite's `root` is the repo root, which `@vanilla-extract/compiler` depends
///    on (issue #43): sources outside `root` come back as `/@fs/<abs>` URLs and
///    produce malformed module IDs. `installCwd: ..` is a legitimate shape that
///    works today, so it degrades rather than erroring.
///
/// This function does no I/O and deliberately does not canonicalise. It takes
/// the manifest's raw `installCwd` string rather than the canonical
/// `install_cwd` path, and resolves it lexically against `repo_root`, which
/// keeps the containment test correct. `install_cwd` elsewhere in the build is
/// canonicalised, and on macOS a temp dir canonicalises `/var/...` to
/// `/private/var/...`, so comparing it against an un-canonicalised `repo_root`
/// answers "not contained" for a properly nested directory. Building the path
/// from the canonical form instead would put the scratch outside Vite's `root`
/// and reintroduce the `/@fs/` bug. Both halves stay lexical, in the same
/// namespace as the `repo_root` the caller holds.
pub fn scratch_dir_for(
    repo_root: &Path,
    install_cwd_rel: Option<&str>,
    slug: &str,
    base: &str,
) -> PathBuf {
    let anchor = install_folder(repo_root, install_cwd_rel);
    let folder = if slug.trim().is_empty() { "_build" } else { slug };
    anchor.join(base).join(folder)
}

/// Files a live build makes that are read after it: the bundle and the
/// records the build driver writes. They and every `.log` file are moved out
/// of the repo by [`move_live_build_out_of_repo`].
pub(super) const KEPT_BUILD_FILES: &[&str] = &["dist", "package-exports.json", "node-imports.json"];

/// The dev server's folder inside a live build's scratch. It stays while the
/// server runs. It must be inside the install folder: the modules the server
/// generates, such as the entry, the prelude and the frame wrapper, import the
/// repo's packages, and the bundler finds those in the `node_modules` folders
/// above the importing file. [`create_build_folder`] gives it a `.gitignore`.
pub const DEV_SERVER_FOLDER: &str = "serve";

/// Where the results of the live build that uses `scratch` are kept, outside
/// the repo: `~/.statecraft/live-builds/<slug>-<hash>/`. The hash is of the
/// scratch path, with the repo folder's symlinks resolved, so two repos with
/// the same slug do not share a folder.
pub fn kept_live_build_dir(scratch: &Path) -> PathBuf {
    let base = crate::auth::state_dir().unwrap_or_else(|_| std::env::temp_dir().join(".statecraft"));
    kept_dir_under(&base, scratch)
}

pub(super) fn kept_dir_under(base: &Path, scratch: &Path) -> PathBuf {
    use sha2::{Digest, Sha256};
    let slug = scratch.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    // The scratch and its base folder may not exist. The folder above them
    // is the repo, or the install folder in it, which does.
    let resolved = match scratch.parent().and_then(Path::parent) {
        Some(anchor) => anchor
            .canonicalize()
            .map(|a| a.join(scratch.strip_prefix(anchor).unwrap_or(scratch)))
            .unwrap_or_else(|_| scratch.to_path_buf()),
        None => scratch.to_path_buf(),
    };
    let hash = format!("{:x}", Sha256::digest(resolved.to_string_lossy().as_bytes()));
    base.join("live-builds").join(format!("{slug}-{}", &hash[..12]))
}

/// Where a webpack or Rspack build that uses `scratch` keeps its cache: in the
/// build's kept folder outside the repo, so it survives the removal of the
/// scratch after each build. `None` for a scratch that is not a live build's,
/// such as a dev server's, which keeps its cache in its own folder.
pub fn bundler_cache_dir(scratch: &Path) -> Option<PathBuf> {
    let base = scratch.parent()?.file_name()?.to_str()?;
    (base == LIVE_SCRATCH_DIR).then(|| kept_live_build_dir(scratch).join("bundler-cache"))
}

/// Hold the build folder `scratch` for one build. The sync program and a
/// coding agent's design system check use the same folder, and each removes
/// the working files when it finishes, so the second build waits for the
/// first. The lock is a file in the user's temporary folder, outside the
/// repo, named like the build's kept folder, so it works across processes.
/// `None` when the lock cannot be taken, and then the build goes ahead
/// without it.
pub async fn lock_live_build(scratch: &Path) -> Option<nix::fcntl::Flock<fs::File>> {
    let name = kept_live_build_dir(scratch).file_name()?.to_string_lossy().into_owned();
    let path = std::env::temp_dir().join("statecraft-build-locks").join(format!("{name}.lock"));
    tokio::task::spawn_blocking(move || lock_file(&path, true)).await.ok().flatten()
}

pub(super) fn lock_file(path: &Path, wait: bool) -> Option<nix::fcntl::Flock<fs::File>> {
    use nix::fcntl::{Flock, FlockArg};
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).ok()?;
    }
    let file = fs::OpenOptions::new().create(true).truncate(false).write(true).open(path).ok()?;
    let arg = if wait { FlockArg::LockExclusive } else { FlockArg::LockExclusiveNonblock };
    match Flock::lock(file, arg) {
        Ok(lock) => Some(lock),
        Err((_, e)) => {
            if wait {
                tracing::warn!("[bundler] could not lock {}: {e}", path.display());
            }
            None
        }
    }
}

/// Move a live build's results out of the repo, then remove its working files
/// from the repo. Returns the folder that now holds the results.
///
/// A live build must leave the repo unchanged, but its generated modules have
/// to sit inside the install folder to find its packages. So the build runs
/// there, and afterwards only the dev server's folder stays, for as long as
/// the server runs. Each step is best effort: a file that cannot be moved is
/// logged and the rest still goes.
pub fn move_live_build_out_of_repo(scratch: &Path) -> PathBuf {
    let kept = kept_live_build_dir(scratch);
    move_build_files(scratch, &kept);
    kept
}

pub(in crate::importer) fn move_build_files(scratch: &Path, kept: &Path) {
    // A build that stopped before it made its folder has nothing to keep.
    if !scratch.is_dir() {
        remove_empty_scratch(scratch);
        return;
    }
    if let Err(e) = fs::create_dir_all(kept) {
        tracing::warn!("[bundler] could not create {}: {e}", kept.display());
        return;
    }
    let logs: Vec<String> = fs::read_dir(scratch)
        .map(|entries| {
            entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.ends_with(".log"))
                .collect()
        })
        .unwrap_or_default();
    for name in KEPT_BUILD_FILES.iter().copied().chain(logs.iter().map(String::as_str)) {
        let from = scratch.join(name);
        let to = kept.join(name);
        // An old copy goes, so a build that wrote no record leaves none.
        remove_path(&to);
        if from.symlink_metadata().is_err() {
            continue;
        }
        if fs::rename(&from, &to).is_err() {
            // A repo on another disk cannot be renamed into the home folder.
            if let Err(e) = copy_path(&from, &to) {
                tracing::warn!("[bundler] could not keep {}: {e}", from.display());
            }
        }
    }
    if let Ok(entries) = fs::read_dir(scratch) {
        for entry in entries.flatten() {
            if entry.file_name() != DEV_SERVER_FOLDER {
                remove_path(&entry.path());
            }
        }
    }
    remove_empty_scratch(scratch);
}

/// Remove `scratch` if it is empty, then its base folder
/// (`.statecraft-live-build`) if that holds nothing but its `.gitignore`.
pub fn remove_empty_scratch(scratch: &Path) {
    let _ = fs::remove_dir(scratch);
    let Some(base) = scratch.parent() else { return };
    if base.file_name().and_then(|n| n.to_str()) != Some(LIVE_SCRATCH_DIR) {
        return;
    }
    let only_gitignore = fs::read_dir(base)
        .map(|entries| entries.flatten().all(|e| e.file_name() == ".gitignore"))
        .unwrap_or(false);
    if only_gitignore {
        let _ = fs::remove_file(base.join(".gitignore"));
        let _ = fs::remove_dir(base);
    }
}

pub(super) fn remove_path(path: &Path) {
    let result = match path.symlink_metadata() {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(_) => return,
    };
    if let Err(e) = result {
        tracing::warn!("[bundler] could not remove {}: {e}", path.display());
    }
}

pub(super) fn copy_path(from: &Path, to: &Path) -> std::io::Result<()> {
    if from.is_dir() {
        fs::create_dir_all(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_path(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else {
        fs::copy(from, to).map(|_| ())
    }
}

/// The folder packages are installed in: `install.installCwd` when it is a
/// folder inside the repo, otherwise the repo itself. A build's generated
/// files must sit inside it to find those packages.
pub fn install_folder(repo_root: &Path, install_cwd_rel: Option<&str>) -> PathBuf {
    match install_cwd_rel {
        Some(rel) => {
            let joined = normalise_join(repo_root, rel);
            if joined != repo_root && joined.starts_with(repo_root) {
                joined
            } else {
                repo_root.to_path_buf()
            }
        }
        None => repo_root.to_path_buf(),
    }
}

/// Lexically normalise a repo-relative join, collapsing `.` and `..` without
/// touching the filesystem.
pub(super) fn normalise_join(base: &Path, rel: &str) -> PathBuf {
    let mut out = base.to_path_buf();
    for part in rel.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// Delete the repo-root scratch this slug used to build in, once its scratch
/// has moved under `install.installCwd`.
///
/// Best-effort and deliberately timid. It only fires when the active scratch is
/// genuinely nested, it reconstructs the legacy path from the active one rather
/// than being told it, and it refuses to delete anything that doesn't carry
/// `.toolchain-pkg-json.cache` — the marker only our own installer writes. A
/// user directory that happens to collide with the name is left alone, and a
/// failure is swallowed: a leftover scratch is untidy, a green build turned red
/// by a cleanup is not.
pub(super) fn remove_orphaned_root_scratch(repo_root: &Path, scratch: &Path) {
    let (Some(slug), Some(base)) = (
        scratch.file_name(),
        scratch.parent().and_then(|p| p.file_name()),
    ) else {
        return;
    };
    // A scratch outside the repo (`statecraft publish --scratch-dir`) has no
    // repo-root predecessor. Only the two named scratch bases ever did.
    if base != LIVE_SCRATCH_DIR && base != CI_SCRATCH_DIR {
        return;
    }
    let legacy = repo_root.join(base).join(slug);
    if legacy == scratch || !legacy.join(".toolchain-pkg-json.cache").is_file() {
        return;
    }
    match fs::remove_dir_all(&legacy) {
        Ok(()) => tracing::info!(
            "[bundler] removed the orphaned repo-root scratch at `{}` — this slug now builds in `{}`",
            legacy.display(),
            scratch.display(),
        ),
        Err(e) => tracing::debug!(
            "[bundler] couldn't remove the orphaned scratch at `{}`: {e}",
            legacy.display()
        ),
    }
}

/// Create a build's `<base>/<slug>/` scratch with its `.gitignore`. Safe to
/// call again: the scratch's installed toolchain is kept across rebuilds.
pub(in crate::importer) fn ensure_local_scratch_dir(scratch: &Path) -> std::io::Result<()> {
    create_build_folder(scratch)
}

/// Create a folder that Statecraft builds in. When the folder is inside
/// Statecraft's own `.statecraft-live-build` or `.statecraft-ci-build`
/// folder, that folder gets a `.gitignore` holding `*` before anything is
/// made in it, so the repo's `git status` never shows it. This covers a
/// build's `<base>/<slug>/` folder and a dev server's
/// `<base>/<slug>/serve/` folder. Every path that makes such a folder comes
/// through here.
///
/// A build that finishes at the same moment removes the `.gitignore` and its
/// folder when they hold nothing else (see [`remove_empty_scratch`]), so the
/// `.gitignore` is checked again once `dir` exists. Git does not list empty
/// folders, so the repo looks unchanged throughout.
///
/// A folder outside those, such as `--scratch-dir /tmp/out`, gets no
/// `.gitignore`, and nothing is written into its parent.
pub fn create_build_folder(dir: &Path) -> std::io::Result<()> {
    let base = dir.ancestors().take(3).find(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == LIVE_SCRATCH_DIR || n == CI_SCRATCH_DIR)
    });
    if let Some(base) = base {
        fs::create_dir_all(base)?;
        seed_build_gitignore(base);
    }
    fs::create_dir_all(dir)?;
    if let Some(base) = base {
        seed_build_gitignore(base);
    }
    Ok(())
}

/// Write `*` to the `.gitignore` in Statecraft's build folder `base`. `*`
/// also ignores the `.gitignore` itself. A file holding an older seed (`*`
/// then `!.gitignore`, which left the folder visible) is rewritten.
pub(super) fn seed_build_gitignore(base: &Path) {
    let gi = base.join(".gitignore");
    let seeded = fs::read_to_string(&gi).ok();
    if seeded.is_none() || seeded.as_deref() == Some("*\n!.gitignore\n") {
        if let Err(e) = fs::write(&gi, "*\n") {
            tracing::warn!("[bundler] could not write {}: {e}", gi.display());
        }
    }
}

