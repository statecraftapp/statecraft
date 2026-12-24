import { Link } from '@tanstack/react-router';
import { Button, Heading, Stack, Text } from '../ui';

export function NotFoundRoute() {
  return (
    <Stack minHeight="100vh" align="center" justify="center" gap={4} padding={8}>
      <Heading level={1}>404</Heading>
      <Text as="p" tone="secondary" align="center">That page does not exist.</Text>
      <Button asChild variant="primary">
        <Link to="/">Go home</Link>
      </Button>
    </Stack>
  );
}
