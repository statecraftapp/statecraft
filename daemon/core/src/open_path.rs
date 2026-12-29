//! Shared path confinement, synced-state file resolution, and local IDE opening.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::project_files::FrameFile;

/// Result of [`check_open_path`]: a canonical path confirmed to reside within
/// Statecraft's configured sync folder or a registered local repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckedOpenPath {
    pub path: PathBuf,
    pub is_dir: bool,
}

/// Canonicalize `raw` and verify it sits inside the configured sync folder, a
/// registered live design-system repository, or a bound folder source.
pub fn check_open_path(raw: &Path) -> Result<CheckedOpenPath> {
    let canon = dunce::canonicalize(raw)
        .with_context(|| format!("path does not exist: {}", raw.display()))?;

    let mut allowed_roots: Vec<PathBuf> = Vec::new();
    if let Some(sync) = crate::settings::load_sync_folder() {
        if let Ok(c) = dunce::canonicalize(&sync) {
            allowed_roots.push(c);
        }
    }
    if let Ok(live_entries) = crate::live_source::registry::read() {
        for e in live_entries {
            if let Ok(c) = dunce::canonicalize(&e.repo_root) {
                allowed_roots.push(c);
            }
        }
    }
    if let Ok(folder_entries) = crate::folder_sources::read() {
        for e in folder_entries {
            if let Ok(c) = dunce::canonicalize(&e.root) {
                allowed_roots.push(c);
            }
        }
    }

    let permitted = allowed_roots.iter().any(|root| canon.starts_with(root));
    if !permitted {
        bail!("Path is outside Statecraft's configured sync folder and registered repositories.");
    }

    Ok(CheckedOpenPath {
        is_dir: canon.is_dir(),
        path: canon,
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SyncStateFrames {
    frames: BTreeMap<String, FrameFile>,
}

impl Default for SyncStateFrames {
    fn default() -> Self {
        Self {
            frames: BTreeMap::new(),
        }
    }
}

/// Resolve the synced on-disk state file for `(project_id, state_id)` under
/// the user's configured sync folder, or `None` when not synced/present.
pub fn resolve_synced_state_file(project_id: &str, state_id: &str) -> Option<PathBuf> {
    let sync_root = crate::settings::load_sync_folder()?;
    resolve_synced_state_file_in(&sync_root, project_id, state_id)
}

/// Resolve `(project_id, state_id)` inside a specific `sync_root`.
pub fn resolve_synced_state_file_in(
    sync_root: &Path,
    project_id: &str,
    state_id: &str,
) -> Option<PathBuf> {
    if project_id.trim().is_empty() || state_id.trim().is_empty() {
        return None;
    }
    let project_folder = crate::folder_links::find_project_folder(sync_root, project_id)?;
    let canon_project = dunce::canonicalize(&project_folder).ok()?;
    let sync_state_path = canon_project.join(".sync-state.json");
    let raw = std::fs::read_to_string(&sync_state_path).ok()?;
    let parsed: SyncStateFrames = serde_json::from_str(&raw).ok()?;
    let frame = parsed.frames.get(state_id)?;
    if frame.removed || frame.removing || frame.file.is_empty() {
        return None;
    }
    // Reject any path separator or traversal component in the filename.
    let mut comps = Path::new(&frame.file).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return None,
    }
    let candidate = canon_project.join("states").join(&frame.file);
    let canon = dunce::canonicalize(&candidate).ok()?;
    if !canon.is_file() || !canon.starts_with(&canon_project) {
        return None;
    }
    Some(canon)
}

/// Closed allow-list of local editors Statecraft can launch directly (never
/// via a shell).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalEditorApp {
    Cursor,
    Vscode,
    Zed,
    Windsurf,
    Default,
}

impl LocalEditorApp {
    pub fn label(self) -> &'static str {
        match self {
            Self::Cursor => "Cursor",
            Self::Vscode => "VS Code",
            Self::Zed => "Zed",
            Self::Windsurf => "Windsurf",
            Self::Default => "Default editor",
        }
    }

    fn cli_binary(self) -> Option<&'static str> {
        match self {
            Self::Cursor => Some("cursor"),
            Self::Vscode => Some("code"),
            Self::Zed => Some("zed"),
            Self::Windsurf => Some("windsurf"),
            Self::Default => None,
        }
    }

    #[cfg(target_os = "macos")]
    fn macos_app_name(self) -> Option<&'static str> {
        match self {
            Self::Cursor => Some("Cursor"),
            Self::Vscode => Some("Visual Studio Code"),
            Self::Zed => Some("Zed"),
            Self::Windsurf => Some("Windsurf"),
            Self::Default => None,
        }
    }

    #[cfg(target_os = "windows")]
    fn windows_local_exe_candidates(self) -> &'static [&'static str] {
        match self {
            Self::Cursor => &["Programs\\cursor\\Cursor.exe"],
            Self::Vscode => &["Programs\\Microsoft VS Code\\Code.exe"],
            Self::Zed => &["Programs\\Zed\\Zed.exe"],
            Self::Windsurf => &["Programs\\Windsurf\\Windsurf.exe"],
            Self::Default => &[],
        }
    }

    #[cfg(target_os = "windows")]
    fn windows_program_files_candidates(self) -> &'static [&'static str] {
        match self {
            Self::Cursor => &["cursor\\Cursor.exe"],
            Self::Vscode => &["Microsoft VS Code\\Code.exe"],
            Self::Zed => &["Zed\\Zed.exe"],
            Self::Windsurf => &["Windsurf\\Windsurf.exe"],
            Self::Default => &[],
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEditor {
    pub id: LocalEditorApp,
    pub label: String,
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(windows)]
    {
        // Only treat `.exe` binaries as directly spawnable without a shell
        // (avoids matching Git Bash's extensionless `bin/code` shell script
        // and avoids `.cmd` quoting hazards).
        path.extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("exe"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        true
    }
}

fn find_on_path(bin: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        #[cfg(windows)]
        let candidate = dir.join(format!("{bin}.exe"));
        #[cfg(not(windows))]
        let candidate = dir.join(bin);
        if is_executable_file(&candidate) {
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn find_windows_editor_exe(editor: LocalEditorApp) -> Option<PathBuf> {
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local_app_data);
        for rel in editor.windows_local_exe_candidates() {
            let candidate = base.join(rel);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    for var in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(pf) = std::env::var_os(var) {
            let base = PathBuf::from(pf);
            for rel in editor.windows_program_files_candidates() {
                let candidate = base.join(rel);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    editor.cli_binary().and_then(find_on_path)
}

#[cfg(target_os = "macos")]
fn has_macos_app(app_name: &str) -> bool {
    let bundle = format!("{app_name}.app");
    if Path::new("/Applications").join(&bundle).exists() {
        return true;
    }
    if let Some(home) = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf()) {
        if home.join("Applications").join(&bundle).exists() {
            return true;
        }
    }
    false
}

/// Detect installed editors from the allow-list on this machine.
pub fn detect_installed_editors() -> Vec<DetectedEditor> {
    let candidates = [
        LocalEditorApp::Cursor,
        LocalEditorApp::Vscode,
        LocalEditorApp::Zed,
        LocalEditorApp::Windsurf,
    ];
    let mut found = Vec::new();
    for app in candidates {
        #[cfg(target_os = "windows")]
        let installed = find_windows_editor_exe(app).is_some();
        #[cfg(not(target_os = "windows"))]
        let installed = app.cli_binary().is_some_and(|b| find_on_path(b).is_some()) || {
            #[cfg(target_os = "macos")]
            {
                app.macos_app_name().is_some_and(has_macos_app)
            }
            #[cfg(not(target_os = "macos"))]
            {
                false
            }
        };
        if installed {
            found.push(DetectedEditor {
                id: app,
                label: app.label().to_string(),
            });
        }
    }
    found
}

/// Open a confined path in an allow-listed local editor without invoking a
/// shell. Always passes `--` before the path when invoking CLI binaries or
/// `open`.
pub fn open_path_in_editor(raw: &Path, editor: LocalEditorApp) -> Result<()> {
    let checked = check_open_path(raw)?;
    let target = checked.path;

    #[cfg(target_os = "windows")]
    {
        if editor != LocalEditorApp::Default {
            let Some(exe) = find_windows_editor_exe(editor) else {
                bail!("{} is not installed.", editor.label());
            };
            Command::new(exe)
                .arg("--")
                .arg(&target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .with_context(|| format!("launching {} for {}", editor.label(), target.display()))?;
            return Ok(());
        }
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = std::ffi::OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let file: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (rc as isize) <= 32 {
            bail!("ShellExecuteW failed with code {}", rc as isize);
        }
        return Ok(());
    }

    #[cfg(not(target_os = "windows"))]
    if let Some(bin) = editor.cli_binary() {
        if let Some(exe) = find_on_path(bin) {
            Command::new(exe)
                .arg("--")
                .arg(&target)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .with_context(|| format!("launching {} for {}", editor.label(), target.display()))?;
            return Ok(());
        }
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/open");
        if let Some(app_name) = editor.macos_app_name() {
            cmd.arg("-a").arg(app_name);
        }
        cmd.arg("--")
            .arg(&target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("opening {} in {}", target.display(), editor.label()))?;
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        if editor != LocalEditorApp::Default {
            bail!("{} is not installed on PATH.", editor.label());
        }
        Command::new("xdg-open")
            .arg(&target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .with_context(|| format!("opening {}", target.display()))?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = target;
        bail!("Opening in {} is not supported on this platform.", editor.label());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn resolve_synced_state_file_handles_valid_removed_removing_and_traversal() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("sync");
        let project = root.join("acme/checkout");
        fs::create_dir_all(project.join("states")).unwrap();
        fs::write(
            project.join("project.json"),
            r#"{"id":"proj_1","name":"Checkout","framework":"react"}"#,
        )
        .unwrap();
        fs::write(project.join("states/cart.tsx"), "export default () => null;\n").unwrap();
        fs::write(project.join("states/removed.tsx"), "export default () => null;\n").unwrap();
        fs::write(project.join("states/removing.tsx"), "export default () => null;\n").unwrap();
        fs::write(
            project.join(".sync-state.json"),
            r#"{
              "frames": {
                "st_cart": { "file": "cart.tsx", "name": "Cart" },
                "st_removed": { "file": "removed.tsx", "name": "Removed", "removed": true },
                "st_removing": { "file": "removing.tsx", "name": "Removing", "removing": true },
                "st_escape": { "file": "../project.json", "name": "Escape" },
                "st_missing": { "file": "does-not-exist.tsx", "name": "Missing" }
              }
            }"#,
        )
        .unwrap();

        let found = resolve_synced_state_file_in(&root, "proj_1", "st_cart").unwrap();
        assert_eq!(found, dunce::canonicalize(project.join("states/cart.tsx")).unwrap());
        assert_eq!(resolve_synced_state_file_in(&root, "proj_1", "st_removed"), None);
        assert_eq!(resolve_synced_state_file_in(&root, "proj_1", "st_removing"), None);
        assert_eq!(resolve_synced_state_file_in(&root, "proj_1", "st_escape"), None);
        assert_eq!(resolve_synced_state_file_in(&root, "proj_1", "st_missing"), None);
        assert_eq!(resolve_synced_state_file_in(&root, "other_proj", "st_cart"), None);
    }

    #[test]
    fn local_editor_app_serde_uses_kebab_case() {
        assert_eq!(
            serde_json::to_string(&LocalEditorApp::Vscode).unwrap(),
            "\"vscode\""
        );
        assert_eq!(
            serde_json::from_str::<LocalEditorApp>("\"cursor\"").unwrap(),
            LocalEditorApp::Cursor
        );
    }
}
