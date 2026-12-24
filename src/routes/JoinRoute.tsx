import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { takeAutoAccept } from '../lib/inviteLinks';
import { Button, Card, Heading, Row, Stack, Text } from '../ui';

const ROLE_BLURB: Record<string, string> = {
  editor: 'You will be able to create and edit projects.',
  viewer: 'You will be able to read and comment, but not edit.',
};

export function JoinRoute() {
  const { token } = useParams({ from: '/join/$token' });
  const navigate = useNavigate();
  const link = useQuery(api.workspaces.lookupJoinLink, { token });
  const redeem = useMutation(api.workspaces.redeemJoinLink);
  const [submitting, setSubmitting] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  // `SignInScreen`'s sign-up form stashes a workspace name for `IndexRedirect`
  // to consume. Someone arriving here is joining an existing workspace, so
  // that value is dead — once they join, `workspaces.list` is non-empty and
  // `IndexRedirect` never runs `ensurePersonal`.
  useEffect(() => {
    sessionStorage.removeItem('statecraft:pendingWorkspaceName');
  }, []);

  // Someone who opened this link signed out has just signed in or signed up
  // for it. Join for them rather than asking again.
  const autoTried = useRef(false);
  useEffect(() => {
    if (!link || autoTried.current) return;
    autoTried.current = true;
    if (takeAutoAccept(token)) void handleJoin();
    // handleJoin is recreated each render; the ref makes this run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, token]);

  const handleJoin = async () => {
    setSubmitting(true);
    clearError();
    try {
      const workspaceId = await redeem({ token });
      navigate({
        to: '/w/$workspaceId',
        params: { workspaceId },
        replace: true,
      });
    } catch (err) {
      handleError(err, 'Could not join this workspace');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Stack width="100%" maxWidth="28rem">
        <Card tone="quiet" padding={8}>
          {link === undefined ? (
            <Text as="p" tone="secondary" align="center">Checking link…</Text>
          ) : link === null ? (
            <Stack gap={4} align="center">
              <Heading level={2} as="h1">Link no longer works</Heading>
              <Text as="p" tone="secondary" align="center">
                This invite link has been revoked or replaced. Ask whoever sent it
                for the current one.
              </Text>
              <Button asChild>
                <Link to="/">Go home</Link>
              </Button>
            </Stack>
          ) : (
            <Stack gap={6}>
              <Stack gap={2} align="center">
                <Heading level={2} as="h1">Join {link.workspaceName}</Heading>
                <Text as="p" tone="secondary" align="center">
                  You will join as a <strong>{link.role}</strong>.{' '}
                  {ROLE_BLURB[link.role]}
                </Text>
              </Stack>

              {error && <ErrorBanner error={error} onDismiss={clearError} />}

              <Row gap={2} justify="center">
                <Button asChild>
                  <Link to="/">Cancel</Link>
                </Button>
                <Button variant="primary" onClick={handleJoin} disabled={submitting}>
                  {submitting ? 'Joining…' : `Join ${link.workspaceName}`}
                </Button>
              </Row>
            </Stack>
          )}
        </Card>
      </Stack>
    </Stack>
  );
}
