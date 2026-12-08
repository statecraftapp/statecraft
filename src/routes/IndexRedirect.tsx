import { useEffect, useRef } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { useNavigate } from '@tanstack/react-router';
import { api } from '../../convex/_generated/api';
import { Stack, Text } from '../ui';

export function IndexRedirect() {
  const workspaces = useQuery(api.workspaces.list);
  const ensurePersonal = useMutation(api.workspaces.ensurePersonal);
  const navigate = useNavigate();
  const ensuredRef = useRef(false);

  useEffect(() => {
    if (workspaces === undefined) return;
    if (workspaces.length === 0) {
      if (!ensuredRef.current) {
        ensuredRef.current = true;
        const pending = sessionStorage.getItem('statecraft:pendingWorkspaceName');
        sessionStorage.removeItem('statecraft:pendingWorkspaceName');
        ensurePersonal(pending ? { name: pending } : {}).catch(console.error);
      }
      return;
    }
    navigate({
      to: '/w/$workspaceId',
      params: { workspaceId: workspaces[0]._id },
      replace: true,
    });
  }, [workspaces, ensurePersonal, navigate]);

  return (
    <Stack minHeight="100vh" align="center" justify="center">
      <Text tone="secondary">Loading…</Text>
    </Stack>
  );
}
