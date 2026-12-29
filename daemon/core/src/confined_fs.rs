//! Reading and writing files under a root folder without following links.
//!
//! A coding agent can create symbolic links inside its copy of the user's
//! folder. Statecraft code that runs outside the agent's sandbox must not
//! follow them, or a link could send a read or a write anywhere on the
//! computer. Each function here:
//!
//! - opens the root folder, then each folder on the path in turn, with
//!   `O_NOFOLLOW`, so a link at any part of the path makes it fail;
//! - checks that the real path of the folder it opened is inside the root;
//! - opens the file itself with `O_NOFOLLOW`.
//!
//! A write goes to a new temporary file with a random name, created with
//! `O_CREAT | O_EXCL | O_NOFOLLOW` in the target's folder. It is then renamed
//! over the target in the same folder, through the folder handle that was
//! already checked. A rename never follows a link at the target name, so a
//! link planted there is replaced rather than written through.

use std::ffi::OsStr;
#[cfg(unix)]
use std::fs::{self, File};
use std::io::{Read, Write};
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path};
#[cfg(unix)]
use std::path::PathBuf;

use anyhow::{anyhow, bail, Context, Result};
#[cfg(unix)]
use nix::errno::Errno;
#[cfg(unix)]
use nix::fcntl::{openat, renameat, AtFlags, OFlag};
#[cfg(unix)]
use nix::sys::stat::{fstatat, mkdirat, FileStat, Mode, SFlag};
#[cfg(unix)]
use nix::unistd::{linkat, unlinkat, UnlinkatFlags};

/// What a write expects to find at the target name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Target {
    /// Nothing may have the name yet. The file is created without replacing
    /// anything, even something that takes the name during the write.
    New,
    /// A regular file must have the name. It is replaced, and keeps its
    /// permission bits.
    Replace,
    /// Create the file, or replace a regular file that has the name.
    Either,
}

/// Reject Windows-unsafe path components: NTFS Alternate Data Streams (`:`),
/// reserved DOS device names (`CON`, `NUL`, `AUX`, `PRN`, `COM1`..`COM9`,
/// `LPT1`..`LPT9`, with or without an extension), and trailing dots/spaces.
#[cfg(any(windows, test))]
fn reject_windows_unsafe_component(name: &str, rel: &str) -> Result<()> {
    if name.contains(':') {
        bail!("`{rel}` contains an alternate data stream separator `:`");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        bail!("`{rel}` has a trailing dot or space");
    }
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    if is_reserved {
        bail!("`{rel}` uses a reserved Windows device name");
    }
    Ok(())
}

/// The folders and file name of a plain relative path. Refuses an empty
/// path, an absolute path and any `.` or `..` part.
fn split(rel: &str) -> Result<(Vec<&OsStr>, &OsStr)> {
    let mut parts = Vec::new();
    for c in Path::new(rel).components() {
        match c {
            Component::Normal(name) => {
                #[cfg(windows)]
                if let Some(s) = name.to_str() {
                    reject_windows_unsafe_component(s, rel)?;
                } else {
                    bail!("`{rel}` is not valid UTF-8");
                }
                parts.push(name);
            }
            _ => bail!("`{rel}` is not a plain path inside the folder"),
        }
    }
    let file = parts.pop().ok_or_else(|| anyhow!("the path is empty"))?;
    Ok((parts, file))
}

#[cfg(unix)]
/// Open the folder `name` inside `dir`, refusing a link. With `create`,
/// make the folder first when it does not exist.
fn open_dir_at(dir: &File, name: &OsStr, create: bool, rel: &str) -> Result<File> {
    let flags = OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let mut made = false;
    loop {
        match openat(dir, name, flags, Mode::empty()) {
            Ok(fd) => return Ok(File::from(fd)),
            Err(Errno::ENOENT) if create && !made => {
                match mkdirat(dir, name, Mode::from_bits_truncate(0o755)) {
                    Ok(()) | Err(Errno::EEXIST) => made = true,
                    Err(e) => return Err(anyhow!("`{rel}`: could not create a folder: {e}")),
                }
            }
            Err(Errno::ELOOP) | Err(Errno::ENOTDIR) | Err(Errno::EMLINK) => {
                bail!("`{rel}` goes through a link or a file where a folder should be")
            }
            Err(e) => return Err(anyhow!("`{rel}`: could not open a folder: {e}")),
        }
    }
}

#[cfg(unix)]
/// The real path of an open folder.
fn real_path_of(dir: &File, fallback: &Path) -> Result<PathBuf> {
    #[cfg(target_vendor = "apple")]
    {
        let _ = fallback;
        let mut path = PathBuf::new();
        nix::fcntl::fcntl(dir, nix::fcntl::FcntlArg::F_GETPATH(&mut path))
            .context("reading the folder's real path")?;
        Ok(path)
    }
    #[cfg(target_os = "linux")]
    {
        let _ = fallback;
        fs::read_link(format!("/proc/self/fd/{}", dir.as_raw_fd())).context("reading the folder's real path")
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
    {
        let _ = dir;
        fs::canonicalize(fallback).context("reading the folder's real path")
    }
}

#[cfg(unix)]
/// Open the folder that holds `rel` under `root`. Every folder on the way is
/// opened without following links, and the real path of the folder opened
/// last must be inside the root.
fn open_parent(root: &Path, dirs: &[&OsStr], create: bool, rel: &str) -> Result<File> {
    let root = fs::canonicalize(root).with_context(|| format!("resolving {}", root.display()))?;
    let mut dir = File::open(&root).with_context(|| format!("opening {}", root.display()))?;
    if !dir.metadata()?.is_dir() {
        bail!("{} is not a folder", root.display());
    }
    let mut path = root.clone();
    for name in dirs {
        dir = open_dir_at(&dir, name, create, rel)?;
        path.push(name);
    }
    let real = real_path_of(&dir, &path)?;
    if !real.starts_with(&root) {
        bail!("`{rel}` leads outside {}", root.display());
    }
    Ok(dir)
}

#[cfg(unix)]
fn kind(stat: &FileStat) -> SFlag {
    SFlag::from_bits_truncate(stat.st_mode as _) & SFlag::S_IFMT
}

#[cfg(unix)]
/// What has the name `name` in `dir`, without following a link.
fn stat_at(dir: &File, name: &OsStr) -> Result<Option<FileStat>> {
    match fstatat(dir, name, AtFlags::AT_SYMLINK_NOFOLLOW) {
        Ok(st) => Ok(Some(st)),
        Err(Errno::ENOENT) => Ok(None),
        Err(e) => Err(anyhow!("{e}")),
    }
}

/// Read the regular file at `rel` under `root`. Refuses a link at any part
/// of the path, a file that is not a regular file, a file with more than one
/// hard link, and a file larger than `max_bytes`.
#[cfg(unix)]
pub fn read_regular_file(root: &Path, rel: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let (dirs, name) = split(rel)?;
    let dir = open_parent(root, &dirs, false, rel)?;
    let flags = OFlag::O_RDONLY | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC | OFlag::O_NONBLOCK;
    let fd = match openat(&dir, name, flags, Mode::empty()) {
        Ok(fd) => fd,
        Err(Errno::ELOOP) | Err(Errno::EMLINK) => bail!("`{rel}` is a link"),
        Err(e) => bail!("`{rel}`: could not open: {e}"),
    };
    let mut file = File::from(fd);
    let meta = file.metadata().with_context(|| format!("`{rel}`: could not read its details"))?;
    if !meta.is_file() {
        bail!("`{rel}` is not a regular file");
    }
    if meta.nlink() > 1 {
        bail!("`{rel}` has more than one hard link");
    }
    if meta.len() > max_bytes as u64 {
        bail!("`{rel}` is larger than {max_bytes} bytes");
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&mut file)
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .with_context(|| format!("reading `{rel}`"))?;
    if bytes.len() > max_bytes {
        bail!("`{rel}` is larger than {max_bytes} bytes");
    }
    Ok(bytes)
}

#[cfg(windows)]
fn open_parent_cap(root: &Path, dirs: &[&OsStr], create: bool, rel: &str) -> Result<cap_std::fs::Dir> {
    let mut dir = cap_std::fs::Dir::open_ambient_dir(root, cap_std::ambient_authority())
        .with_context(|| format!("opening {}", root.display()))?;
    for name in dirs {
        // Reject any existing symlink/junction before descending.
        if let Ok(meta) = dir.symlink_metadata(name) {
            if meta.is_symlink() || !meta.is_dir() {
                bail!("`{rel}` goes through a link or a file where a folder should be");
            }
        } else if create {
            match dir.create_dir(name) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => bail!("`{rel}`: could not create a folder: {e}"),
            }
        }
        dir = dir
            .open_dir(name)
            .map_err(|e| anyhow!("`{rel}`: could not open a folder: {e}"))?;
    }
    Ok(dir)
}

#[cfg(windows)]
fn number_of_links(file: &std::fs::File) -> std::io::Result<u32> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };

    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle() as _, &mut info) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(info.nNumberOfLinks)
}

/// Read the regular file at `rel` under `root` on Windows using handle-anchored
/// `cap-std` directory handles (refusing symlinks and NTFS junctions at every
/// component), checking `nNumberOfLinks == 1`, and enforcing `max_bytes`.
#[cfg(windows)]
pub fn read_regular_file(root: &Path, rel: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let (dirs, name) = split(rel)?;
    let dir = open_parent_cap(root, &dirs, false, rel)?;
    if let Ok(meta) = dir.symlink_metadata(name) {
        if meta.is_symlink() {
            bail!("`{rel}` is a link");
        }
        if !meta.is_file() {
            bail!("`{rel}` is not a regular file");
        }
    }
    let cap_file = dir.open(name).map_err(|e| anyhow!("`{rel}`: could not open: {e}"))?;
    let mut file = cap_file.into_std();
    let meta = file.metadata().with_context(|| format!("`{rel}`: could not read its details"))?;
    if !meta.is_file() {
        bail!("`{rel}` is not a regular file");
    }
    if number_of_links(&file).with_context(|| format!("`{rel}`: reading link count"))? > 1 {
        bail!("`{rel}` has more than one hard link");
    }
    if meta.len() > max_bytes as u64 {
        bail!("`{rel}` is larger than {max_bytes} bytes");
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    (&mut file)
        .take((max_bytes as u64).saturating_add(1))
        .read_to_end(&mut bytes)
        .with_context(|| format!("reading `{rel}`"))?;
    if bytes.len() > max_bytes {
        bail!("`{rel}` is larger than {max_bytes} bytes");
    }
    Ok(bytes)
}

/// Write `bytes` to `rel` under `root`, as the module header describes.
/// With `create_dirs`, missing folders on the path are made. Refuses a link
/// or a folder at the target name, and a link at any folder on the path.
pub fn write_file(root: &Path, rel: &str, bytes: &[u8], target: Target, create_dirs: bool) -> Result<()> {
    let (_, name) = split(rel)?;
    write_file_via(root, rel, bytes, target, create_dirs, &temp_name(name))
}

#[cfg(unix)]
/// As [`write_file`], with the temporary file's name as a parameter, so
/// tests can plant a link at it.
fn write_file_via(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    target: Target,
    create_dirs: bool,
    tmp_name: &str,
) -> Result<()> {
    let (dirs, name) = split(rel)?;
    let dir = open_parent(root, &dirs, create_dirs, rel)?;
    let mode = match (stat_at(&dir, name)?, target) {
        (Some(st), _) if kind(&st) == SFlag::S_IFLNK => bail!("`{rel}` is a link"),
        (Some(st), _) if kind(&st) != SFlag::S_IFREG => bail!("`{rel}` is not a regular file"),
        (Some(_), Target::New) => bail!("`{rel}` already exists"),
        (Some(st), _) => Mode::from_bits_truncate((st.st_mode as u32 & 0o7777) as _),
        (None, Target::Replace) => bail!("`{rel}` no longer exists"),
        (None, _) => Mode::from_bits_truncate(0o644),
    };

    let tmp = OsStr::from_bytes(tmp_name.as_bytes());
    let flags = OFlag::O_WRONLY | OFlag::O_CREAT | OFlag::O_EXCL | OFlag::O_NOFOLLOW | OFlag::O_CLOEXEC;
    let fd = openat(&dir, tmp, flags, mode)
        .map_err(|e| anyhow!("`{rel}`: could not create a temporary file: {e}"))?;
    let mut file = File::from(fd);
    let remove_tmp = || {
        let _ = unlinkat(&dir, tmp, UnlinkatFlags::NoRemoveDir);
    };
    let written = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        // The umask may have cleared bits the old file had.
        nix::sys::stat::fchmod(&file, mode).map_err(std::io::Error::from)?;
        file.sync_all()
    })();
    drop(file);
    if let Err(e) = written {
        remove_tmp();
        bail!("writing `{rel}`: {e}");
    }

    let placed = match target {
        // A hard link fails if anything has taken the name, so nothing is
        // replaced.
        Target::New => linkat(&dir, tmp, &dir, name, AtFlags::empty()),
        Target::Replace | Target::Either => {
            // Check again just before the rename. A link that appears after
            // this is replaced by the rename, never written through.
            match stat_at(&dir, name) {
                Ok(Some(st)) if kind(&st) != SFlag::S_IFREG => {
                    remove_tmp();
                    bail!("`{rel}` is not a regular file");
                }
                Ok(None) if target == Target::Replace => {
                    remove_tmp();
                    bail!("`{rel}` no longer exists");
                }
                Err(e) => {
                    remove_tmp();
                    return Err(e.context(format!("`{rel}`")));
                }
                _ => {}
            }
            renameat(&dir, tmp, &dir, name)
        }
    };
    match placed {
        Ok(()) => {
            if target == Target::New {
                remove_tmp();
            }
            Ok(())
        }
        Err(Errno::EEXIST) => {
            remove_tmp();
            bail!("`{rel}` already exists")
        }
        Err(e) => {
            remove_tmp();
            bail!("writing `{rel}`: {e}")
        }
    }
}

#[cfg(windows)]
fn write_file_via(
    root: &Path,
    rel: &str,
    bytes: &[u8],
    target: Target,
    create_dirs: bool,
    tmp_name: &str,
) -> Result<()> {
    let (dirs, name) = split(rel)?;
    let dir = open_parent_cap(root, &dirs, create_dirs, rel)?;
    match (dir.symlink_metadata(name), target) {
        (Ok(meta), _) if meta.is_symlink() => bail!("`{rel}` is a link"),
        (Ok(meta), _) if !meta.is_file() => bail!("`{rel}` is not a regular file"),
        (Ok(_), Target::New) => bail!("`{rel}` already exists"),
        (Err(e), Target::Replace) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!("`{rel}` no longer exists")
        }
        (Err(e), _) if e.kind() != std::io::ErrorKind::NotFound => {
            bail!("`{rel}`: {e}")
        }
        _ => {}
    }

    let mut opts = cap_std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    let mut file = dir
        .open_with(tmp_name, &opts)
        .map_err(|e| anyhow!("`{rel}`: could not create a temporary file: {e}"))?;
    let remove_tmp = || {
        let _ = dir.remove_file(tmp_name);
    };
    let written = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()
    })();
    drop(file);
    if let Err(e) = written {
        remove_tmp();
        bail!("writing `{rel}`: {e}");
    }

    let placed = match target {
        // Hard-linking into the target name fails atomically if anything took
        // the name in the meantime, preserving Target::New semantics.
        Target::New => dir.hard_link(tmp_name, &dir, name),
        Target::Replace | Target::Either => {
            match dir.symlink_metadata(name) {
                Ok(meta) if meta.is_symlink() || !meta.is_file() => {
                    remove_tmp();
                    bail!("`{rel}` is not a regular file");
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && target == Target::Replace => {
                    remove_tmp();
                    bail!("`{rel}` no longer exists");
                }
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                    remove_tmp();
                    bail!("`{rel}`: {e}");
                }
                _ => {}
            }
            // Brief retry for transient ERROR_SHARING_VIOLATION (32) or
            // PermissionDenied from Defender/editors holding handles.
            let mut last_err = None;
            let mut ok = false;
            for attempt in 0..5 {
                match dir.rename(tmp_name, &dir, name) {
                    Ok(()) => {
                        ok = true;
                        break;
                    }
                    Err(e)
                        if attempt < 4
                            && (e.raw_os_error() == Some(32)
                                || e.kind() == std::io::ErrorKind::PermissionDenied) =>
                    {
                        last_err = Some(e);
                        std::thread::sleep(std::time::Duration::from_millis(20 * (attempt + 1)));
                    }
                    Err(e) => {
                        last_err = Some(e);
                        break;
                    }
                }
            }
            if ok {
                Ok(())
            } else {
                Err(last_err.unwrap_or_else(|| std::io::Error::other("rename failed")))
            }
        }
    };
    match placed {
        Ok(()) => {
            if target == Target::New {
                remove_tmp();
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            remove_tmp();
            bail!("`{rel}` already exists")
        }
        Err(e) => {
            remove_tmp();
            bail!("writing `{rel}`: {e}")
        }
    }
}

/// A temporary name beside `name` that nothing can guess in advance.
fn temp_name(name: &OsStr) -> String {
    let base: String = name.to_string_lossy().chars().take(64).collect();
    format!(".{base}.{}.statecraft-tmp", uuid::Uuid::new_v4().simple())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    fn root() -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(tmp.path()).unwrap();
        (tmp, root)
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut out: Vec<String> =
            fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        out.sort();
        out
    }

    #[test]
    fn writes_creates_folders_and_replaces() {
        let (_t, root) = root();
        write_file(&root, "a/b/c.txt", b"one", Target::Either, true).unwrap();
        assert_eq!(fs::read(root.join("a/b/c.txt")).unwrap(), b"one");
        write_file(&root, "a/b/c.txt", b"two", Target::Replace, false).unwrap();
        assert_eq!(fs::read(root.join("a/b/c.txt")).unwrap(), b"two");
        assert!(write_file(&root, "a/b/c.txt", b"x", Target::New, false).is_err());
        assert!(write_file(&root, "a/b/d.txt", b"x", Target::Replace, false).is_err());
        // No temporary file is left behind.
        assert_eq!(names_in(&root.join("a/b")), vec!["c.txt"]);
    }

    #[test]
    fn windows_unsafe_components_are_rejected() {
        for bad in ["foo:ads", "CON", "CON .txt", "nul.txt", "aux.js", "COM1", "lpt9.png", "trailing.", "trailing "] {
            assert!(reject_windows_unsafe_component(bad, bad).is_err(), "{bad} should be rejected");
        }
        for ok in ["App.tsx", "console.ts", "nullish.js", "a.b.c"] {
            assert!(reject_windows_unsafe_component(ok, ok).is_ok(), "{ok} should be allowed");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_replaced_file_keeps_its_permission_bits() {
        use std::os::unix::fs::PermissionsExt;
        let (_t, root) = root();
        fs::write(root.join("run.js"), b"old").unwrap();
        fs::set_permissions(root.join("run.js"), fs::Permissions::from_mode(0o600)).unwrap();
        write_file(&root, "run.js", b"new", Target::Replace, false).unwrap();
        assert_eq!(fs::metadata(root.join("run.js")).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_target_is_refused_and_not_followed() {
        let (_t, root) = root();
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("victim.txt");
        fs::write(&victim, b"keep").unwrap();
        symlink(&victim, root.join("a.txt")).unwrap();
        for target in [Target::New, Target::Replace, Target::Either] {
            assert!(write_file(&root, "a.txt", b"bad", target, false).is_err());
        }
        assert_eq!(fs::read(&victim).unwrap(), b"keep");
        assert!(fs::symlink_metadata(root.join("a.txt")).unwrap().file_type().is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_parent_folder_is_refused() {
        let (_t, root) = root();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), root.join("linked")).unwrap();
        assert!(write_file(&root, "linked/a.txt", b"bad", Target::Either, true).is_err());
        assert!(write_file(&root, "linked/deeper/a.txt", b"bad", Target::Either, true).is_err());
        assert!(names_in(outside.path()).is_empty());
        fs::write(outside.path().join("b.txt"), b"keep").unwrap();
        assert!(read_regular_file(&root, "linked/b.txt", 100).is_err());
    }

    #[test]
    fn reading_refuses_links_hard_links_and_folders() {
        let (_t, root) = root();
        fs::write(root.join("ok.txt"), b"fine").unwrap();
        assert_eq!(read_regular_file(&root, "ok.txt", 100).unwrap(), b"fine");
        assert!(read_regular_file(&root, "ok.txt", 2).is_err());
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            fs::write(outside.path().join("secret"), b"s").unwrap();
            symlink(outside.path().join("secret"), root.join("link.txt")).unwrap();
            assert!(read_regular_file(&root, "link.txt", 100).is_err());
        }
        fs::hard_link(root.join("ok.txt"), root.join("hard.txt")).unwrap();
        assert!(read_regular_file(&root, "hard.txt", 100).is_err());
        fs::create_dir(root.join("dir")).unwrap();
        assert!(read_regular_file(&root, "dir", 100).is_err());
        assert!(read_regular_file(&root, "../x", 100).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_at_the_temporary_name_is_not_followed() {
        let (_t, root) = root();
        let outside = tempfile::tempdir().unwrap();
        let victim = outside.path().join("victim.txt");
        fs::write(&victim, b"keep").unwrap();
        fs::create_dir(root.join("img")).unwrap();
        let tmp = ".a.png.statecraft-tmp";
        symlink(&victim, root.join("img").join(tmp)).unwrap();
        assert!(write_file_via(&root, "img/a.png", b"bad", Target::Either, true, tmp).is_err());
        assert_eq!(fs::read(&victim).unwrap(), b"keep");
        // The planted link is left alone, and the target was not written.
        assert!(fs::symlink_metadata(root.join("img").join(tmp)).unwrap().file_type().is_symlink());
        assert!(fs::symlink_metadata(root.join("img/a.png")).is_err());
        // With a random name, the write goes ahead and still leaves the
        // file outside alone.
        write_file(&root, "img/a.png", b"png", Target::Either, true).unwrap();
        assert_eq!(fs::read(root.join("img/a.png")).unwrap(), b"png");
        assert_eq!(fs::read(&victim).unwrap(), b"keep");
    }

    #[test]
    fn the_temporary_name_is_new_each_time() {
        let a = temp_name(OsStr::new("hero.png"));
        let b = temp_name(OsStr::new("hero.png"));
        assert_ne!(a, b);
        assert!(a.starts_with(".hero.png.") && a.ends_with(".statecraft-tmp"));
    }
}
