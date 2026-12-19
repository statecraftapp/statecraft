import { FormEvent, ReactNode, useEffect, useRef, useState } from 'react'
import { useAuthActions } from '../../server/runtime/react'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../convex/_generated/api'
import { isDesktop } from '../lib/desktop'
import { GithubMark } from './icons/HostMarks'
import { GoogleMark } from './icons/GoogleMark'
import { Button, Card, Divider, Field, Input, Stack, Text } from '../ui'

type Mode = 'signIn' | 'signUp' | 'forgot' | 'reset' | 'verify'

// @convex-dev/auth lets the Password provider's server-thrown errors
// (`InvalidAccountId`, `InvalidSecret`, `TooManyFailedAttempts`, `Account X
// already exists`) escape uncaught, so the Convex runtime surfaces them as
// "Server Error" / "Connection lost while action was in flight" on the
// client. Pattern-match the known tokens in the message so the sign-in
// form can say something the user can act on.
function friendlyAuthError(err: unknown, mode: Mode): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  if (/InvalidAccountId/.test(raw)) {
    if (mode === 'signIn') return 'No account found for that email address.'
    if (mode === 'forgot') return 'No account found for that email address.'
    return 'No account found for that email.'
  }
  if (/InvalidSecret/.test(raw)) {
    if (mode === 'reset') return 'That code is incorrect or has expired.'
    if (mode === 'verify') return 'That code is incorrect or has expired.'
    return 'Incorrect password.'
  }
  if (/Invalid code/i.test(raw)) {
    return 'That code is incorrect or has expired.'
  }
  if (/TooManyFailedAttempts/.test(raw)) {
    return 'Too many failed attempts. Please wait a bit and try again.'
  }
  if (/already exists/i.test(raw)) {
    return 'An account with that email already exists. Try signing in.'
  }
  if (/Connection lost/i.test(raw)) {
    return 'Lost connection to the server. Please try again.'
  }
  // Email failed (SMTP refused, MailerSend returned 401): sendMail throws an
  // EXTERNAL_SERVICE ConvexError during sign-up or reset. The provider's
  // reason goes to the server log, not to the person signing in.
  if (/mailersend|EXTERNAL_SERVICE/i.test(raw)) {
    return 'The server could not send the email. Try again later, or ask whoever runs this server to check its email settings.'
  }
  // Our own refusals (`throwAppError` in convex/auth.ts) arrive as a
  // ConvexError serialised into the message. Show the sentence written for it.
  const appMessage = /"code":"PRECONDITION".*?"message":"((?:[^"\\]|\\.)*)"/.exec(raw)
  if (appMessage) return JSON.parse(`"${appMessage[1]}"`)
  if (mode === 'signIn') return raw || 'Sign-in failed'
  if (mode === 'signUp') return raw || 'Sign-up failed'
  if (mode === 'forgot') return raw || "Could not send reset email"
  if (mode === 'verify') return raw || 'Verification failed'
  return raw || 'Reset failed'
}

const headlineFor: Record<Mode, string> = {
  signIn: 'Sign in',
  signUp: 'Create an account',
  forgot: 'Reset your password',
  reset: 'Enter a new password',
  verify: 'Confirm your email address',
}

interface SignInScreenProps {
  /** If set, OAuth flows pass this as the post-callback target URL so the
   * user lands back on the page that initiated sign-in (e.g. the desktop
   * auth handoff page) instead of the editor root. Password flows don't
   * redirect anywhere, so this prop is a no-op for them. */
  redirectTo?: string
  /** Hide the sign-up form's "Workspace name" field. Set when the user is
   * joining an existing workspace via an invite link. Asking them to name a
   * workspace they're about to join is the wrong question, and the value would
   * be dead anyway (`IndexRedirect` only spends it when the user has none). */
  hideWorkspaceName?: boolean
  /** Rendered above the sign-in card, in the same centred column, so it can't
   * overlap the form on a short viewport. Used to say which workspace an
   * invite link is for. */
  intro?: ReactNode
  /** The invite or join link token the person arrived with. Sent with a
   * password sign-up so a server that only accepts invited people lets them
   * in, and makes the form open on "Create an account". */
  signUpToken?: string
  /** Pre-fills the email field, for an invite sent to a known address. */
  initialEmail?: string
  /** Hide GitHub and Google on the sign-up form. A join link's token cannot
   * travel through their sign-in, so a new account made that way is refused.
   * People who already have an account can still use them to sign in. */
  passwordOnlySignUp?: boolean
}

export function SignInScreen({
  redirectTo,
  hideWorkspaceName,
  intro,
  signUpToken,
  initialEmail,
  passwordOnlySignUp,
}: SignInScreenProps = {}) {
  const { signIn } = useAuthActions()
  // Which ways in this server offers. Hidden until known, so no button
  // flashes in and then disappears.
  const options = useQuery(api.signInOptions.get, {})
  const showGoogle = options?.google === true
  const showGithub = options?.github === true
  const [mode, setMode] = useState<Mode>(signUpToken ? 'signUp' : 'signIn')
  const [email, setEmail] = useState(initialEmail ?? '')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [workspaceNameTouched, setWorkspaceNameTouched] = useState(false)
  const [verificationCode, setVerificationCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // Desktop-only: unlisten for the `oauth-ticket` relay while a browser
  // hand-off is in flight (issue #221). Cleaned up on redemption and unmount.
  const oauthUnlistenRef = useRef<null | (() => void)>(null)
  useEffect(() => () => oauthUnlistenRef.current?.(), [])

  // The first account on a server opens on "Create an account", once known.
  const firstAccount = options?.firstAccount === true
  const openedFirstAccount = useRef(false)
  useEffect(() => {
    if (firstAccount && !openedFirstAccount.current) {
      openedFirstAccount.current = true
      setMode('signUp')
    }
  }, [firstAccount])
  // Someone with no invite or join link can only sign up if the server lets
  // them (SIGN_UP_EMAILS), or if they are the first person on it.
  const canSignUp = firstAccount || Boolean(signUpToken) || options?.openSignUp === true

  const defaultWorkspaceName = name.trim() ? `${name.trim()}'s space` : ''
  const displayedWorkspaceName = workspaceNameTouched ? workspaceName : defaultWorkspaceName

  function switchMode(next: Mode) {
    setMode(next)
    setError(null)
    setInfo(null)
    if (next !== 'verify' && next !== 'reset') {
      setVerificationCode('')
    }
    if (next !== 'verify') {
      // Keep password across verify so "resend" works without retyping.
      if (next !== 'reset') setPassword('')
    }
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    setInfo(null)
    try {
      const formData = new FormData()
      formData.set('email', email)

      if (mode === 'signIn' || mode === 'signUp') {
        formData.set('password', password)
        formData.set('flow', mode === 'signIn' ? 'signIn' : 'signUp')
        if (mode === 'signUp' && name) formData.set('name', name)
        if (mode === 'signUp' && signUpToken) formData.set('signUpToken', signUpToken)
        if (mode === 'signUp') {
          const chosen = hideWorkspaceName
            ? ''
            : (workspaceNameTouched ? workspaceName : defaultWorkspaceName).trim()
          if (chosen) {
            sessionStorage.setItem('statecraft:pendingWorkspaceName', chosen)
          } else {
            sessionStorage.removeItem('statecraft:pendingWorkspaceName')
          }
        }
        const result = await signIn('password', formData)
        // If the server required email verification, signIn returns without
        // completing and sends a code instead. Switch to the verify screen.
        if (!result.signingIn) {
          setMode('verify')
          setVerificationCode('')
        }
      } else if (mode === 'forgot') {
        formData.set('flow', 'reset')
        await signIn('password', formData)
        switchMode('reset')
      } else if (mode === 'reset') {
        formData.set('code', verificationCode.trim())
        formData.set('newPassword', password)
        formData.set('flow', 'reset-verification')
        await signIn('password', formData)
      } else {
        // email-verification: email + code (password not needed for verify)
        formData.set('code', verificationCode.trim())
        formData.set('flow', 'email-verification')
        await signIn('password', formData)
        // New verified-password accounts complete here rather than in the
        // signIn/signUp branch above, because the Password provider's `verify`
        // step defers signingIn. Fire the conversion the original flow intended;
        // without this, verified password sign-ups (the default path) record no
        // sign_up at all.
      }
    } catch (err) {
      setError(friendlyAuthError(err, mode))
    } finally {
      setSubmitting(false)
    }
  }

  // Desktop shell: every kind of sign-in happens in the system browser rather
  // than the embedded WKWebView. Google blocks OAuth in embedded webviews, and
  // the browser is where the user's saved passwords, passkeys and provider
  // sessions already live, so one "continue in browser" door covers every
  // method an in-window form could only partly support. We generate the PKCE
  // pair, register the relay listener, open the browser to `/auth/desktop`
  // (which shows the real sign-in form, with password, Google, GitHub and
  // sign-up all reachable there), and complete via `signIn('desktop-ticket')`
  // when the daemon relays the ticket back. The webview never navigates; only
  // the ticket returns.
  async function startDesktopHandoff() {
    setError(null)
    setInfo(null)
    setSubmitting(true)
    try {
      const { makePkce, openOauthHandoff, onOauthTicket } = await import(
        '../lib/desktopBridge'
      )
      // Drop any listener from a previous attempt before starting a new one.
      oauthUnlistenRef.current?.()
      oauthUnlistenRef.current = null

      const { state, codeVerifier, challenge } = await makePkce()
      // Register before opening the browser so the relayed ticket cannot
      // arrive before we're listening.
      const unlisten = await onOauthTicket(async ({ ticket, state: returnedState }) => {
        if (returnedState !== state) return // stale / unsolicited deep link
        oauthUnlistenRef.current?.()
        oauthUnlistenRef.current = null
        try {
          await signIn('desktop-ticket', { ticketId: ticket, codeVerifier })
          // Success unmounts this screen via the Authenticated boundary.
        } catch (err) {
          setError(friendlyAuthError(err, 'signIn'))
          setSubmitting(false)
        }
      })
      oauthUnlistenRef.current = unlisten

      await openOauthHandoff(state, challenge)
      setSubmitting(false)
      setInfo('Opened your browser — finish signing in there, then come back here.')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not open the browser for sign-in.')
      setSubmitting(false)
    }
  }

  async function handleOAuth(provider: 'github' | 'google') {
    setError(null)
    setInfo(null)
    // OAuth redirects away before returning, so persist the typed workspace
    // name for IndexRedirect to pick up on the other side.
    if (mode === 'signUp') {
      const chosen = hideWorkspaceName
        ? ''
        : (workspaceNameTouched ? workspaceName : defaultWorkspaceName).trim()
      if (chosen) {
        sessionStorage.setItem('statecraft:pendingWorkspaceName', chosen)
      } else {
        sessionStorage.removeItem('statecraft:pendingWorkspaceName')
      }
    }
    setSubmitting(true)
    try {
      // Fire before the OAuth redirect navigates away. `mode` distinguishes a
      // new sign-up from a returning sign-in; `method` carries the provider.
      await signIn(provider, redirectTo ? { redirectTo } : undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed')
      setSubmitting(false)
    }
  }

  async function handleResendVerification() {
    if (!email || !password) {
      setError('Please go back and re-enter your email and password to resend.')
      return
    }
    setSubmitting(true)
    setError(null)
    setInfo(null)
    try {
      const formData = new FormData()
      formData.set('email', email)
      formData.set('password', password)
      formData.set('flow', 'signIn')
      await signIn('password', formData)
      setInfo('Sent a new code. Check your inbox.')
    } catch (err) {
      setError(friendlyAuthError(err, 'verify'))
    } finally {
      setSubmitting(false)
    }
  }

  const showPassword = mode === 'signIn' || mode === 'signUp' || mode === 'reset'
  const showCode = mode === 'reset' || mode === 'verify'
  const showName = mode === 'signUp'
  // Only the first person names a workspace. Everyone after joins one through
  // a link, or gets their own named after them.
  const showWorkspace = mode === 'signUp' && !hideWorkspaceName && firstAccount
  const showEmailInput = mode !== 'verify'
  const emailDisabled = mode === 'reset'

  const submitLabel =
    mode === 'signIn'
      ? 'Sign in'
      : mode === 'signUp'
        ? 'Create account'
        : mode === 'forgot'
          ? 'Send reset code'
          : mode === 'reset'
            ? 'Set new password'
            : 'Verify email'

  // Desktop shell renders a minimal launcher. Every sign-in method lives in
  // the system browser (see startDesktopHandoff), so one door replaces the
  // whole in-window form. The real form (with sign-up) is shown
  // in the browser at `/auth/desktop`, where `isDesktop()` is false.
  if (isDesktop()) {
    return (
      <Stack align="center" justify="center" gap={4} padding={6} minHeight="100vh">
        {intro}
        <Stack width={380}>
          <Card tone="quiet" padding={8}>
            <Stack gap={4} align="center">
              <Text as="h1" size="2xl" weight="semibold" lineHeight="none" align="center">
                Sign in to Statecraft
              </Text>
              <Text as="p" size="sm" lineHeight="normal" tone="secondary" align="center">
                {`Statecraft opens your browser so you can sign in with ${desktopSignInMethods(showGoogle, showGithub)}. Then it brings you back here.`}
              </Text>
              <Button variant="primary" fullWidth onClick={startDesktopHandoff} disabled={submitting}>
                {submitting ? 'Opening…' : info ? 'Reopen browser' : 'Continue in browser'}
              </Button>
              {info && (
                <Text as="div" size="xs" mono tone="secondary" align="center">
                  {info}
                </Text>
              )}
              {error && (
                <Text as="div" size="xs" mono tone="error" align="center">
                  {error}
                </Text>
              )}
            </Stack>
          </Card>
        </Stack>
      </Stack>
    )
  }

  return (
    <Stack align="center" justify="center" gap={4} padding={6} minHeight="100vh">
      {intro}
      <Stack width={380}>
        <Card tone="quiet" padding={8}>
          <Stack as="form" onSubmit={onSubmit} gap={4.5}>
            <Stack gap={2}>
              <Text as="h1" size="2xl" weight="semibold" lineHeight="none">
                {headlineFor[mode]}
              </Text>
              {mode === 'signUp' && firstAccount && (
                <Text as="p" size="sm" lineHeight="normal" tone="secondary">
                  You are the first person on this server, so your account will be its admin.
                </Text>
              )}
              {mode === 'forgot' && (
                <Text as="p" size="sm" lineHeight="normal" tone="secondary">
                  Enter the email address you signed up with. You will get a code to set a
                  new password.
                </Text>
              )}
              {mode === 'reset' && (
                <Text as="p" size="sm" lineHeight="normal" tone="secondary">
                  A code has been sent to <strong>{email}</strong>. It works for 15
                  minutes.
                </Text>
              )}
              {mode === 'verify' && (
                <Text as="p" size="sm" lineHeight="normal" tone="secondary">
                  A code has been sent to <strong>{email}</strong>. It works for 15
                  minutes.
                </Text>
              )}
            </Stack>
            <Stack gap={3.5}>
              {(mode === 'signIn' || (mode === 'signUp' && !passwordOnlySignUp)) &&
                (showGoogle || showGithub) && (
                <>
                  <Stack gap={2}>
                    {showGoogle && (
                      <Button fullWidth onClick={() => handleOAuth('google')} disabled={submitting}>
                        <GoogleMark size={16} />
                        Continue with Google
                      </Button>
                    )}
                    {showGithub && (
                      <Button fullWidth onClick={() => handleOAuth('github')} disabled={submitting}>
                        <GithubMark size={16} />
                        Continue with GitHub
                      </Button>
                    )}
                  </Stack>
                  <Divider label="or" />
                </>
              )}
              {showName && (
                <Field label="Name">
                  <Input
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoComplete="name"
                  />
                </Field>
              )}
              {showWorkspace && (
                <Field label="Workspace name">
                  <Input
                    value={displayedWorkspaceName}
                    onChange={(e) => {
                      setWorkspaceNameTouched(true)
                      setWorkspaceName(e.target.value)
                    }}
                    autoComplete="off"
                  />
                </Field>
              )}
              {showEmailInput && (
                <Field label="Email">
                  <Input
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoComplete="email"
                    disabled={emailDisabled}
                  />
                </Field>
              )}
              {showCode && (
                <Field label={mode === 'verify' ? 'Verification code' : 'Reset code'}>
                  <Input
                    mono
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    value={verificationCode}
                    onChange={(e) => setVerificationCode(e.target.value.replace(/\s+/g, ''))}
                  />
                </Field>
              )}
              {showPassword && (
                <Field label={mode === 'reset' ? 'New password' : 'Password'}>
                  <Input
                    type="password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={mode === 'signIn' ? 'current-password' : 'new-password'}
                  />
                </Field>
              )}
              {info && (
                <Text as="div" size="xs" mono tone="success">
                  {info}
                </Text>
              )}
              {error && (
                <Text as="div" size="xs" mono tone="error">
                  {error}
                </Text>
              )}
            </Stack>
            <Stack gap={4} align="center">
              <Button type="submit" variant="primary" fullWidth disabled={submitting}>
                {submitting ? '…' : submitLabel}
              </Button>
              {mode === 'signIn' && options?.passwordReset === true && (
                <Button variant="link" size="sm" onClick={() => switchMode('forgot')}>
                  Forgot your password?
                </Button>
              )}
              {mode === 'signUp' && (
                <Button variant="link" size="sm" onClick={() => switchMode('signIn')}>
                  Already have an account? Sign in
                </Button>
              )}
              {mode === 'signIn' && canSignUp && (
                <Button variant="link" size="sm" onClick={() => switchMode('signUp')}>
                  New here? Create an account
                </Button>
              )}
              {mode === 'signIn' && options !== undefined && !canSignUp && (
                <Text as="p" size="xs" tone="secondary" align="center" lineHeight="normal">
                  New to this server? Ask your team for an invite link.
                </Text>
              )}
              {mode === 'verify' && (
                <Button variant="link" size="sm" onClick={handleResendVerification} disabled={submitting}>
                  Resend code
                </Button>
              )}
              {(mode === 'forgot' || mode === 'reset' || mode === 'verify') && (
                <Button variant="link" size="sm" onClick={() => switchMode('signIn')}>
                  ← Back to sign in
                </Button>
              )}
            </Stack>
          </Stack>
        </Card>
      </Stack>
    </Stack>
  )
}

/** The sign-in methods this server offers, as a phrase for the desktop launcher. */
function desktopSignInMethods(google: boolean, github: boolean): string {
  const methods = ['your email and password']
  if (google) methods.push('Google')
  if (github) methods.push('GitHub')
  if (methods.length === 1) return methods[0]
  return `${methods.slice(0, -1).join(', ')} or ${methods[methods.length - 1]}`
}
