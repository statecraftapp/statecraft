import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { BackendAuthProvider, useAuthActions } from '../../server/runtime/react'
import { Authenticated, AuthLoading, Unauthenticated, useMutation, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { backendClient } from '../lib/backend'
import { MissingBackendConfig } from '../components/MissingBackendConfig'
import { CanvasLoadingOverlay } from '../components/CanvasLoadingOverlay'
import { SignInScreen } from '../components/SignInScreen'
import { ErrorBanner } from '../components/ErrorBanner'
import { useErrorState } from '../hooks/useErrorState'
import { runtimeConfig } from '../lib/runtimeConfig'
import type { HandoffChannel } from './browserAuthChannels'
import { Button, Card, Heading, Stack, Text } from '../ui'

// Shared browser side of a PKCE-style auth handoff. Two channels use it (see
// `browserAuthChannels.ts`): `/auth/desktop`, which serves both the macOS tray
// (deep-link redirect) and `statecraft login` (loopback redirect), and the
// Chrome/Firefox extension (`/auth/extension`, WebAuthFlow redirect).
//
// Note the redirect on the CLI's path is a REAL navigation, unlike a deep link
// or a WebAuthFlow URL — so the `handedOff` screen below never renders for it;
// the tab lands on the CLI's own "you can close this tab" page instead. That's
// the intended shape, not a gap.
//
// All of them mint the same one-shot `desktopAuthTickets` row via
// `desktopAuth.mintTicket` and are redeemed by the same `desktop-ticket`
// BackendCredentials provider — only the redirect whitelist and the on-page copy
// differ. Tokens never travel in a URL: the page hands back a ticketId, and the
// client proves possession of the matching `codeVerifier` to redeem it, so a
// leaked redirect URL is useless on replay. See `ARCHITECTURE.md`.

// base64url(sha256(…)) is always 43 chars; a 32-byte codeVerifier is 43-char
// base64url. Reject anything that doesn't match the shape rather than trusting
// the server-side `mintTicket` guard alone.
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/

type HandoffParams = { state: string; challenge: string; redirect: string }

function readHandoffParams(channel: HandoffChannel): HandoffParams | { error: string } {
  const params = new URLSearchParams(window.location.search)
  const state = params.get('state') ?? ''
  const challenge = params.get('challenge') ?? ''
  const redirectRaw = params.get('redirect') ?? ''
  if (!state || !challenge || !redirectRaw) {
    return { error: channel.missingLinkError }
  }
  if (!CHALLENGE_PATTERN.test(challenge)) {
    return { error: "The handoff link is malformed. Retry sign-in from the app." }
  }
  const redirect = channel.validateRedirect(redirectRaw)
  if (!redirect) {
    return { error: channel.badRedirectError }
  }
  return { state, challenge, redirect }
}

/**
 * Standalone page mounted at `/auth/desktop` and `/auth/extension`. It wraps
 * its own `BackendAuthProvider` so it runs independent of the editor's AuthGate
 * — users typically land here from outside the editor and we don't want to
 * force them through `IndexRedirect` after sign-in.
 */
export function BrowserAuthHandoff({ channel }: { channel: HandoffChannel }) {
  const authenticatedDuringVisitRef = useRef(false)
  const markAuthenticatedDuringVisit = useCallback(() => {
    authenticatedDuringVisitRef.current = true
  }, [])
  const parsed = readHandoffParams(channel)
  if ('error' in parsed) return <HandoffError message={parsed.error} />
  if (!backendClient) return <MissingBackendConfig />

  return (
    <BackendAuthProvider client={backendClient}>
      <AuthLoading>
        <CanvasLoadingOverlay label="Authenticating…" />
      </AuthLoading>
      <Unauthenticated>
        <UnauthenticatedHandoffStep
          onMounted={markAuthenticatedDuringVisit}
          redirectTo={window.location.pathname + window.location.search}
        />
      </Unauthenticated>
      <Authenticated>
        <HandoffConfirm
          channel={channel}
          autoAuthorizeRef={authenticatedDuringVisitRef}
          {...parsed}
        />
      </Authenticated>
    </BackendAuthProvider>
  )
}

function UnauthenticatedHandoffStep({
  onMounted,
  redirectTo,
}: {
  onMounted: () => void
  redirectTo: string
}) {
  useEffect(() => {
    onMounted()
  }, [onMounted])
  return <SignInScreen redirectTo={redirectTo} />
}

function HandoffConfirm({
  channel,
  state,
  challenge,
  redirect,
  autoAuthorizeRef,
}: HandoffParams & {
  channel: HandoffChannel
  autoAuthorizeRef: MutableRefObject<boolean>
}) {
  const me = useQuery(api.users.me)
  const mintTicket = useMutation(api.desktopAuth.mintTicket)
  const { signOut } = useAuthActions()
  const [busy, setBusy] = useState(false)
  const { error, handleError, clearError } = useErrorState()
  const autoStartedRef = useRef(false)
  const isLoopbackHttpRedirect = redirect.startsWith('http://')
  // Custom-scheme deep links and WebAuthFlow redirects hand the URL off without
  // navigating the tab away, so switch to `handedOff` there. Loopback HTTP
  // callbacks perform a real navigation (and `303`-redirect straight into the
  // editor for the desktop app), so avoid flashing a "close this tab" card.
  const [handedOff, setHandedOff] = useState(false)

  const onAuthorize = useCallback(async () => {
    setBusy(true)
    clearError()
    try {
      const { ticketId } = await mintTicket({ challenge })
      const url = `${redirect}?ticket=${encodeURIComponent(ticketId)}&state=${encodeURIComponent(state)}`
      window.location.href = url
      if (!isLoopbackHttpRedirect) {
        setHandedOff(true)
        setBusy(false)
      }
    } catch (e) {
      handleError(e, `Could not authorize ${channel.appName}.`)
      setBusy(false)
    }
  }, [challenge, channel.appName, clearError, handleError, isLoopbackHttpRedirect, mintTicket, redirect, state])

  // When the user arrived signed out and actively signed up or signed in during
  // this page visit, finish the handoff automatically without a redundant
  // "Authorize?" prompt. Pre-existing browser sessions still require an
  // explicit Authorize click so cross-site links cannot silently mint tickets.
  useEffect(() => {
    if (me === undefined) return
    if (!autoAuthorizeRef.current || autoStartedRef.current) return
    autoStartedRef.current = true
    void onAuthorize()
  }, [me, autoAuthorizeRef, onAuthorize])

  const onCancel = () => {
    window.location.href = '/'
  }

  const onSwitchAccount = async () => {
    setBusy(true)
    try {
      await signOut()
    } finally {
      setBusy(false)
    }
  }

  if (me === undefined || (autoAuthorizeRef.current && !error && !handedOff)) {
    return <CanvasLoadingOverlay label="Connecting Statecraft…" />
  }

  if (handedOff) {
    return (
      <Shell headline="You're signed in.">
        <Text as="p" size="sm" lineHeight="normal" tone="secondary">
          {localMode ? null : (
            <>
              Signed in as <strong>{me?.email ?? 'your account'}</strong>.{' '}
            </>
          )}
          {channel.authorizedBody}
        </Text>
        <Stack gap={2.5} align="center">
          <Stack gap={2} width="100%">
            <Button
              fullWidth
              onClick={() => {
                window.location.href = '/'
              }}
            >
              Go to Statecraft
            </Button>
          </Stack>
          <Button variant="link" size="sm" onClick={() => setHandedOff(false)}>
            Try again
          </Button>
        </Stack>
      </Shell>
    )
  }

  return (
    <Shell headline={`Authorize ${channel.appName}?`}>
      <Text as="p" size="sm" lineHeight="normal" tone="secondary">
        {channel.confirmBody}
        {localMode ? null : (
          <>
            {' '}You're signed in as <strong>{me?.email ?? 'this account'}</strong>.
          </>
        )}
      </Text>

      {error && <ErrorBanner error={error} onDismiss={clearError} />}
      <Stack gap={2.5} align="center">
        <Stack gap={2} width="100%">
          <Button variant="primary" fullWidth disabled={busy} onClick={onAuthorize}>
            {busy ? '…' : 'Authorize'}
          </Button>
          <Button fullWidth disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </Stack>
        {/* Local mode has one placeholder user and no other account to switch to. */}
        {!localMode && (
          <Button variant="link" size="sm" onClick={onSwitchAccount} disabled={busy}>
            Sign in as a different account
          </Button>
        )}
      </Stack>
    </Shell>
  )
}

// Local mode signs in a placeholder user whose email is not real.
const localMode = runtimeConfig().localMode

function HandoffError({ message }: { message: string }) {
  return (
    <Shell headline="Something's off.">
      <Text as="p" size="sm" lineHeight="normal" tone="secondary">
        {message}
      </Text>
    </Shell>
  )
}

function Shell({ headline, children }: { headline: string; children: React.ReactNode }) {
  return (
    <Stack align="center" justify="center" padding={6} minHeight="100vh">
      <Stack width={380}>
        <Card tone="quiet" padding={8}>
          <Stack gap={3.5}>
            <Heading level={2} as="h1" weight="medium">
              {headline}
            </Heading>
            {children}
          </Stack>
        </Card>
      </Stack>
    </Stack>
  )
}
