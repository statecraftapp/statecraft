import { Link } from '@tanstack/react-router';
import { Button, Heading, Stack, Text } from '../ui';
import { runtimeConfig } from '../lib/runtimeConfig';

export function NoWorkspaceAccess() {
  // Local mode has one user who owns every workspace, so a missing workspace was deleted.
  const localMode = runtimeConfig().localMode;
  return (
    <Stack align="center" justify="center" gap={6} padding={8} minHeight="100vh">
      <Stack align="center" gap={4}>
        <Heading level={2} as="h1" weight="medium">
          {localMode ? 'This workspace no longer exists' : "You do not have access to this workspace"}
        </Heading>
        <Text as="p" tone="secondary" size="md" lineHeight="normal" maxWidth={480} align="center">
          {localMode
            ? 'It may have been deleted. Go back to your workspaces to carry on.'
            : 'It may have been deleted, or you may have been removed from it. If someone shared a link with you, ask them to invite you again.'}
        </Text>
      </Stack>
      <Button variant="primary" asChild>
        <Link to="/">Go to your workspaces</Link>
      </Button>
    </Stack>
  );
}
