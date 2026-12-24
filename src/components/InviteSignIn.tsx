import { useEffect } from 'react'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { SignInScreen } from './SignInScreen'
import { rememberAutoAccept } from '../lib/inviteLinks'
import { Card, Heading, Stack, Text } from '../ui'

/**
 * The signed-out half of an email invite link (`/invite/$token`). Shows who
 * invited the person and to what, fills in the invited address, and opens on
 * "Create an account". The token goes with a password sign-up, so a server
 * that only accepts invited people lets them in, and `redirectTo` brings
 * GitHub and Google sign-ins back here. `InviteRoute` then accepts the invite
 * without asking again.
 */
export function InviteSignIn({ token }: { token: string }) {
  const invite = useQuery(api.workspaces.lookupInvite, { token })
  useEffect(() => rememberAutoAccept(token), [token])

  // A used invite has done its job. The person most likely has an account
  // already, so let them sign in.
  if (invite?.acceptedAt) {
    return (
      <SignInScreen
        intro={
          <Text as="p" size="sm" tone="secondary" align="center">
            This invite has already been used. Sign in to open the workspace.
          </Text>
        }
      />
    )
  }

  if (invite === null || (invite && !invite.workspace)) {
    return (
      <Stack align="center" justify="center" padding={6} minHeight="100vh">
        <Stack width={380} maxWidth="100%">
          <Card tone="quiet" padding={8}>
            <Stack gap={3} align="center">
              <Heading level={2} as="h1">
                Invite no longer works
              </Heading>
              <Text as="p" size="sm" lineHeight="normal" tone="secondary" align="center">
                This invite has been withdrawn. Ask whoever sent it for a new one.
              </Text>
            </Stack>
          </Card>
        </Stack>
      </Stack>
    )
  }

  const inviter = invite?.inviter?.name || invite?.inviter?.email || 'Someone'
  const intro = invite?.workspace ? (
    <Stack width={380} maxWidth="100%" gap={1} align="center">
      <Text as="p" weight="medium" align="center">
        Join {invite.workspace.name}
      </Text>
      <Text as="p" size="sm" tone="secondary" align="center">
        {inviter} invited you as {invite.role === 'editor' ? 'an editor' : 'a viewer'}.
      </Text>
    </Stack>
  ) : undefined

  return (
    <SignInScreen
      key={invite?.email ?? 'loading'}
      redirectTo={window.location.pathname + window.location.search}
      hideWorkspaceName
      intro={intro}
      signUpToken={token}
      initialEmail={invite?.email}
    />
  )
}
