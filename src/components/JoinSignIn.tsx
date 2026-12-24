import { useEffect } from 'react'
import { useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { SignInScreen } from './SignInScreen'
import { rememberAutoAccept } from '../lib/inviteLinks'
import { Card, Heading, Stack, Text } from '../ui'

/**
 * The signed-out half of a team join link.
 *
 * Rendered by `AuthGate` — above the router, so there are no route params and
 * the token comes from the path. `AuthGate` sits inside `BackendAuthProvider`,
 * so this unauthenticated `useQuery` works before there's a session.
 *
 * Two things it fixes for a link pasted into Slack, where most clicks come from
 * people with no Statecraft account:
 *
 * - The visitor sees which workspace they're joining, instead of a bare sign-in
 *   form with no context.
 * - `redirectTo` carries the destination through OAuth. Password sign-in
 *   already resumes on the same path because `AuthGate` swaps components in
 *   place without touching the URL; Google and GitHub navigate away and would
 *   otherwise come back to the root.
 */
export function JoinSignIn({ token }: { token: string }) {
  const link = useQuery(api.workspaces.lookupJoinLink, { token })
  useEffect(() => rememberAutoAccept(token), [token])

  // A dead link is not a reason to push someone into a sign-up they didn't
  // come here for. Say so and stop.
  if (link === null) {
    return (
      <Stack align="center" justify="center" padding={6} minHeight="100vh">
        <Stack width={380} maxWidth="100%">
          <Card tone="quiet" padding={8}>
            <Stack gap={3} align="center">
              <Heading level={2} as="h1">
                Link no longer works
              </Heading>
              <Text as="p" size="sm" lineHeight="normal" tone="secondary" align="center">
                This invite link has been revoked or replaced. Ask whoever sent it
                for the current one.
              </Text>
            </Stack>
          </Card>
        </Stack>
      </Stack>
    )
  }

  const intro = link ? (
    <Stack width={380} maxWidth="100%" gap={1} align="center">
      <Text as="p" weight="medium" align="center">
        Join {link.workspaceName}
      </Text>
      <Text as="p" size="sm" tone="secondary" align="center">
        Create an account, or sign in, to join as {link.role === 'editor' ? 'an editor' : 'a viewer'}.
      </Text>
    </Stack>
  ) : undefined

  return (
    <SignInScreen
      redirectTo={window.location.pathname + window.location.search}
      hideWorkspaceName
      intro={intro}
      signUpToken={token}
      passwordOnlySignUp
    />
  )
}
