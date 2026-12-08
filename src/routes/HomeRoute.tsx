import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate, useParams } from '@tanstack/react-router';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { AppShell } from '../components/AppShell';
import { ErrorBanner } from '../components/ErrorBanner';
import { Home } from '../components/Home';
import { isSelectableDesignSystem } from '../adapters/designSystemVisibility';
import { useErrorState } from '../hooks/useErrorState';
import { runtimeConfig } from '../lib/runtimeConfig';
import { Band, Button, Card, Eyebrow, Row, Stack, Text } from '../ui';

export function HomeRoute() {
  const firstUse = useFirstUseGate();

  // Render nothing while the answer is unknown. A short blank avoids flashing
  // Projects and then redirecting, and avoids flashing first use at an
  // existing user.
  if (firstUse !== false) return null;

  return (
    <AppShell>
      {/* Local mode has one user, so nobody can send an invite. */}
      {!runtimeConfig().localMode && <PendingInvitesBanner />}
      <Stack grow scroll>
        <Home />
      </Stack>
    </AppShell>
  );
}

/**
 * Sends a workspace with no design system to first use.
 *
 * Returns `undefined` while undecided, `true` once redirecting, `false` when
 * Projects should render.
 *
 * Three things this deliberately does not do:
 *
 * - It does not read `useDesignSystem().adapters`. Those fill only after async
 *   resolution (pending rows, network fetches for npm/bundle-backed systems),
 *   so `adapters.length === 0` is briefly true on a cold load even for a
 *   workspace full of them, which would flash first use at existing users.
 *   `listSlimForWorkspace` is a direct query, already subscribed by
 *   `useSyncWorkspaceDesignSystems`, so Convex dedupes it.
 * - It does not use `listForWorkspace`, which joins the YAML bodies back on.
 * - It does not gate any route but this one. The completion email deep-links to
 *   `/design-system-import/$runId`, and a workspace-wide gate would bounce that
 *   straight back here: the run has not published yet, so there is still no
 *   design system.
 *
 * No dismissal flag: the gate is stateless, so it stops firing the moment a
 * design system exists and cannot get stuck on either side.
 */
function useFirstUseGate(): boolean | undefined {
  const { workspaceId } = useParams({ from: '/w/$workspaceId' });
  const navigate = useNavigate();
  const rows = useQuery(api.designSystems.listSlimForWorkspace, {
    workspaceId: workspaceId as Id<'workspaces'>,
  });

  // PR-review ephemerals and component-edit previews are real rows the user
  // never chose; counting them would read as "has a design system".
  const needsFirstUse = rows === undefined ? undefined : !rows.some(isSelectableDesignSystem);

  useEffect(() => {
    if (!needsFirstUse) return;
    void navigate({
      to: '/w/$workspaceId/start',
      params: { workspaceId },
      replace: true,
    });
  }, [needsFirstUse, navigate, workspaceId]);

  return needsFirstUse;
}

function PendingInvitesBanner() {
  const invites = useQuery(api.workspaces.invitesForMe);
  const accept = useMutation(api.workspaces.acceptInvite);
  const navigate = useNavigate();
  const [working, setWorking] = useState<string | null>(null);
  const { error, handleError, clearError } = useErrorState();

  if (!invites || invites.length === 0) return null;

  const handleAccept = async (token: string) => {
    setWorking(token);
    clearError();
    try {
      const workspaceId = await accept({ token });
      navigate({ to: '/w/$workspaceId', params: { workspaceId } });
    } catch (err) {
      handleError(err, 'Failed to accept invite');
    } finally {
      setWorking(null);
    }
  };

  return (
    <Band>
      <Stack align="center">
        <Stack gap={2} width="100%" maxWidth={1200}>
          <Eyebrow>
            {invites.length === 1 ? 'Pending invite' : `Pending invites (${invites.length})`}
          </Eyebrow>
          {error && <ErrorBanner error={error} onDismiss={clearError} />}
          <Stack gap={2}>
            {invites.map((inv) => (
              <Card key={inv._id} paddingY={3} paddingX={4}>
                <Row justify="between" gap={3}>
                  <Text size="base" as="div">
                    <strong>{inv.inviter?.name || inv.inviter?.email || 'Someone'}</strong> invited
                    you to join <strong>{inv.workspace?.name ?? '(unknown workspace)'}</strong> as{' '}
                    <em>{inv.role}</em>.
                  </Text>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => handleAccept(inv.token)}
                    disabled={working === inv.token || !inv.workspace}
                  >
                    {working === inv.token ? 'Joining…' : 'Accept'}
                  </Button>
                </Row>
              </Card>
            ))}
          </Stack>
        </Stack>
      </Stack>
    </Band>
  );
}
