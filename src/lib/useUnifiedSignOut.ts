import { useCallback } from 'react'
import { useAuthActions } from '../../server/runtime/react'
import { isDesktop } from './desktop'

// Unified sign-out (issue #221). Inside the desktop shell there are two
// Backend sessions (the editor webview's and the daemon's), so signing out of
// the editor should also stop background sync by clearing the daemon session.
// Best-effort on the daemon side: never block or fail the editor sign-out on
// it. On the web this is just the plain `signOut()`.
export function useUnifiedSignOut(): () => Promise<void> {
  const { signOut } = useAuthActions()
  return useCallback(async () => {
    if (isDesktop()) {
      try {
        const { daemonLogout } = await import('./desktopBridge')
        await daemonLogout()
      } catch (err) {
        console.error('[desktop] daemon logout failed', err)
      }
    }
    await signOut()
  }, [signOut])
}
