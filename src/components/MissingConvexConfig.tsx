import { CodeBlock, Heading, Stack, Text } from '../ui'

export function MissingConvexConfig() {
  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Stack maxWidth={560} gap={4}>
        <Heading level={1}>Convex is not configured yet</Heading>
        <Text as="p" lineHeight="relaxed" tone="tertiary">
          Statecraft now runs on a Convex backend. To finish setup, open a
          terminal in the project root and run:
        </Text>
        <CodeBlock>npx convex dev</CodeBlock>
        <Text as="p" lineHeight="relaxed" tone="tertiary">
          The command will open a browser for login, create a cloud deployment,
          and write <code>VITE_CONVEX_URL</code> to <code>.env.local</code>.
          Restart the dev server once it's done.
        </Text>
      </Stack>
    </Stack>
  )
}
