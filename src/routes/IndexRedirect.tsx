import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '../../server/runtime/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../backend/_generated/api';
import { runtimeConfig } from '../lib/runtimeConfig';
import { ErrorBanner } from '../components/ErrorBanner';
import { useErrorState } from '../hooks/useErrorState';
import { Button, Card, Heading, Row, Stack, Text } from '../ui';

export function IndexRedirect() {
  const workspaces = useQuery(api.workspaces.list);
  // On a new team server, the first admin goes to Server setup once.
  const serverAdmin = useQuery(api.serverSetup.viewer, runtimeConfig().localMode ? 'skip' : {});
  // Someone invited by email who signed up without the link has no workspace
  // yet. Offer the invite rather than making them an empty one of their own.
  const invites = useQuery(api.workspaces.invitesForMe, runtimeConfig().localMode ? 'skip' : {});
  const ensurePersonal = useMutation(api.workspaces.ensurePersonal);
  const navigate = useNavigate();
  const ensuredRef = useRef(false);

  useEffect(() => {
    if (workspaces === undefined) return;
    if (workspaces.length === 0) {
      if (!runtimeConfig().localMode && (invites === undefined || invites.length > 0)) return;
      if (!ensuredRef.current) {
        ensuredRef.current = true;
        const pending = sessionStorage.getItem('statecraft:pendingWorkspaceName');
        sessionStorage.removeItem('statecraft:pendingWorkspaceName');
        ensurePersonal(pending ? { name: pending } : {}).catch(console.error);
      }
      return;
    }
    if (!runtimeConfig().localMode) {
      if (serverAdmin === undefined) return;
      if (serverAdmin.isAdmin && !serverAdmin.setupVisited) {
        navigate({ to: '/server', replace: true });
        return;
      }
    }
    navigate({
      to: '/w/$workspaceId',
      params: { workspaceId: workspaces[0]._id },
      replace: true,
    });
  }, [workspaces, serverAdmin, invites, ensurePersonal, navigate]);

  if (workspaces?.length === 0 && invites && invites.length > 0) {
    return <InvitesForNewcomer invites={invites} />;
  }

  return (
    <Stack minHeight="100vh" align="center" justify="center">
      <Text tone="secondary">Loading…</Text>
    </Stack>
  );
}

type Invite = NonNullable<ReturnType<typeof useQuery<typeof api.workspaces.invitesForMe>>>[number];

function InvitesForNewcomer({ invites }: { invites: Invite[] }) {
  const accept = useMutation(api.workspaces.acceptInvite);
  const ensurePersonal = useMutation(api.workspaces.ensurePersonal);
  const navigate = useNavigate();
  const [working, setWorking] = useState<string | null>(null);
  const { error, handleError, clearError } = useErrorState();

  // The invites stay pending, so they still show on the first-use screen.
  const ownWorkspace = async () => {
    setWorking('own');
    clearError();
    try {
      await ensurePersonal({});
      // workspaces.list updates and IndexRedirect sends them on.
    } catch (err) {
      handleError(err, 'Could not create your workspace');
      setWorking(null);
    }
  };

  const join = async (token: string) => {
    setWorking(token);
    clearError();
    try {
      const workspaceId = await accept({ token });
      navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true });
    } catch (err) {
      handleError(err, 'Could not join this workspace');
      setWorking(null);
    }
  };

  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Stack width="100%" maxWidth="28rem">
        <Card tone="quiet" padding={8}>
          <Stack gap={6}>
            <Heading level={2} as="h1">
              {invites.length === 1 ? 'You have been invited' : 'You have been invited to these workspaces'}
            </Heading>
            {error && <ErrorBanner error={error} onDismiss={clearError} />}
            <Stack gap={4}>
              {invites.map((inv) => (
                <Row key={inv._id} justify="between" gap={3}>
                  <Text as="p">
                    {inv.inviter?.name || inv.inviter?.email || 'Someone'} invited you to{' '}
                    <strong>{inv.workspace?.name ?? 'a workspace'}</strong> as{' '}
                    {inv.role === 'editor' ? 'an editor' : 'a viewer'}.
                  </Text>
                  <Button
                    variant="primary"
                    onClick={() => join(inv.token)}
                    disabled={working !== null || !inv.workspace}
                  >
                    {working === inv.token ? 'Joining…' : 'Join'}
                  </Button>
                </Row>
              ))}
            </Stack>
            <Button variant="link" size="sm" onClick={ownWorkspace} disabled={working !== null}>
              {working === 'own' ? 'Creating…' : 'Create my own workspace instead'}
            </Button>
          </Stack>
        </Card>
      </Stack>
    </Stack>
  );
}
