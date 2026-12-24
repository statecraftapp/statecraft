import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { takeAutoAccept } from '../lib/inviteLinks';
import { Button, Callout, Card, Heading, Row, Stack, Text } from '../ui';

export function InviteRoute() {
  const { token } = useParams({ from: '/invite/$token' });
  const navigate = useNavigate();
  const me = useQuery(api.users.me);
  const invite = useQuery(api.workspaces.lookupInvite, { token });
  const accept = useMutation(api.workspaces.acceptInvite);
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  // Someone who opened this invite signed out has just signed in or signed up
  // for it. Accept for them, unless they used a different address, which the
  // page below points out.
  const autoTried = useRef(false);
  useEffect(() => {
    if (!invite || !me || autoTried.current) return;
    autoTried.current = true;
    if (!takeAutoAccept(token)) return;
    const sameAddress = me.email?.trim().toLowerCase() === invite.email.trim().toLowerCase();
    if (!invite.acceptedAt && invite.workspace && sameAddress) void handleAccept();
    // handleAccept is recreated each render; the ref makes this run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [invite, me, token]);

  const handleAccept = async () => {
    setSubmitting(true);
    clearError();
    try {
      const workspaceId = await accept({ token });
      navigate({
        to: '/w/$workspaceId',
        params: { workspaceId },
        replace: true,
      });
    } catch (err) {
      handleError(err, 'Failed to accept invite');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Stack width="100%" maxWidth="28rem">
        <Card tone="quiet" padding={8}>
          {invite === undefined ? (
            <Text as="p" tone="secondary" align="center">Looking up invite…</Text>
          ) : invite === null ? (
            <Stack gap={4} align="center">
              <Heading level={2} as="h1">Invite not found</Heading>
              <Text as="p" tone="secondary" align="center">
                This invite link is invalid or has been revoked.
              </Text>
              <Button asChild>
                <Link to="/">Go home</Link>
              </Button>
            </Stack>
          ) : invite.acceptedAt ? (
            <Stack gap={4} align="center">
              <Heading level={2} as="h1">Invite already used</Heading>
              <Text as="p" tone="secondary" align="center">
                This link has already been accepted.
              </Text>
              <Button variant="primary" asChild>
                <Link to="/">Go home</Link>
              </Button>
            </Stack>
          ) : !invite.workspace ? (
            <Stack gap={4} align="center">
              <Heading level={2} as="h1">Workspace unavailable</Heading>
              <Text as="p" tone="secondary" align="center">
                The workspace for this invite no longer exists.
              </Text>
              <Button asChild>
                <Link to="/">Go home</Link>
              </Button>
            </Stack>
          ) : (
            <Stack gap={6}>
              <Stack gap={2} align="center">
                <Heading level={2} as="h1">
                  Join {invite.workspace.name}
                </Heading>
                <Text as="p" tone="secondary" align="center">
                  {invite.inviter?.name || invite.inviter?.email || 'Someone'} invited{' '}
                  <strong>{invite.email}</strong> as a <strong>{invite.role}</strong>.
                </Text>
              </Stack>

              {me?.email && me.email !== invite.email && (
                <Callout
                  tone="warning"
                  size="sm"
                  title={
                    <>
                      You are signed in as {me.email}, but this invite was for {invite.email}.
                      Accepting adds the account you are signed in with.
                    </>
                  }
                />
              )}

              {error && <ErrorBanner error={error} onDismiss={clearError} />}

              <Row gap={2} justify="center">
                <Button asChild>
                  <Link to="/">Decline</Link>
                </Button>
                <Button variant="primary" onClick={handleAccept} disabled={submitting}>
                  {submitting ? 'Joining…' : 'Accept invite'}
                </Button>
              </Row>
            </Stack>
          )}
        </Card>
      </Stack>
    </Stack>
  );
}
