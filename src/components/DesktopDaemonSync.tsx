import { useEffect, useRef } from 'react'
import { useMutation } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { isDesktop } from '../lib/desktop'

// Provisions (and auto-heals) the daemon's own Backend session — "session B" —
// once the editor webview is authenticated ("session A") inside the desktop
// shell (issue #221). Renders nothing: it's a side-effect component mounted in
// the Authenticated tree, where it has an authed Backend client to mint the
// `desktop-ticket` the daemon redeems LOCALLY (no browser round-trip).
//
// Runs once per mount, so it covers both paths: a fresh sign-in (the
// Authenticated boundary mounts this, which then provisions the daemon) and an
// app relaunch where session A persisted in WKWebView localStorage but the
// daemon session had expired (it silently re-provisions). The two sessions are
// independent — each minted via its own ticket redemption, never sharing a
// refresh token (anti-replay).
export function DesktopDaemonSync() {
  const mintTicket = useMutation(api.desktopAuth.mintTicket)
  // Guards against React StrictMode's double-invoke and concurrent runs. Reset
  // only on failure so a later mount can retry.
  const startedRef = useRef(false)

  useEffect(() => {
    if (!isDesktop()) return
    if (startedRef.current) return
    startedRef.current = true

    void (async () => {
      try {
        const { getDaemonStatus, beginDaemonProvision, completeDaemonProvision } =
          await import('../lib/desktopBridge')
        const status = await getDaemonStatus()
        // Daemon already has a live session — nothing to do.
        if (status.signed_in && !status.auth_expired) return
        const { challenge } = await beginDaemonProvision()
        const { ticketId } = await mintTicket({ challenge })
        await completeDaemonProvision(ticketId)
      } catch (err) {
        console.error('[desktop] daemon provisioning failed', err)
        startedRef.current = false // allow a retry on a later mount
      }
    })()
  }, [mintTicket])

  return null
}
