import { Link } from '@tanstack/react-router';
import { Button, Heading, Stack, Text } from '../ui';

export function NoWorkspaceAccess() {
  return (
    <Stack align="center" justify="center" gap={6} padding={8} minHeight="100vh">
      <Stack align="center" gap={4}>
        <Heading level={2} as="h1" weight="medium">
          You don't have access to this workspace
        </Heading>
        <Text as="p" tone="secondary" size="md" lineHeight="normal" maxWidth={480} align="center">
          It may have been deleted, or you may have been removed from it. If
          someone shared a link with you, ask them to re-invite you.
        </Text>
      </Stack>
      <Button variant="primary" asChild>
        <Link to="/">Go to your workspaces</Link>
      </Button>
    </Stack>
  );
}
