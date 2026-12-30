//! Tracks the process-group leaders of in-flight build subprocesses so the
//! tray can SIGTERM (then SIGKILL) the whole subtree on quit.
//!
//! Why this exists: vite spawns sass-embedded which spawns `dart-sass
//! --embedded`. `tokio::process::Command::output().await` only follows the
//! direct child, so grandchildren can survive an abnormal parent exit and end
//! up reparented to launchd, holding file handles open indefinitely. We saw
//! this in production: two dart-sass processes from a `statecraft import`
//! test held a `node_modules/` folder hostage in the user's bin for 3 days.
//!
//! Fix: spawn each build subprocess in its own process group (`setsid` via
//! the `command-group` crate). On happy-path completion `wait_with_output`
//! reaps the whole group cleanly. On tray quit, we iterate the registry and
//! `killpg(pgid, SIGTERM)` each leader; survivors after a grace window get
//! SIGKILL. This is the standard pattern: CI runners (Buildkite, GitHub
//! Actions), file watchers (watchexec, cargo-watch, bacon), and VS Code's
//! task system all do it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(unix)]
use nix::sys::signal::{killpg, Signal};
#[cfg(unix)]
use nix::unistd::Pid;
#[cfg(unix)]
use tracing::{debug, warn};
#[cfg(not(unix))]
use tracing::debug;

use crate::locks::lock_recover;

/// Windows creation flag `CREATE_NO_WINDOW` (0x08000000): prevents spawning a
/// flashing console window when the GUI tray or background daemon launches
/// child commands (`node.exe`, `statecraft.exe`, `npm.cmd`, `taskkill.exe`).
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Suppress console windows for background child processes on Windows.
/// No-op on Unix.
pub fn configure_no_window(cmd: &mut tokio::process::Command) {
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Suppress console windows for synchronous `std::process::Command` child
/// processes on Windows. No-op on Unix.
pub fn configure_no_window_std(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/// Terminate `pid` and its entire descendant process tree on Windows using
/// `taskkill /PID <pid> /T /F` (with `CREATE_NO_WINDOW`). Best-effort.
#[cfg(windows)]
pub fn terminate_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

/// Block until the current process's parent process exits on Windows.
/// Returns `true` if a parent process was found and waited on, `false` if the
/// parent PID could not be resolved (in which case callers should fall back).
#[cfg(windows)]
pub fn wait_for_parent_exit_blocking() -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
    };

    let my_pid = std::process::id();
    let parent_pid = unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE || snap.is_null() {
            return false;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut found = None;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                if entry.th32ProcessID == my_pid {
                    found = Some(entry.th32ParentProcessID);
                    break;
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
        found
    };
    let Some(ppid) = parent_pid.filter(|&p| p != 0) else {
        return false;
    };
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, ppid);
        if handle.is_null() {
            // Parent already exited (or inaccessible). Treat as exited.
            return true;
        }
        let _ = WaitForSingleObject(handle, INFINITE);
        CloseHandle(handle);
    }
    true
}

#[derive(Default)]
pub struct BuildProcessRegistry {
    inner: Mutex<RegistryInner>,
    shutdown_in_progress: AtomicBool,
}

#[derive(Default)]
struct RegistryInner {
    #[cfg(unix)]
    groups: HashMap<u64, Pid>,
    #[cfg(not(unix))]
    cancels: HashMap<u64, tokio::sync::oneshot::Sender<()>>,
    next_id: u64,
}

impl BuildProcessRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Set once `shutdown_all` has been called. The build loop checks this
    /// to suppress "build failed" entries in `_status.md` and to leave the
    /// published-bundle pointer untouched (cancellation is a no-op, not a
    /// failure).
    pub fn shutdown_in_progress(&self) -> bool {
        self.shutdown_in_progress.load(Ordering::SeqCst)
    }

    /// Track `pid` (the process-group leader, which `setsid` makes equal to
    /// the child's PID) until the returned guard is dropped. The guard
    /// removes the entry on normal completion, typically when the calling
    /// task's frame unwinds after `wait_with_output` returns.
    #[cfg(unix)]
    pub fn register(self: &Arc<Self>, pid: Pid) -> RegistrationGuard {
        let mut inner = lock_recover(&self.inner);
        let id = inner.next_id;
        inner.next_id = inner.next_id.wrapping_add(1);
        inner.groups.insert(id, pid);
        RegistrationGuard {
            id,
            registry: Arc::clone(self),
        }
    }

    #[cfg(not(unix))]
    fn register_cancel(
        self: &Arc<Self>,
    ) -> (RegistrationGuard, tokio::sync::oneshot::Receiver<()>) {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut inner = lock_recover(&self.inner);
        let id = inner.next_id;
        inner.next_id = inner.next_id.wrapping_add(1);
        inner.cancels.insert(id, tx);
        (
            RegistrationGuard {
                id,
                registry: Arc::clone(self),
            },
            rx,
        )
    }

    /// Stop every registered build group. On Unix, sends SIGTERM, sleeps
    /// `grace`, then SIGKILLs survivors. On Windows, cancels each Job Object
    /// child so its entire process tree terminates.
    pub async fn shutdown_all(&self, grace: Duration) {
        self.shutdown_in_progress.store(true, Ordering::SeqCst);

        #[cfg(unix)]
        {
            let term_targets: Vec<Pid> = {
                let inner = lock_recover(&self.inner);
                inner.groups.values().copied().collect()
            };
            if term_targets.is_empty() {
                return;
            }
            debug!(
                "process_registry: SIGTERM to {} build group(s)",
                term_targets.len()
            );
            for pg in &term_targets {
                if let Err(err) = killpg(*pg, Signal::SIGTERM) {
                    // ESRCH is benign: the group already exited.
                    if err != nix::errno::Errno::ESRCH {
                        warn!("process_registry: killpg({}, SIGTERM) failed: {err}", pg);
                    }
                }
            }

            tokio::time::sleep(grace).await;

            let kill_targets: Vec<Pid> = {
                let inner = lock_recover(&self.inner);
                inner.groups.values().copied().collect()
            };
            if kill_targets.is_empty() {
                return;
            }
            debug!(
                "process_registry: SIGKILL to {} remaining build group(s) after {}s grace",
                kill_targets.len(),
                grace.as_secs()
            );
            for pg in &kill_targets {
                if let Err(err) = killpg(*pg, Signal::SIGKILL) {
                    if err != nix::errno::Errno::ESRCH {
                        warn!("process_registry: killpg({}, SIGKILL) failed: {err}", pg);
                    }
                }
            }
        }

        #[cfg(not(unix))]
        {
            let _ = grace;
            let cancels: Vec<tokio::sync::oneshot::Sender<()>> = {
                let mut inner = lock_recover(&self.inner);
                inner.cancels.drain().map(|(_, tx)| tx).collect()
            };
            if !cancels.is_empty() {
                debug!(
                    "process_registry: terminating {} build job(s)",
                    cancels.len()
                );
                for tx in cancels {
                    let _ = tx.send(());
                }
            }
        }
    }
}

pub struct RegistrationGuard {
    id: u64,
    registry: Arc<BuildProcessRegistry>,
}

impl Drop for RegistrationGuard {
    fn drop(&mut self) {
        let mut inner = lock_recover(&self.registry.inner);
        #[cfg(unix)]
        inner.groups.remove(&self.id);
        #[cfg(not(unix))]
        inner.cancels.remove(&self.id);
    }
}

/// How often [`stop_process_group`] checks whether the group has exited.
#[cfg(unix)]
const STOP_POLL: Duration = Duration::from_millis(100);

/// Whether any process in the group led by `pid` is still running.
#[cfg(unix)]
fn group_alive(pid: Pid) -> bool {
    match killpg(pid, None) {
        Ok(()) => true,
        // EPERM means a process exists that this user cannot signal.
        Err(err) => err == nix::errno::Errno::EPERM,
    }
}

/// Stop `child`, which leads a process group of its own, and everything in
/// that group. Send SIGTERM to the group, wait up to `grace` for the child
/// and the group to exit, then send SIGKILL to what is left. Returns once the
/// child has exited and been reaped.
///
/// Matches `stopProcessGroup` in `scripts/local/lib/processGroup.mjs`.
pub async fn stop_process_group(child: &mut tokio::process::Child, grace: Duration) {
    let Some(raw) = child.id() else {
        // The child has already been reaped.
        return;
    };
    #[cfg(unix)]
    {
        let pid = Pid::from_raw(raw as i32);
        let _ = killpg(pid, Signal::SIGTERM);
        let deadline = tokio::time::Instant::now() + grace;
        loop {
            let exited = matches!(child.try_wait(), Ok(Some(_)) | Err(_));
            if exited && !group_alive(pid) {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(STOP_POLL).await;
        }
        let _ = killpg(pid, Signal::SIGKILL);
        let _ = child.wait().await;
    }
    #[cfg(windows)]
    {
        let _ = grace;
        let _ = tokio::task::spawn_blocking(move || terminate_process_tree(raw)).await;
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (raw, grace);
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
}

/// Spawn `cmd` in its own process group, register the group leader, await
/// the child to completion, and return the combined `Output`. Drop-in
/// replacement for `cmd.output().await` on the live-build path.
///
/// `registry: None` is supported for callers (e.g. the one-shot CLI
/// importer) that still want process-group reaping of grandchildren but
/// don't need shutdown-time signal propagation.
pub async fn output_grouped(
    cmd: tokio::process::Command,
    registry: Option<&Arc<BuildProcessRegistry>>,
) -> std::io::Result<std::process::Output> {
    output_grouped_with_timeout(cmd, registry, None).await
}

/// Variant of [`output_grouped`] that aborts the child (and its process
/// group) when `timeout` elapses. Used by [`crate::importer::bundler`] to
/// cap how long a single `vite build` can hang. In the round-3 excalidraw
/// trial a vite child OOMed mid-bundle and the parent's `wait_with_output`
/// blocked forever on the dead child's pipe. With a timeout we surface a
/// "vite build timed out" `_status.md` failure instead of going silent.
///
/// On timeout we terminate the whole process group (Unix `killpg` / Windows Job
/// Object) so vite + its sass-embedded grandchildren die together, and return a
/// `TimedOut` io error so callers can classify it.
pub async fn output_grouped_with_timeout(
    mut cmd: tokio::process::Command,
    registry: Option<&Arc<BuildProcessRegistry>>,
    timeout: Option<Duration>,
) -> std::io::Result<std::process::Output> {
    use command_group::AsyncCommandGroup;
    use std::process::Stdio;

    // `tokio::process::Command::output` auto-configures stdout/stderr as
    // piped so the returned `Output` carries captured bytes. `group_spawn`
    // plus `wait_with_output` does not, so without this line callers in
    // `bundler.rs` see empty stdout/stderr on a failed install and log
    // nothing.
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    configure_no_window(&mut cmd);

    #[cfg(unix)]
    {
        let child = cmd.group_spawn()?;
        let pid_raw = child
            .id()
            .expect("group_spawn returned a child without a PID") as i32;
        let pid = Pid::from_raw(pid_raw);
        let _guard = registry.map(|reg| reg.register(pid));

        let wait_fut = child.wait_with_output();
        match timeout {
            None => wait_fut.await,
            Some(d) => match tokio::time::timeout(d, wait_fut).await {
                Ok(result) => result,
                Err(_) => {
                    // Wall-clock budget exhausted. SIGTERM the whole group,
                    // wait briefly, then escalate to SIGKILL so processes that
                    // ignore SIGTERM do not outlive the timeout.
                    let _ = killpg(pid, Signal::SIGTERM);
                    let grace_deadline = tokio::time::Instant::now() + Duration::from_millis(500);
                    while group_alive(pid) && tokio::time::Instant::now() < grace_deadline {
                        tokio::time::sleep(STOP_POLL).await;
                    }
                    if group_alive(pid) {
                        let _ = killpg(pid, Signal::SIGKILL);
                    }
                    Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        format!("process group {pid} did not exit within {d:?}"),
                    ))
                }
            },
        }
    }

    #[cfg(not(unix))]
    {
        // On Windows, `group_spawn` assigns the child to a Job Object with
        // `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, so dropping or killing `child`
        // terminates the entire process subtree.
        let child = cmd.group_spawn()?;
        let pid_raw = child.id().unwrap_or(0);
        let reg = registry.map(|r| r.register_cancel());
        let (_guard, cancel_rx) = match reg {
            Some((g, rx)) => (Some(g), Some(rx)),
            None => (None, None),
        };

        let wait_fut = child.wait_with_output();
        let cancel_fut = async move {
            match cancel_rx {
                Some(rx) => {
                    let _ = rx.await;
                }
                None => std::future::pending::<()>().await,
            }
        };

        match timeout {
            None => {
                tokio::select! {
                    res = wait_fut => res,
                    _ = cancel_fut => {
                        #[cfg(windows)]
                        if pid_raw != 0 {
                            let _ = tokio::task::spawn_blocking(move || terminate_process_tree(pid_raw)).await;
                        }
                        Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            format!("process group {pid_raw} stopped during shutdown"),
                        ))
                    }
                }
            }
            Some(d) => {
                tokio::select! {
                    res = tokio::time::timeout(d, wait_fut) => match res {
                        Ok(result) => result,
                        Err(_) => {
                            #[cfg(windows)]
                            if pid_raw != 0 {
                                let _ = tokio::task::spawn_blocking(move || terminate_process_tree(pid_raw)).await;
                            }
                            Err(std::io::Error::new(
                                std::io::ErrorKind::TimedOut,
                                format!("process group {pid_raw} did not exit within {d:?}"),
                            ))
                        }
                    },
                    _ = cancel_fut => {
                        #[cfg(windows)]
                        if pid_raw != 0 {
                            let _ = tokio::task::spawn_blocking(move || terminate_process_tree(pid_raw)).await;
                        }
                        Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            format!("process group {pid_raw} stopped during shutdown"),
                        ))
                    }
                }
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// Spawn a long-running child via `output_grouped`, call `shutdown_all`
    /// from a sibling task, and verify the child exits within the grace
    /// window. Exercises the SIGTERM path. If process groups were not wired
    /// up, the SIGTERM would not reach the child and the test would hang
    /// past the timeout.
    #[tokio::test]
    async fn shutdown_all_terminates_in_flight_child() {
        let registry = BuildProcessRegistry::new();

        let registry_for_child = Arc::clone(&registry);
        let child_task = tokio::spawn(async move {
            let mut cmd = tokio::process::Command::new("sleep");
            cmd.arg("30");
            output_grouped(cmd, Some(&registry_for_child)).await
        });

        // Wait briefly so `group_spawn` definitely lands before we shut
        // down. 100ms is generous; group_spawn is sync after the fork.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !registry.shutdown_in_progress(),
            "flag should be unset before shutdown"
        );

        registry.shutdown_all(Duration::from_millis(500)).await;
        assert!(
            registry.shutdown_in_progress(),
            "flag should be set after shutdown"
        );

        let output = tokio::time::timeout(Duration::from_secs(2), child_task)
            .await
            .expect("child should exit within 2s of shutdown")
            .expect("child task should not panic")
            .expect("output_grouped should return ok status");
        assert!(
            !output.status.success(),
            "SIGTERMed sleep should exit non-zero"
        );

        // Guard drops on task unwind, so the registry should be empty.
        let remaining = lock_recover(&registry.inner).groups.len();
        assert_eq!(remaining, 0, "registration guard should remove on drop");
    }

    #[tokio::test]
    async fn output_grouped_with_timeout_kills_runaway_child() {
        // A `sleep 30` should not actually wait 30s here: the timeout
        // is 250ms, so we expect TimedOut and the child gone within the
        // post-timeout grace window. Models the round-3 excalidraw OOM
        // case, where vite hangs and the daemon needs to bail rather than
        // wait forever on a dead pipe.
        let registry = BuildProcessRegistry::new();
        let mut cmd = tokio::process::Command::new("sleep");
        cmd.arg("30");
        let start = std::time::Instant::now();
        let result = output_grouped_with_timeout(
            cmd,
            Some(&registry),
            Some(Duration::from_millis(250)),
        )
        .await;
        let elapsed = start.elapsed();
        assert!(
            result.is_err(),
            "should have timed out, got {result:?}"
        );
        assert_eq!(
            result.as_ref().unwrap_err().kind(),
            std::io::ErrorKind::TimedOut,
            "expected TimedOut, got {:?}",
            result.as_ref().unwrap_err().kind(),
        );
        // Should not take anywhere near 30s. Under 5s leaves ample
        // headroom for slow CI without false-positives on SIGTERM
        // delivery.
        assert!(
            elapsed < Duration::from_secs(5),
            "expected fast return after timeout, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn output_grouped_with_timeout_passes_through_quick_command() {
        // A short-running command must complete normally, since the
        // timeout is only a safety cap. `true` returns immediately; we
        // should still get the Output back with the success status.
        let registry = BuildProcessRegistry::new();
        let cmd = tokio::process::Command::new("true");
        let output = output_grouped_with_timeout(
            cmd,
            Some(&registry),
            Some(Duration::from_secs(60)),
        )
        .await
        .expect("`true` should run");
        assert!(output.status.success());
    }

    #[tokio::test]
    async fn happy_path_completes_and_clears_registry() {
        let registry = BuildProcessRegistry::new();
        let cmd = tokio::process::Command::new("true");
        let output = output_grouped(cmd, Some(&registry))
            .await
            .expect("`true` should run");
        assert!(output.status.success());
        let remaining = lock_recover(&registry.inner).groups.len();
        assert_eq!(remaining, 0);
    }

    /// The bug-scenario test: spawn a shell that itself spawns a
    /// long-running grandchild and waits on it. This mirrors `vite` →
    /// `sass-embedded` → `dart-sass` from production. Without process
    /// groups, killing the shell would leave the inner `sleep` orphaned
    /// to launchd. With groups, `killpg` takes out both.
    #[tokio::test]
    async fn shutdown_kills_grandchildren_not_just_direct_child() {
        use std::os::unix::process::ExitStatusExt;

        let registry = BuildProcessRegistry::new();

        // Capture the inner sleep's PID so we can poll it directly after
        // shutdown. The shell echoes the sleep's PID on stdout, the
        // sleep itself waits on a long timeout.
        let registry_for_child = Arc::clone(&registry);
        let child_task = tokio::spawn(async move {
            let mut cmd = tokio::process::Command::new("sh");
            cmd.arg("-c").arg("sleep 30 & echo $! && wait");
            output_grouped(cmd, Some(&registry_for_child)).await
        });

        // Wait long enough for the shell to fork + echo + the sleep to be
        // running. 200ms is comfortable on any reasonable machine.
        tokio::time::sleep(Duration::from_millis(200)).await;

        registry.shutdown_all(Duration::from_millis(500)).await;

        let output = tokio::time::timeout(Duration::from_secs(2), child_task)
            .await
            .expect("shell should exit within 2s of shutdown")
            .expect("child task should not panic")
            .expect("output_grouped should return ok status");

        // Shell exits non-zero when SIGTERMed.
        assert!(!output.status.success());
        // The shell's stdout starts with the sleep's PID.
        let stdout = String::from_utf8_lossy(&output.stdout);
        let sleep_pid_str = stdout.trim().lines().next().unwrap_or("");
        let sleep_pid: i32 = sleep_pid_str
            .parse()
            .unwrap_or_else(|_| panic!("expected numeric PID, got {sleep_pid_str:?}"));
        // Poll for up to 1s: the inner sleep should be reaped (no such
        // process). If process groups were not wired up, `kill(pid, 0)`
        // would keep succeeding because the orphan is alive.
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let inner_alive = loop {
            match nix::sys::signal::kill(Pid::from_raw(sleep_pid), None) {
                Err(nix::errno::Errno::ESRCH) => break false,
                Ok(()) if std::time::Instant::now() >= deadline => break true,
                _ => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        };
        assert!(
            !inner_alive,
            "grandchild sleep (pid {sleep_pid}) survived shutdown — process group setup is not working"
        );
        // Status flag carries the signal info (best-effort sanity check).
        let _ = output.status.signal();
    }

    /// A group that ignores SIGTERM gets SIGKILL once the grace time is up,
    /// and a process it started stops with it.
    #[tokio::test]
    async fn stop_process_group_kills_a_group_that_ignores_sigterm() {
        let mut cmd = tokio::process::Command::new("sh");
        cmd.args(["-c", "trap '' TERM; sleep 30 & echo $!; wait"])
            .process_group(0)
            .stdout(std::process::Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        let mut out = tokio::io::BufReader::new(child.stdout.take().unwrap());
        let mut line = String::new();
        tokio::io::AsyncBufReadExt::read_line(&mut out, &mut line).await.unwrap();
        let sleep_pid = Pid::from_raw(line.trim().parse().unwrap());
        let group = Pid::from_raw(child.id().unwrap() as i32);

        let started = std::time::Instant::now();
        stop_process_group(&mut child, Duration::from_millis(300)).await;
        assert!(started.elapsed() >= Duration::from_millis(300), "SIGTERM was ignored, so it waited");
        assert!(child.try_wait().unwrap().is_some());
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while group_alive(group) && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(!group_alive(group), "the group survived");
        assert_eq!(nix::sys::signal::kill(sleep_pid, None), Err(nix::errno::Errno::ESRCH));
    }

    /// A group that obeys SIGTERM stops without waiting for the grace time.
    #[tokio::test]
    async fn stop_process_group_returns_early_when_sigterm_works() {
        let mut cmd = tokio::process::Command::new("sleep");
        cmd.arg("30").process_group(0);
        let mut child = cmd.spawn().unwrap();
        let started = std::time::Instant::now();
        stop_process_group(&mut child, Duration::from_secs(10)).await;
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(child.try_wait().unwrap().is_some());
    }
}
