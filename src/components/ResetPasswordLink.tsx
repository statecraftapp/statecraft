import { FormEvent, useState } from 'react'
import { useAction, useQuery } from '../../server/runtime/react'
import { useAuthActions } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { Button, Card, Field, Input, Stack, Text } from '../ui'

/**
 * The page a reset link opens (`/reset-password/$token`). A server admin made
 * the link on the Server setup page because the server cannot send reset
 * emails. The person chooses a new password here and is signed in with it.
 *
 * Rendered by `AuthGate` whether or not anyone is signed in, because the link
 * may be opened in a browser that is signed in as someone else.
 */
export function ResetPasswordLink({ token }: { token: string }) {
  const link = useQuery(api.passwordResetLinks.lookup, { token })
  const redeem = useAction(api.passwordResetLinks.redeem)
  const { signIn } = useAuthActions()
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setSubmitting(true)
    setError(null)
    try {
      const email = await redeem({ token, newPassword: password })
      const form = new FormData()
      form.set('email', email)
      form.set('password', password)
      form.set('flow', 'signIn')
      await signIn('password', form)
      window.location.replace('/')
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      const message = /"message":"((?:[^"\\]|\\.)*)"/.exec(raw)
      setError(message ? JSON.parse(`"${message[1]}"`) : 'Could not set your password. Try again.')
      setSubmitting(false)
    }
  }

  return (
    <Stack align="center" justify="center" padding={6} minHeight="100vh">
      <Stack width={380} maxWidth="100%">
        <Card tone="quiet" padding={8}>
          {link === undefined ? (
            <Text as="p" tone="secondary" align="center">
              Checking link…
            </Text>
          ) : link === null ? (
            <Stack gap={3} align="center">
              <Text as="h1" size="2xl" weight="semibold" lineHeight="none" align="center">
                Link no longer works
              </Text>
              <Text as="p" size="sm" lineHeight="normal" tone="secondary" align="center">
                This link has expired or has already been used. Ask whoever runs this server for a new one.
              </Text>
            </Stack>
          ) : (
            <Stack as="form" onSubmit={onSubmit} gap={4.5}>
              <Stack gap={2}>
                <Text as="h1" size="2xl" weight="semibold" lineHeight="none">
                  Choose a new password
                </Text>
                <Text as="p" size="sm" lineHeight="normal" tone="secondary">
                  For <strong>{link.email}</strong>. You will be signed out everywhere else.
                </Text>
              </Stack>
              <Field label="New password">
                <Input
                  type="password"
                  required
                  minLength={8}
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="new-password"
                />
              </Field>
              {error && (
                <Text as="div" size="xs" mono tone="error">
                  {error}
                </Text>
              )}
              <Button type="submit" variant="primary" fullWidth disabled={submitting}>
                {submitting ? '…' : 'Set password and sign in'}
              </Button>
            </Stack>
          )}
        </Card>
      </Stack>
    </Stack>
  )
}
