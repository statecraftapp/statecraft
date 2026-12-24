// Stable per-tab session id, shared across presence/attendance/yjs so the
// tab can recognize its own attendance row when deciding whether to
// subscribe to collaborative updates.
export const SESSION_ID = crypto.randomUUID()

// Prefix the desktop sync daemon stamps on its attendance session ids
// (`statecraft-daemon:<uuid>`; see `daemon/core/src/session.rs` and
// `backend/attendance.ts`'s `DAEMON_PREFIX`). The daemon shows up in
// `attendance.forProject` as a "session", but it is a background writer we
// sync with rather than a human peer with a cursor. Presence/collab code
// filters it out so a running daemon doesn't flip a solo user into the
// real-time-collab path (1s presence heartbeat + reactive yjs read-back) for
// no benefit.
export const DAEMON_SESSION_PREFIX = 'statecraft-daemon:'
