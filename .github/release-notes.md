## Highlights in v3.6.1

### Security & Account Hygiene
- Blocked non-`local-user` sign-ups when `LOCAL_SINGLE_USER=1`, closing the pre-bootstrap password sign-up window.
- Enforced authentication and `userId` ownership on `presence.leave` and `attendance.leave`, and switched `FOLDER_RELAY_VERIFY_SECRET` verification to constant-time comparison.
- Expanded user and workspace deletion cascades to clean up API keys, credentials, git connections, attendance, desktop auth tickets, personal dev servers, build failures, component shots, and design-system bundle blobs; scheduled periodic `desktopAuth.sweepExpired` cleanup.

### Runtime, Daemon & Stability Fixes
- Fixed `YDocRoomManager` ghost-peer leaks, bounded flush retries with exponential backoff, and prevented idle eviction races.
- Fixed SQLite `readerDb` `busy_timeout`, process-lock retry exhaustion, ephemeral dirty-read barriers, SSE backpressure disconnect handling, and streaming storage upload cleanup/abort handling.
- Broke the `Arc<SyncEngine>` reference cycle on stop in the Rust sync daemon, escalated timed-out builds from `SIGTERM` to `SIGKILL`, fixed `stack.mjs` worker orphan matching and atomic `stack.json` writes, and fixed `localApi.mjs` log descriptor cleanup on spawn errors.

### Performance Improvements
- Eliminated the token-refresh WebSocket invalidation storm (`authSessions.lastActiveTime`), added missing schema indexes across projects/design systems/runs/messages, streamed HTTP storage uploads off `writerMutex`, and halved `yjsUpdateBodies` reads during compaction.
- Inlined SMTP delivery via `nodemailer` directly into `backend/email.ts`, cached sync-root `AGENTS.md` fetches for 5 minutes, ignored `_status.md` watcher echoes, throttled idle tray health polling, and reduced frontend `useQuery`/canvas Yjs re-render churn.
