//! Route panics through `tracing` so they survive a Finder launch.
//!
//! The default panic hook writes to stderr. A tray launched from Finder has
//! its stdout/stderr discarded, so a panic on the notify-debouncer thread
//! (where file routing, Y.Doc mutation and disk I/O for every project runs)
//! left no trace: the process stayed healthy, sync stopped, and `daemon.log`
//! recorded nothing. That combination is why "the tray is alive but its
//! watcher died" went undiagnosed for weeks.
//!
//! [`install`] wraps the existing hook rather than replacing it, so terminal
//! launches keep their normal stderr output and the file log gains the same
//! information. Backtraces are captured with `force_capture`, so the trace is
//! present without the user having set `RUST_BACKTRACE`. The failure is rare
//! and cannot be reproduced on demand, so there is no second chance to ask.
//!
//! The release profile deliberately keeps symbol names
//! (`strip = "debuginfo"`, not `strip = true`); fully stripped binaries reduce
//! every frame here to a bare hex address.

/// Install a process-wide panic hook that logs the payload, location, thread
/// name and a backtrace at `ERROR` before delegating to the previous hook.
///
/// `context` distinguishes the binaries in a shared log (`"tray"` / `"cli"`).
///
/// Call this after the `tracing` subscriber is initialised. A panic logged
/// before there is a subscriber goes nowhere.
pub fn install(context: &'static str) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic payload>".to_string());
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown location>".to_string());
        let thread = std::thread::current();
        let thread_name = thread.name().unwrap_or("<unnamed>").to_string();
        let backtrace = std::backtrace::Backtrace::force_capture();

        tracing::error!(
            "[{context}] PANIC on thread '{thread_name}' at {location}: {message}\n{backtrace}"
        );

        previous(info);
    }));
}

#[cfg(test)]
mod tests {
    /// The hook composes rather than clobbers: installing twice (as a test
    /// binary running both crates' suites effectively does) must not recurse
    /// or drop the original hook.
    #[test]
    fn install_is_idempotent_and_chains() {
        super::install("test-a");
        super::install("test-b");
        // Panicking inside `catch_unwind` runs the hook chain; reaching the
        // assertion at all means neither hook recursed or aborted.
        let caught = std::panic::catch_unwind(|| panic!("deliberate test panic"));
        assert!(caught.is_err());
    }
}
