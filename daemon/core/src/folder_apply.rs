//! Writing an agent's verified changes into the user's real working tree
//! (issue #244 — the local handoff).
//!
//! This is the first time anything Statecraft's agents produce reaches a user's
//! own machine. Everything else the daemon does over the #223 relay is
//! read-only, so this module carries the new trust surface. It is kept
//! separate from [`crate::folder_serve`] so it can be read end to end without
//! reading the serve loop.
//!
//! # The threat model
//!
//! The worker runs a prompt-injectable LLM (see `.claude/docs/agent-security.md`).
//! Its requests are untrusted. On the read path a bad request leaks a file. On
//! the write path a bad request executes code on the engineer's laptop:
//! `.git/hooks/post-commit` at their next commit, `vite.config.ts` at their
//! next dev server, `.husky/pre-commit` at their next commit. That is a
//! different consequence class, so [`is_execution_capable_rel`] is its own
//! named, separately-tested function rather than another arm of the secret
//! deny-list.
//!
//! # Enforcement, in order
//!
//! 1. The socket must be in [`ServeMode::Apply`], a Rust enum the import path
//!    cannot construct. It is not a flag and not a string from the server.
//! 2. The path must already be in the serve allow-set. That gives
//!    "no file creation" for free: the agent may only overwrite files the
//!    daemon already agreed to expose. The one exception is a new image the
//!    worker copied from the design ([`PlannedFile::create`]): it must be an
//!    image type, must not exist yet, and all of them must sit in one folder.
//!    The user sees each one in the confirmation. A coding-agent handoff
//!    ([`crate::handoff_copy`]) may also add new code files; see
//!    [`vet_handoff_plan`] and [`new_handoff_file_reject_reason`].
//! 3. No deletes, ever.
//! 4. Not execution-capable (`.git/**`, `.github/**`, `*.config.ts`, …).
//! 5. Extension on the writable allow-list.
//! 6. Not a symlink, and its realpath parent stays inside the root.
//! 7. Inside the design system's own source tree, derived from the local
//!    manifest and never from a prefix the worker sends.
//! 8. Size and count caps.
//!
//! # What is deliberately not guaranteed
//!
//! Whole-plan atomicity. Files are written one at a time, each to a temporary
//! file beside its target that is then renamed over it, so each file is atomic and a crash leaves a bounded, journaled,
//! reversible partial state, visible immediately in `git diff`. The target is
//! an uncommitted working tree the engineer is about to review anyway.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::state_dir;

/// Per-file ceiling. Matches the read path; a source file bigger than this is
/// not something this feature handles well.
pub const MAX_APPLY_FILE_BYTES: usize = 2_000_000;
/// Files per plan. A component edit touches a handful; anything near this is a
/// sign something has gone wrong upstream.
pub const MAX_APPLY_FILES: usize = 64;
/// Total bytes per plan.
pub const MAX_APPLY_TOTAL_BYTES: usize = 8_000_000;

/// Extensions we will write. Port of `writeGuard.ts:WRITABLE_EXTENSIONS`.
/// Deliberately excludes `.sh`, binaries, and extensionless files.
const WRITABLE_EXTENSIONS: &[&str] = &[
    "tsx", "ts", "jsx", "js", "mjs", "cjs", "vue", "svelte", "css", "scss", "sass", "less",
    "json", "html", "md", "mdx", "svg", "txt", "yml", "yaml", "graphql", "gql",
];

/// Extensions a new file may have: the image types a handoff copies from the
/// design (`IMAGE_EXTENSIONS` in `convex/lib/handoffImages.ts`). None of them
/// is run by a toolchain.
const NEW_FILE_EXTENSIONS: &[&str] = &["png", "jpg", "gif", "webp", "avif"];

/// Asks the user to approve a set of file writes, showing them the list.
///
/// Injected rather than called directly so `core` stays free of Tauri: the tray
/// supplies a native dialog, and tests supply a closure. It returns `false` for
/// "no", and a confirm that cannot be shown must also return `false` rather
/// than defaulting to yes.
pub type ConfirmApply = std::sync::Arc<
    dyn Fn(Vec<PlannedFile>) -> std::pin::Pin<Box<dyn std::future::Future<Output = bool> + Send>>
        + Send
        + Sync,
>;

/// What a serve socket is permitted to do. The import commands construct
/// `ReadOnly` as a literal; only the tray's apply command, which shows a
/// native confirmation first, can construct `Apply`. A `write` frame arriving
/// on an import socket is not rejected by a check; it reaches no code at
/// all.
pub enum ServeMode {
    ReadOnly,
    Apply(ApplySession),
}

/// State for one apply: what was proposed, and what has been staged so far.
pub struct ApplySession {
    /// Repo-relative prefixes writes are confined to (the design system's own
    /// source tree). `None` means unresolved, which denies everything here.
    /// The read path is more permissive, but an unscoped write is not a safe
    /// default.
    pub allowed_prefixes: Option<Vec<String>>,
    /// Where staged bodies land, outside the repo being modified.
    pub staging_dir: PathBuf,
    /// The accepted plan, keyed by relative path.
    pub plan: Vec<PlannedFile>,
    /// Whether the user has confirmed this plan.
    pub confirmed: bool,
    /// The native confirmation. Non-suppressible: there is no "don't ask
    /// again", because each apply is a separate decision about the user's own
    /// working tree.
    pub confirm: ConfirmApply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PlannedFile {
    pub rel: String,
    /// sha256 of the file as the worker materialized it. A staleness interlock
    /// rather than a security control; see [`check_preconditions`].
    #[serde(rename = "sha256Before")]
    pub sha256_before: String,
    #[serde(rename = "sha256After")]
    pub sha256_after: String,
    pub bytes: usize,
    /// A new file: an image the worker copied from the design into the
    /// assets folder. It must not exist yet. See [`new_file_reject_reason`].
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub create: bool,
}

/// Why a planned file was refused. Returned per-path so the UI can say which
/// file and why, rather than "the apply failed".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RejectedPath {
    pub rel: String,
    pub reason: String,
}

/// A path's stem + extension, lowercased, forward-slashed.
fn normalized(rel: &str) -> String {
    rel.replace('\\', "/").to_lowercase()
}

/// True if writing this path could cause code to run on the user's machine.
///
/// Port of `writeGuard.ts:EXECUTABLE_CONFIG_PATTERNS`, plus `.git/**` and
/// `.github/**` which are unconditional here.
///
/// Kept separate from the secret deny-list on purpose. On the read path a
/// leaked `.git/config` is a confidentiality problem; on the write path a
/// written `.git/hooks/post-commit` is arbitrary code execution at the
/// engineer's next commit. The list is the same but the blast radius is not,
/// and a future edit to the deny-list must not be able to silently weaken
/// this.
pub fn is_execution_capable_rel(rel: &str) -> bool {
    let lower = normalized(rel);
    let segments: Vec<&str> = lower.split('/').collect();

    // Directories whose contents are executed by some toolchain.
    for seg in &segments {
        if matches!(*seg, ".git" | ".github" | ".husky" | ".circleci" | ".vscode") {
            return true;
        }
    }

    let base = segments.last().copied().unwrap_or("");

    // `*.config.{js,cjs,mjs,ts,mts,cts}` — vite/webpack/rollup/babel/jest/…
    if let Some(stem) = base.strip_suffix(".js")
        .or_else(|| base.strip_suffix(".cjs"))
        .or_else(|| base.strip_suffix(".mjs"))
        .or_else(|| base.strip_suffix(".ts"))
        .or_else(|| base.strip_suffix(".mts"))
        .or_else(|| base.strip_suffix(".cts"))
    {
        if stem.ends_with(".config") {
            return true;
        }
    }

    if base == ".eslintrc" || base.starts_with(".eslintrc.") {
        return true;
    }
    if base == ".gitlab-ci.yml" || base == ".gitlab-ci.yaml" {
        return true;
    }
    if base == "jenkinsfile" || base.starts_with("jenkinsfile.") {
        return true;
    }
    if base == "azure-pipelines.yml" || base == "azure-pipelines.yaml" {
        return true;
    }
    if base == "bitbucket-pipelines.yml" || base == "bitbucket-pipelines.yaml" {
        return true;
    }
    false
}

/// True if the extension is on the writable allow-list.
pub fn has_writable_extension(rel: &str) -> bool {
    let lower = normalized(rel);
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => WRITABLE_EXTENSIONS.contains(&ext),
        // No extension, or a dotfile with no further extension (".env"):
        // refuse. An extensionless file is as likely to be a script as source.
        _ => false,
    }
}

/// True if `rel` sits under one of `prefixes` on a segment boundary, so
/// `src/components-legacy/x` never matches the prefix `src/components`.
pub fn within_prefixes(rel: &str, prefixes: &[String]) -> bool {
    let lower = normalized(rel);
    prefixes.iter().any(|p| {
        let p = normalized(p);
        let p = p.trim_end_matches('/');
        p.is_empty() || lower == p || lower.starts_with(&format!("{p}/"))
    })
}

/// Vet one proposed path against every rule that doesn't need disk access.
/// Returns `None` when the path is acceptable.
pub fn reject_reason(
    rel: &str,
    allowed_serve_set: &HashSet<String>,
    allowed_prefixes: Option<&[String]>,
    bytes: usize,
) -> Option<String> {
    reject_reason_with_limit(rel, allowed_serve_set, allowed_prefixes, bytes, Some(MAX_APPLY_FILE_BYTES))
}

/// As [`reject_reason`], with the per-file byte ceiling as a parameter.
/// `None` means no ceiling, which only the Local-mode mailbox uses.
pub fn reject_reason_with_limit(
    rel: &str,
    allowed_serve_set: &HashSet<String>,
    allowed_prefixes: Option<&[String]>,
    bytes: usize,
    max_file_bytes: Option<usize>,
) -> Option<String> {
    let norm = match crate::folder_serve::normalize_rel_pub(rel) {
        Some(n) => n,
        None => return Some("path is absolute or escapes the folder".to_string()),
    };
    // Creation is disabled in v1: the path must be one the daemon already
    // agreed to serve. That rule also means the agent can never invent a path
    // we have never vetted.
    if !allowed_serve_set.contains(&norm) {
        return Some("not an existing file this run was allowed to read".to_string());
    }
    if is_execution_capable_rel(&norm) {
        return Some("runs as code on your machine (git hooks, CI, build config)".to_string());
    }
    if !has_writable_extension(&norm) {
        return Some("file type is not writable".to_string());
    }
    match allowed_prefixes {
        // An unresolved scope denies on the write path. The read path treats
        // an unresolvable manifest as "unscoped, with a warning" because a
        // wrong read is recoverable, and a wrong write is not.
        None => return Some("the design system's source tree could not be determined".to_string()),
        Some(prefixes) if !within_prefixes(&norm, prefixes) => {
            return Some("outside the design system's source tree".to_string());
        }
        _ => {}
    }
    if max_file_bytes.is_some_and(|max| bytes > max) {
        return Some("file is too large to write".to_string());
    }
    None
}

/// Vet one proposed new file. A new file skips the serve allow-set and the
/// design system's source tree, because an image is copied into an assets
/// folder that is usually outside both. In their place: the path must be
/// plain and inside the folder, outside any folder a toolchain runs code from,
/// and an image type. [`check_preconditions`] then checks it does not exist,
/// and [`resolve_create_target`] that no link leads outside the folder.
pub fn new_file_reject_reason(rel: &str, bytes: usize, max_file_bytes: Option<usize>) -> Option<String> {
    let norm = match crate::folder_serve::normalize_rel_pub(rel) {
        Some(n) => n,
        None => return Some("path is absolute or escapes the folder".to_string()),
    };
    if norm != rel {
        return Some("a new file needs a plain path inside the folder".to_string());
    }
    if is_execution_capable_rel(&norm) {
        return Some("runs as code on your machine (git hooks, CI, build config)".to_string());
    }
    let lower = normalized(&norm);
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && NEW_FILE_EXTENSIONS.contains(&ext) => {}
        _ => return Some("only images copied from the design can be added as new files".to_string()),
    }
    if max_file_bytes.is_some_and(|max| bytes > max) {
        return Some("file is too large to write".to_string());
    }
    None
}

/// Vet one new file that a coding agent made in a handoff copy
/// (see [`crate::handoff_copy`]). Unlike [`new_file_reject_reason`], code is
/// allowed as well as images, because the agent implements the design in new
/// files. Every other rule still applies: a plain path inside the folder,
/// nothing a toolchain runs, nothing that looks like a secret, nothing in a
/// folder the serve walk hides, and a writable file type.
pub fn new_handoff_file_reject_reason(rel: &str, bytes: usize, max_file_bytes: Option<usize>) -> Option<String> {
    let norm = match crate::folder_serve::normalize_rel_pub(rel) {
        Some(n) => n,
        None => return Some("path is absolute or escapes the folder".to_string()),
    };
    if norm != rel {
        return Some("a new file needs a plain path inside the folder".to_string());
    }
    if is_execution_capable_rel(&norm) {
        return Some("runs as code on your machine (git hooks, CI, build config)".to_string());
    }
    if crate::folder_serve::is_sensitive_rel(&norm) || crate::folder_serve::is_pruned_rel(Path::new(&norm)) {
        return Some("Statecraft does not write files of this kind".to_string());
    }
    let lower = normalized(&norm);
    let base = lower.rsplit('/').next().unwrap_or(&lower);
    let is_image = matches!(base.rsplit_once('.'),
        Some((stem, ext)) if !stem.is_empty() && NEW_FILE_EXTENSIONS.contains(&ext));
    if !is_image && !has_writable_extension(&norm) {
        return Some("file type is not writable".to_string());
    }
    if max_file_bytes.is_some_and(|max| bytes > max) {
        return Some("file is too large to write".to_string());
    }
    None
}

/// Vet a coding-agent handoff's write-back plan. `copied` is the set of files
/// copied from the user's folder: a changed file must be one of them. The
/// scope is the whole folder, because a handoff implements screens in the
/// app rather than in the design system's source tree. Every other rule in
/// [`reject_reason_with_limit`] applies.
pub fn vet_handoff_plan(plan: &[PlannedFile], copied: &HashSet<String>, limits: ApplyLimits) -> Vec<RejectedPath> {
    let mut out = Vec::new();
    if plan.len() > limits.max_files {
        out.push(RejectedPath {
            rel: String::new(),
            reason: format!("too many files in one change ({} > {})", plan.len(), limits.max_files),
        });
        return out;
    }
    let total: usize = plan.iter().map(|f| f.bytes).sum();
    if total > limits.max_total_bytes {
        out.push(RejectedPath { rel: String::new(), reason: "the change is too large to apply".to_string() });
        return out;
    }
    let whole_folder = [String::new()];
    for f in plan {
        let reason = if f.create {
            new_handoff_file_reject_reason(&f.rel, f.bytes, Some(limits.max_file_bytes))
        } else {
            reject_reason_with_limit(&f.rel, copied, Some(&whole_folder), f.bytes, Some(limits.max_file_bytes))
        };
        if let Some(reason) = reason {
            out.push(RejectedPath { rel: f.rel.clone(), reason });
        }
    }
    out
}

/// Size caps for one apply. The relay path uses [`ApplyLimits::RELAY`],
/// because every body crosses the relay as a frame. The Local-mode mailbox
/// passes no limits: the bodies are already on this machine's disk.
#[derive(Debug, Clone, Copy)]
pub struct ApplyLimits {
    pub max_files: usize,
    pub max_file_bytes: usize,
    pub max_total_bytes: usize,
}

impl ApplyLimits {
    pub const RELAY: ApplyLimits = ApplyLimits {
        max_files: MAX_APPLY_FILES,
        max_file_bytes: MAX_APPLY_FILE_BYTES,
        max_total_bytes: MAX_APPLY_TOTAL_BYTES,
    };

    /// A coding-agent handoff: the files are already on this machine, and a
    /// handoff writes whole screens and their images.
    pub const HANDOFF: ApplyLimits = ApplyLimits {
        max_files: 500,
        max_file_bytes: 10 * 1024 * 1024,
        max_total_bytes: 64 * 1024 * 1024,
    };
}

/// Vet a whole plan. Returns the rejections; an empty vec means every path
/// passed the static rules.
/// Derive the design system's source tree from the manifest in `root`, the
/// only authority for what a component apply may write.
///
/// This is the re-derivation both sides' comments promised and neither did. The
/// tray command took an `allowed_prefixes` argument documented as "advisory,
/// the daemon re-derives it" and passed it straight through, while the editor
/// documented the mirror image and passed nothing. The scope was therefore
/// always `None`, and `reject_reason` denies every path on an unresolved scope,
/// so a folder apply could never write anything. It failed closed, but the
/// guarantee was unimplemented.
///
/// Derived on the user's machine, from repo content, because a scope handed in
/// by the agent's side would be self-authorising.
///
/// Mirrors `dsSourceTreeFromEntry` in the worker's `writeGuard.ts`: take the
/// manifest's build entry, drop the filename, and keep its directory as the one
/// allowed prefix. Returns `None` when the manifest is missing or unparseable,
/// which denies the apply rather than widening it.
pub fn derive_ds_source_tree(root: &Path) -> Option<Vec<String>> {
    for candidate in ["statecraft.yaml", "statecraft.yml"] {
        let manifest_path = root.join(candidate);
        if !manifest_path.is_file() {
            continue;
        }
        let manifest = match crate::live_source::manifest::load_manifest(&manifest_path) {
            Ok(m) => m,
            Err(err) => {
                tracing::warn!(
                    "folder-apply: manifest at {} did not parse, so the write scope is unresolved: {err}",
                    manifest_path.display()
                );
                return None;
            }
        };
        if let Some(ref src) = manifest.build.entry_source {
            return derive_tree_from_entry_source(root, src, &manifest.aliases);
        }
        // `entry_abs` is absolute; the guard compares repo-relative paths.
        let root_canon = root.canonicalize().ok();
        let rel = root_canon
            .as_deref()
            .and_then(|rc| manifest.build.entry_abs.strip_prefix(rc).ok())
            .or_else(|| manifest.build.entry_abs.strip_prefix(root).ok())?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let segments: Vec<&str> = rel_str.split('/').filter(|s| !s.is_empty()).collect();
        if segments.is_empty() {
            return None;
        }
        // Drop the filename; an entry that is a bare directory keeps every
        // segment. Same rule as the worker, so the two can't disagree about
        // what "the design system's source tree" means.
        let dir: Vec<&str> = if segments[segments.len() - 1].contains('.') {
            segments[..segments.len() - 1].to_vec()
        } else {
            segments
        };
        if dir.is_empty() {
            return None;
        }
        return Some(vec![dir.join("/")]);
    }
    tracing::warn!(
        "folder-apply: no statecraft.yaml at {} — the write scope is unresolved",
        root.display()
    );
    None
}

fn derive_tree_from_entry_source(
    root: &Path,
    entry_source: &str,
    aliases: &[crate::live_source::manifest::ManifestAlias],
) -> Option<Vec<String>> {
    let path_aliases: Vec<(&str, &str)> = aliases
        .iter()
        .filter_map(|a| match &a.target {
            crate::importer::bundler::AliasTarget::Path(p) => {
                let n = a.name.trim();
                let p = p.trim();
                (!n.is_empty() && !p.is_empty()).then_some((n, p))
            }
            _ => None,
        })
        .collect();

    let mut top_order: Vec<String> = Vec::new();
    let mut prefix_by_top: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();

    for spec in extract_from_specifiers(entry_source) {
        let mapped = apply_path_aliases(&path_aliases, &spec).unwrap_or(spec);
        let rel_raw = if mapped.starts_with("./") || mapped.starts_with("../") {
            mapped
        } else {
            continue;
        };
        let Some(norm) = normalize_within_root(&rel_raw) else {
            continue;
        };
        let dir_segs: Vec<String> = if root.join(norm.join("/")).is_dir() {
            norm
        } else if norm.len() > 1 {
            norm[..norm.len() - 1].to_vec()
        } else {
            continue;
        };
        let top = dir_segs[0].clone();
        match prefix_by_top.get_mut(&top) {
            Some(existing) => {
                let common = existing
                    .iter()
                    .zip(dir_segs.iter())
                    .take_while(|(a, b)| a == b)
                    .count();
                existing.truncate(common);
            }
            None => {
                top_order.push(top.clone());
                prefix_by_top.insert(top, dir_segs);
            }
        }
    }

    let dirs: Vec<String> = top_order
        .into_iter()
        .filter_map(|t| prefix_by_top.remove(&t))
        .filter(|segs| !segs.is_empty())
        .map(|segs| segs.join("/"))
        .collect();
    (!dirs.is_empty()).then_some(dirs)
}

fn extract_from_specifiers(source: &str) -> Vec<String> {
    let mut out = Vec::new();
    let bytes = source.as_bytes();
    let mut i = 0;
    while i + 5 < bytes.len() {
        if &bytes[i..i + 4] == b"from"
            && (i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_')
            && (bytes[i + 4].is_ascii_whitespace() || bytes[i + 4] == b'\'' || bytes[i + 4] == b'"')
        {
            let mut j = i + 4;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && (bytes[j] == b'\'' || bytes[j] == b'"') {
                let quote = bytes[j];
                let start = j + 1;
                let mut end = start;
                while end < bytes.len() && bytes[end] != quote && bytes[end] != b'\n' {
                    end += 1;
                }
                if end < bytes.len() && bytes[end] == quote {
                    if let Ok(s) = std::str::from_utf8(&bytes[start..end]) {
                        out.push(s.to_string());
                    }
                    i = end + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    out
}

fn apply_path_aliases(aliases: &[(&str, &str)], spec: &str) -> Option<String> {
    aliases
        .iter()
        .filter_map(|(name, target)| {
            let rest = if spec == *name {
                ""
            } else if let Some(rest) = spec.strip_prefix(name) {
                if name.ends_with('/') {
                    rest
                } else {
                    rest.strip_prefix('/')?
                }
            } else {
                return None;
            };
            let base = target.trim_end_matches('/');
            let joined = if rest.is_empty() {
                base.to_string()
            } else {
                format!("{base}/{rest}")
            };
            let rel = if joined.starts_with("./") || joined.starts_with("../") {
                joined
            } else {
                format!("./{}", joined.trim_start_matches('/'))
            };
            Some((name.len(), rel))
        })
        .max_by_key(|(len, _)| *len)
        .map(|(_, out)| out)
}

fn normalize_within_root(rel: &str) -> Option<Vec<String>> {
    let mut stack: Vec<String> = Vec::new();
    for part in rel.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            seg => stack.push(seg.to_string()),
        }
    }
    (!stack.is_empty()).then_some(stack)
}

pub fn vet_plan(
    plan: &[PlannedFile],
    allowed_serve_set: &HashSet<String>,
    allowed_prefixes: Option<&[String]>,
) -> Vec<RejectedPath> {
    vet_plan_with_limits(plan, allowed_serve_set, allowed_prefixes, Some(ApplyLimits::RELAY))
}

/// As [`vet_plan`], with the size caps as a parameter. `None` skips the count,
/// total and per-file byte caps. Every other rule applies unchanged.
pub fn vet_plan_with_limits(
    plan: &[PlannedFile],
    allowed_serve_set: &HashSet<String>,
    allowed_prefixes: Option<&[String]>,
    limits: Option<ApplyLimits>,
) -> Vec<RejectedPath> {
    let mut out = Vec::new();
    if let Some(limits) = limits {
        if plan.len() > limits.max_files {
            out.push(RejectedPath {
                rel: String::new(),
                reason: format!(
                    "too many files in one apply ({} > {})",
                    plan.len(),
                    limits.max_files
                ),
            });
            return out;
        }
        let total: usize = plan.iter().map(|f| f.bytes).sum();
        if total > limits.max_total_bytes {
            out.push(RejectedPath {
                rel: String::new(),
                reason: "the change is too large to apply".to_string(),
            });
            return out;
        }
    }
    let max_file_bytes = limits.map(|l| l.max_file_bytes);
    for f in plan {
        let reason = if f.create {
            new_file_reject_reason(&f.rel, f.bytes, max_file_bytes)
        } else {
            reject_reason_with_limit(&f.rel, allowed_serve_set, allowed_prefixes, f.bytes, max_file_bytes)
        };
        if let Some(reason) = reason {
            out.push(RejectedPath { rel: f.rel.clone(), reason });
        }
    }
    // New files all go in the one assets folder the handoff chose.
    let folders: HashSet<&str> = plan
        .iter()
        .filter(|f| f.create)
        .map(|f| f.rel.rsplit_once('/').map(|(dir, _)| dir).unwrap_or(""))
        .collect();
    if folders.len() > 1 {
        out.push(RejectedPath {
            rel: String::new(),
            reason: "new files must all go in one assets folder".to_string(),
        });
    }
    out
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(bytes);
    format!("{:x}", h.finalize())
}

/// Confirm every target still matches what the worker read.
///
/// Returns the paths that have drifted. The caller rejects the whole plan on
/// any drift, so a change is never half-applied against a file someone edited
/// underneath us.
///
/// This is a staleness interlock rather than a security control, and it does
/// not need to be trusted: a lying worker can only make us overwrite a file we
/// were already about to overwrite, one that passed every rule in
/// [`reject_reason`]. It exists to stop a stale preview clobbering newer work.
pub fn check_preconditions(root: &Path, plan: &[PlannedFile]) -> Result<Vec<String>> {
    let mut drifted = Vec::new();
    for f in plan {
        let abs = root.join(&f.rel);
        if f.create {
            // A new file must not exist yet, not even as a link.
            if !matches!(fs::symlink_metadata(&abs), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
                drifted.push(f.rel.clone());
            }
            continue;
        }
        let current = match fs::read(&abs) {
            Ok(b) => b,
            // Gone since we read it, which counts as drift too.
            Err(_) => {
                drifted.push(f.rel.clone());
                continue;
            }
        };
        if sha256_hex(&current) != f.sha256_before {
            drifted.push(f.rel.clone());
        }
    }
    Ok(drifted)
}

/// Resolve a target for writing, refusing symlinks and anything whose real
/// parent escapes the root.
///
/// We never write through a link: a benign-looking `src/components/Button.tsx`
/// could be a symlink to `~/.zshrc`, and following it would place agent output
/// outside everything above.
pub fn resolve_write_target(root: &Path, rel: &str) -> Result<PathBuf> {
    // Canonicalize the root here rather than trusting the caller to have done
    // it. `serve_folder_run` does, but this is a security primitive and must
    // hold in isolation. On macOS the difference is not hypothetical:
    // `/var/...` is a symlink to `/private/var/...`, so comparing a realpath'd
    // parent against a non-realpath'd root rejects every legitimate write.
    let root = fs::canonicalize(root)
        .with_context(|| format!("resolving root {}", root.display()))?;
    let root = root.as_path();
    let candidate = root.join(rel);
    let meta = fs::symlink_metadata(&candidate)
        .with_context(|| format!("stat {}", candidate.display()))?;
    if meta.file_type().is_symlink() {
        return Err(anyhow!("{rel} is a symlink"));
    }
    if !meta.is_file() {
        return Err(anyhow!("{rel} is not a regular file"));
    }
    let parent = candidate
        .parent()
        .ok_or_else(|| anyhow!("{rel} has no parent"))?;
    let real_parent = fs::canonicalize(parent)
        .with_context(|| format!("resolving {}", parent.display()))?;
    if real_parent != root && !real_parent.starts_with(root) {
        return Err(anyhow!("{rel} resolves outside the folder"));
    }
    Ok(candidate)
}

/// Resolve a new file's path for writing, making its folders as needed.
/// Refuses a path whose folders go through a link or leave the root, and a
/// path that already exists.
pub fn resolve_create_target(root: &Path, rel: &str) -> Result<PathBuf> {
    let root = fs::canonicalize(root)
        .with_context(|| format!("resolving root {}", root.display()))?;
    let parts: Vec<std::path::Component> = Path::new(rel).components().collect();
    let Some((file, dirs)) = parts.split_last() else {
        return Err(anyhow!("{rel} is empty"));
    };
    let mut at = root.clone();
    for part in dirs {
        let std::path::Component::Normal(name) = part else {
            return Err(anyhow!("{rel} is not a plain path inside the folder"));
        };
        at.push(name);
        match fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(anyhow!("{rel} goes through a link"));
            }
            Ok(meta) if !meta.is_dir() => return Err(anyhow!("{rel}: {} is not a folder", at.display())),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&at).with_context(|| format!("creating {}", at.display()))?;
            }
            Err(e) => return Err(e).with_context(|| format!("stat {}", at.display())),
        }
    }
    let std::path::Component::Normal(name) = file else {
        return Err(anyhow!("{rel} is not a plain path inside the folder"));
    };
    let real_parent = fs::canonicalize(&at).with_context(|| format!("resolving {}", at.display()))?;
    if real_parent != root && !real_parent.starts_with(&root) {
        return Err(anyhow!("{rel} resolves outside the folder"));
    }
    let candidate = real_parent.join(name);
    if fs::symlink_metadata(&candidate).is_ok() {
        return Err(anyhow!("{rel} already exists"));
    }
    Ok(candidate)
}

/// One entry in the on-disk journal, so a crash mid-apply is diagnosable and
/// reversible rather than mysterious.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JournalEntry {
    pub rel: String,
    #[serde(rename = "backupPath")]
    pub backup_path: PathBuf,
    pub applied: bool,
    /// A new file with no backup. Undo it by deleting it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub created: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyJournal {
    #[serde(rename = "runId")]
    pub run_id: String,
    pub root: PathBuf,
    #[serde(rename = "startedAt")]
    pub started_at: i64,
    pub entries: Vec<JournalEntry>,
}

pub fn apply_state_dir(sub: &str, run_id: &str) -> Result<PathBuf> {
    Ok(state_dir()?.join(sub).join(run_id))
}

pub fn journal_path(run_id: &str) -> Result<PathBuf> {
    Ok(state_dir()?.join("apply-journal").join(format!("{run_id}.json")))
}

/// Read each staged body from `staging`, check it against the plan, then
/// write it with [`commit_bytes`].
///
/// Each body is read once, into memory, without following a link, and must
/// be a regular file with one hard link whose sha256 is the plan's
/// `sha256_after`. Nothing is renamed out of `staging`, so a later change to
/// a staged file cannot reach `root`.
pub fn commit_staged(
    root: &Path,
    run_id: &str,
    plan: &[PlannedFile],
    staging: &Path,
    now_ms: i64,
) -> Result<(Vec<String>, PathBuf)> {
    let mut bodies = Vec::with_capacity(plan.len());
    for f in plan {
        let bytes = crate::confined_fs::read_regular_file(staging, &f.rel, ApplyLimits::HANDOFF.max_file_bytes)
            .with_context(|| format!("staged body for {}", f.rel))?;
        if sha256_hex(&bytes) != f.sha256_after {
            return Err(anyhow!("{} changed after it was approved", f.rel));
        }
        bodies.push(bytes);
    }
    commit_bytes(root, run_id, plan, &bodies, now_ms)
}

/// Copy each target aside, then write the approved bytes over it.
///
/// `bodies[i]` is the content of `plan[i]`, already checked against its
/// `sha256_after`. Each file is written to a new temporary file in its own
/// folder and renamed into place there ([`crate::confined_fs::write_file`]),
/// so each file is atomic. Whole-plan atomicity is not provided; see the
/// module header. Returns the paths actually written, in order, so the
/// caller can report "14 of 17" instead of implying all-or-nothing.
pub fn commit_bytes(
    root: &Path,
    run_id: &str,
    plan: &[PlannedFile],
    bodies: &[Vec<u8>],
    now_ms: i64,
) -> Result<(Vec<String>, PathBuf)> {
    if plan.len() != bodies.len() {
        return Err(anyhow!("each planned file needs exactly one body"));
    }
    for (f, bytes) in plan.iter().zip(bodies) {
        if sha256_hex(bytes) != f.sha256_after {
            return Err(anyhow!("{} does not match the approved change", f.rel));
        }
    }
    let backup_root = apply_state_dir("apply-backups", run_id)?;
    fs::create_dir_all(&backup_root).ok();

    let mut journal = ApplyJournal {
        run_id: run_id.to_string(),
        root: root.to_path_buf(),
        started_at: now_ms,
        entries: Vec::new(),
    };
    for f in plan {
        journal.entries.push(JournalEntry {
            rel: f.rel.clone(),
            backup_path: if f.create { PathBuf::new() } else { backup_root.join(&f.rel) },
            applied: false,
            created: f.create,
        });
    }
    let jpath = journal_path(run_id)?;
    if let Some(d) = jpath.parent() {
        fs::create_dir_all(d).ok();
    }
    // Write the journal before touching anything, so even a crash on the first
    // rename leaves a record of what was about to happen.
    fs::write(&jpath, serde_json::to_string_pretty(&journal)?)
        .with_context(|| format!("writing journal {}", jpath.display()))?;

    let mut written = Vec::new();
    for (i, (f, bytes)) in plan.iter().zip(bodies).enumerate() {
        if f.create {
            // Makes missing folders, refuses a link on the way, and fails if
            // anything, a link included, has taken the name.
            crate::confined_fs::write_file(root, &f.rel, bytes, crate::confined_fs::Target::New, true)
                .with_context(|| format!("creating {}", f.rel))?;
            journal.entries[i].applied = true;
            let _ = fs::write(&jpath, serde_json::to_string_pretty(&journal)?);
            written.push(f.rel.clone());
            continue;
        }
        let target = resolve_write_target(root, &f.rel)?;
        let backup = backup_root.join(&f.rel);
        if let Some(d) = backup.parent() {
            fs::create_dir_all(d).ok();
        }
        fs::copy(&target, &backup)
            .with_context(|| format!("backing up {}", f.rel))?;

        crate::confined_fs::write_file(root, &f.rel, bytes, crate::confined_fs::Target::Replace, false)
            .with_context(|| format!("applying {}", f.rel))?;

        journal.entries[i].applied = true;
        let _ = fs::write(&jpath, serde_json::to_string_pretty(&journal)?);
        written.push(f.rel.clone());
    }
    Ok((written, jpath))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(paths: &[&str]) -> HashSet<String> {
        paths.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn execution_capable_paths_are_refused() {
        for p in [
            ".git/hooks/post-commit",
            ".git/config",
            ".github/workflows/ci.yml",
            ".husky/pre-commit",
            ".circleci/config.yml",
            ".vscode/settings.json",
            "vite.config.ts",
            "packages/ui/vite.config.js",
            "tailwind.config.cjs",
            "vitest.config.mts",
            ".eslintrc",
            ".eslintrc.json",
            ".gitlab-ci.yml",
            "Jenkinsfile",
            "azure-pipelines.yml",
            "bitbucket-pipelines.yaml",
        ] {
            assert!(is_execution_capable_rel(p), "expected execution-capable: {p}");
        }
    }

    #[test]
    fn ordinary_source_is_not_execution_capable() {
        for p in [
            "src/components/Button.tsx",
            "src/components/config.ts",     // not `*.config.ts`
            "src/config/theme.ts",          // a directory named config is fine
            "src/components/Button.css",
            "docs/configuration.md",
        ] {
            assert!(!is_execution_capable_rel(p), "expected ordinary: {p}");
        }
    }

    #[test]
    fn extension_allow_list() {
        for p in ["a/b.tsx", "a/b.css", "a/b.json", "a/b.md", "a/b.yaml"] {
            assert!(has_writable_extension(p), "expected writable: {p}");
        }
        for p in ["a/b.sh", "a/b.bin", "a/Makefile", "a/b", "a/.env", "a/b.exe"] {
            assert!(!has_writable_extension(p), "expected refused: {p}");
        }
    }

    #[test]
    fn prefix_confinement_respects_segment_boundaries() {
        let prefixes = vec!["src/components".to_string()];
        assert!(within_prefixes("src/components/Button.tsx", &prefixes));
        assert!(within_prefixes("src/components/internal/Spinner.tsx", &prefixes));
        assert!(!within_prefixes("src/components-legacy/x.tsx", &prefixes));
        assert!(!within_prefixes("src/App.tsx", &prefixes));
    }

    #[test]
    fn creation_is_refused_because_the_path_was_never_served() {
        let allowed = set(&["src/components/Button.tsx"]);
        let prefixes = vec!["src/components".to_string()];
        assert_eq!(
            reject_reason("src/components/Button.tsx", &allowed, Some(&prefixes), 10),
            None
        );
        // A brand-new file inside the scope is still refused: creation is
        // disabled in v1 and falls out of the serve allow-set rule.
        assert!(
            reject_reason("src/components/New.tsx", &allowed, Some(&prefixes), 10).is_some()
        );
    }

    #[test]
    fn unresolved_scope_denies_everything() {
        let allowed = set(&["src/components/Button.tsx"]);
        assert!(reject_reason("src/components/Button.tsx", &allowed, None, 10).is_some());
    }

    #[test]
    fn traversal_and_absolute_are_refused() {
        let allowed = set(&["src/components/Button.tsx"]);
        let prefixes = vec!["src".to_string()];
        for p in ["../../../etc/passwd", "/etc/passwd", "src/../../x.tsx"] {
            assert!(
                reject_reason(p, &allowed, Some(&prefixes), 10).is_some(),
                "expected refusal: {p}"
            );
        }
    }

    #[test]
    fn oversized_files_and_plans_are_refused() {
        let allowed = set(&["src/a.tsx"]);
        let prefixes = vec!["src".to_string()];
        assert!(
            reject_reason("src/a.tsx", &allowed, Some(&prefixes), MAX_APPLY_FILE_BYTES + 1)
                .is_some()
        );
        let big: Vec<PlannedFile> = (0..MAX_APPLY_FILES + 1)
            .map(|i| PlannedFile {
                rel: format!("src/f{i}.tsx"),
                sha256_before: String::new(),
                sha256_after: String::new(),
                bytes: 1,
                create: false,
            })
            .collect();
        assert!(!vet_plan(&big, &allowed, Some(&prefixes)).is_empty());
    }

    #[test]
    fn preconditions_detect_drift_and_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.tsx"), b"original").unwrap();

        let good = vec![PlannedFile {
            rel: "src/a.tsx".into(),
            sha256_before: sha256_hex(b"original"),
            sha256_after: sha256_hex(b"edited"),
            bytes: 6,
            create: false,
        }];
        assert!(check_preconditions(root, &good).unwrap().is_empty());

        // Someone edited it since the worker read it.
        fs::write(root.join("src/a.tsx"), b"changed underneath").unwrap();
        assert_eq!(check_preconditions(root, &good).unwrap(), vec!["src/a.tsx"]);

        // Or removed it entirely.
        fs::remove_file(root.join("src/a.tsx")).unwrap();
        assert_eq!(check_preconditions(root, &good).unwrap(), vec!["src/a.tsx"]);
    }

    #[test]
    fn commit_writes_backs_up_and_journals() {
        let repo = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir().unwrap();
        let root = repo.path();
        fs::create_dir_all(root.join("src/components")).unwrap();
        fs::write(root.join("src/components/Button.tsx"), b"before").unwrap();
        fs::create_dir_all(staging.path().join("src/components")).unwrap();
        fs::write(staging.path().join("src/components/Button.tsx"), b"after").unwrap();

        let plan = vec![PlannedFile {
            rel: "src/components/Button.tsx".into(),
            sha256_before: sha256_hex(b"before"),
            sha256_after: sha256_hex(b"after"),
            bytes: 5,
            create: false,
        }];

        let (written, journal) =
            commit_staged(root, "run_commit_test", &plan, staging.path(), 1_700_000_000_000)
                .expect("commit");

        // The working tree actually changed…
        assert_eq!(written, vec!["src/components/Button.tsx".to_string()]);
        assert_eq!(
            fs::read(root.join("src/components/Button.tsx")).unwrap(),
            b"after"
        );

        // …the original is recoverable…
        let backup = apply_state_dir("apply-backups", "run_commit_test")
            .unwrap()
            .join("src/components/Button.tsx");
        assert_eq!(fs::read(&backup).unwrap(), b"before");

        // …and the journal records what happened, so a crash mid-pass is
        // diagnosable rather than mysterious.
        let j: ApplyJournal =
            serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
        assert_eq!(j.entries.len(), 1);
        assert!(j.entries[0].applied);

        // Clean up the state-dir artifacts this test created.
        let _ = fs::remove_dir_all(apply_state_dir("apply-backups", "run_commit_test").unwrap());
        let _ = fs::remove_file(journal_path("run_commit_test").unwrap());
    }

    #[test]
    fn symlinked_targets_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let outside = dir.path().join("outside.txt");
        fs::write(&outside, b"secret").unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, root.join("src/link.tsx")).unwrap();
        #[cfg(unix)]
        assert!(resolve_write_target(root, "src/link.tsx").is_err());

        fs::write(root.join("src/real.tsx"), b"x").unwrap();
        assert!(resolve_write_target(root, "src/real.tsx").is_ok());
    }

    fn new_image(rel: &str, bytes: &[u8]) -> PlannedFile {
        PlannedFile {
            rel: rel.into(),
            sha256_before: String::new(),
            sha256_after: sha256_hex(bytes),
            bytes: bytes.len(),
            create: true,
        }
    }

    #[test]
    fn a_new_file_must_be_an_image_in_one_plain_folder() {
        let allowed = set(&["src/components/Button.tsx"]);
        let prefixes = vec!["src/components".to_string()];
        // Outside the serve set and the source tree, but an image: accepted.
        let ok = vec![new_image("public/images/logo-abc.png", b"png"), new_image("public/images/b.jpg", b"j")];
        assert!(vet_plan(&ok, &allowed, Some(&prefixes)).is_empty());

        for rel in [
            "public/images/run.sh",
            "public/images/Button.tsx",
            "public/images/logo.svg",
            ".git/hooks/x.png",
            ".github/x.png",
            "../outside.png",
            "/etc/x.png",
            "public/./images/x.png",
        ] {
            let plan = vec![new_image(rel, b"x")];
            assert!(!vet_plan(&plan, &allowed, Some(&prefixes)).is_empty(), "expected refusal: {rel}");
        }

        let two_folders = vec![new_image("public/a.png", b"a"), new_image("assets/b.png", b"b")];
        assert!(!vet_plan(&two_folders, &allowed, Some(&prefixes)).is_empty());
    }

    #[test]
    fn a_handoff_may_add_code_but_keeps_every_other_rule() {
        let copied = set(&["src/App.tsx", "vite.config.ts"]);
        let plan = vec![
            PlannedFile { create: true, ..new_image("src/screens/Checkout.tsx", b"x") },
            new_image("public/images/hero.png", b"png"),
            PlannedFile { create: false, ..new_image("src/App.tsx", b"x") },
        ];
        assert!(vet_handoff_plan(&plan, &copied, ApplyLimits::HANDOFF).is_empty());

        for (rel, create) in [
            ("vite.config.ts", false),
            ("src/Unknown.tsx", false),
            (".github/workflows/x.yml", true),
            ("scripts/run.sh", true),
            ("../outside.tsx", true),
            ("/etc/x.tsx", true),
            ("node_modules/x/index.js", true),
            (".env.local", true),
        ] {
            let plan = vec![PlannedFile { create, ..new_image(rel, b"x") }];
            assert!(!vet_handoff_plan(&plan, &copied, ApplyLimits::HANDOFF).is_empty(), "expected refusal: {rel}");
        }

        let big = PlannedFile { create: true, ..new_image("src/Big.tsx", &[0u8; 11 * 1024 * 1024]) };
        assert!(!vet_handoff_plan(&[big], &copied, ApplyLimits::HANDOFF).is_empty());
    }

    #[test]
    fn a_new_file_that_already_exists_counts_as_drift() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let plan = vec![new_image("public/images/a.png", b"a")];
        assert!(check_preconditions(root, &plan).unwrap().is_empty());
        fs::create_dir_all(root.join("public/images")).unwrap();
        fs::write(root.join("public/images/a.png"), b"other").unwrap();
        assert_eq!(check_preconditions(root, &plan).unwrap(), vec!["public/images/a.png"]);
    }

    #[test]
    fn a_new_file_is_never_written_through_a_link() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("public")).unwrap();
            assert!(resolve_create_target(&root, "public/a.png").is_err());
            fs::create_dir_all(root.join("assets")).unwrap();
            std::os::unix::fs::symlink(outside.join("x.png"), root.join("assets/x.png")).unwrap();
            assert!(resolve_create_target(&root, "assets/x.png").is_err());
        }
        let made = resolve_create_target(&root, "static/img/a.png").unwrap();
        assert!(made.parent().unwrap().is_dir());
        assert!(fs::read_dir(&outside).unwrap().next().is_none(), "nothing was made outside the folder");
    }

    #[cfg(unix)]
    #[test]
    fn a_staged_body_swapped_for_a_link_or_changed_is_not_written() {
        let repo = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = repo.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.tsx"), b"before").unwrap();
        fs::create_dir_all(staging.path().join("src")).unwrap();
        let plan = vec![PlannedFile {
            rel: "src/a.tsx".into(),
            sha256_before: sha256_hex(b"before"),
            sha256_after: sha256_hex(b"after"),
            bytes: 5,
            create: false,
        }];

        // A link to a file with the approved bytes.
        fs::write(outside.path().join("a.tsx"), b"after").unwrap();
        std::os::unix::fs::symlink(outside.path().join("a.tsx"), staging.path().join("src/a.tsx")).unwrap();
        assert!(commit_staged(root, "run_swap_test", &plan, staging.path(), 1).is_err());
        assert_eq!(fs::read(root.join("src/a.tsx")).unwrap(), b"before");

        // A hard link with the approved bytes.
        fs::remove_file(staging.path().join("src/a.tsx")).unwrap();
        fs::hard_link(outside.path().join("a.tsx"), staging.path().join("src/a.tsx")).unwrap();
        assert!(commit_staged(root, "run_swap_test", &plan, staging.path(), 2).is_err());
        assert_eq!(fs::read(root.join("src/a.tsx")).unwrap(), b"before");

        // A plain file whose bytes changed after approval.
        fs::remove_file(staging.path().join("src/a.tsx")).unwrap();
        fs::write(staging.path().join("src/a.tsx"), b"other").unwrap();
        assert!(commit_staged(root, "run_swap_test", &plan, staging.path(), 3).is_err());
        assert_eq!(fs::read(root.join("src/a.tsx")).unwrap(), b"before");

        // Bytes handed over directly must match the plan too.
        assert!(commit_bytes(root, "run_swap_test", &plan, &[b"other".to_vec()], 4).is_err());
        assert_eq!(fs::read(root.join("src/a.tsx")).unwrap(), b"before");

        // The approved bytes are written, and the staged file stays where it is.
        fs::write(staging.path().join("src/a.tsx"), b"after").unwrap();
        commit_staged(root, "run_swap_test", &plan, staging.path(), 5).unwrap();
        assert_eq!(fs::read(root.join("src/a.tsx")).unwrap(), b"after");
        assert!(staging.path().join("src/a.tsx").is_file());

        let _ = fs::remove_dir_all(apply_state_dir("apply-backups", "run_swap_test").unwrap());
        let _ = fs::remove_file(journal_path("run_swap_test").unwrap());
    }

    #[test]
    fn commit_creates_a_new_image_with_no_backup() {
        let repo = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir().unwrap();
        fs::create_dir_all(staging.path().join("public/images")).unwrap();
        fs::write(staging.path().join("public/images/a.png"), b"png").unwrap();
        let plan = vec![new_image("public/images/a.png", b"png")];
        let (written, journal) =
            commit_staged(repo.path(), "run_create_test", &plan, staging.path(), 1).expect("commit");
        assert_eq!(written, vec!["public/images/a.png".to_string()]);
        assert_eq!(fs::read(repo.path().join("public/images/a.png")).unwrap(), b"png");
        let j: ApplyJournal = serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
        assert!(j.entries[0].created && j.entries[0].applied);

        // A second commit of the same plan refuses to overwrite it.
        assert!(commit_staged(repo.path(), "run_create_test", &plan, staging.path(), 2).is_err());

        let _ = fs::remove_dir_all(apply_state_dir("apply-backups", "run_create_test").unwrap());
        let _ = fs::remove_file(journal_path("run_create_test").unwrap());
    }

    #[test]
    fn derive_ds_source_tree_supports_entry_source_and_aliases() {
        let repo = tempfile::tempdir().unwrap();
        fs::create_dir_all(repo.path().join("src/components/ui")).unwrap();
        fs::create_dir_all(repo.path().join("src/theme")).unwrap();
        fs::write(
            repo.path().join("statecraft.yaml"),
            "source:\n  live: true\nbuild:\n  framework: react\n  entrySource: |\n    export { StatusPill } from './src/components/ui/status-pill';\n    export { default as CopyTextButton } from '@/theme/docmost-notification';\n    export { Button } from '@mantine/core';\naliases:\n  - name: \"@\"\n    path: ./src\n",
        )
        .unwrap();
        assert_eq!(derive_ds_source_tree(repo.path()), Some(vec!["src".to_string()]));
    }
}
