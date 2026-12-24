import { ReactNode, useEffect, useRef } from 'react'
import { Authenticated, Unauthenticated, AuthLoading } from '../../server/runtime/react'
import { useAuthActions } from '../../server/runtime/react'
import { SignInScreen } from './SignInScreen'
import { JoinSignIn } from './JoinSignIn'
import { InviteSignIn } from './InviteSignIn'
import { ResetPasswordLink } from './ResetPasswordLink'
import { inviteTokenFromPath, joinTokenFromPath, resetTokenFromPath } from '../lib/inviteLinks'
import { CanvasLoadingOverlay } from './CanvasLoadingOverlay'
import { DesktopDaemonSync } from './DesktopDaemonSync'
import { SyncFolderFirstRun } from './desktop/SyncFolderFirstRun'
import { FolderPickerHost } from './folderPicker/FolderPickerHost'
import { isDesktop } from '../lib/desktop'
import { runtimeConfig } from '../lib/runtimeConfig'

export function AuthGate({ children }: { children: ReactNode }) {
  // Read once per render from the URL rather than the router, which mounts
  // below this gate and so isn't available to a signed-out visitor.
  const joinToken =
    typeof window === 'undefined' ? null : joinTokenFromPath(window.location.pathname)
  const inviteToken =
    typeof window === 'undefined' ? null : inviteTokenFromPath(window.location.pathname)
  const resetToken =
    typeof window === 'undefined' ? null : resetTokenFromPath(window.location.pathname)

  // A reset link works the same signed in or out.
  if (resetToken && !runtimeConfig().localMode) return <ResetPasswordLink token={resetToken} />

  return (
    <>
      <AuthLoading>
        <CanvasLoadingOverlay label="Authenticating…" />
      </AuthLoading>
      <Unauthenticated>
        {runtimeConfig().localMode ? (
          <LocalAutoSignIn />
        ) : joinToken ? (
          <JoinSignIn token={joinToken} />
        ) : inviteToken ? (
          <InviteSignIn token={inviteToken} />
        ) : (
          <SignInScreen />
        )}
      </Unauthenticated>
      <Authenticated>
        {isDesktop() ? <DesktopDaemonSync /> : null}
        {isDesktop() ? <SyncFolderFirstRun /> : null}
        {/* The browser's folder picker for folder imports, one machine only.
            The desktop app uses its native one. */}
        {!isDesktop() && runtimeConfig().localMode ? <FolderPickerHost /> : null}
        {children}
      </Authenticated>
    </>
  )
}

// A local install has one user and no accounts, so the editor signs straight
// in. The secret comes from the page the launcher served; see
// `backend/localUser.ts` for why the provider needs it.
function LocalAutoSignIn() {
  const { signIn } = useAuthActions()
  const triggered = useRef(false)
  useEffect(() => {
    if (triggered.current) return
    triggered.current = true
    signIn('local-user', { secret: runtimeConfig().localSignInSecret ?? '' }).catch((err) => {
      console.error('Local sign-in failed', err)
    })
  }, [signIn])
  return <CanvasLoadingOverlay label="Starting Statecraft…" />
}
