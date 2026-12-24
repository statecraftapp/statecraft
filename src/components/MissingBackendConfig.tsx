import { CodeBlock, Heading, Stack, Text } from '../ui'

export function MissingBackendConfig() {
  return (
    <Stack align="center" justify="center" padding={8} minHeight="100vh">
      <Stack maxWidth={560} gap={4}>
        <Heading level={1}>The editor cannot find its backend</Heading>
        <Text as="p" lineHeight="relaxed" tone="tertiary">
          <code>VITE_BACKEND_URL</code> is not set. To run the editor with hot
          reload, start the local backend from the project root:
        </Text>
        <CodeBlock>npm run local -- --backend-only</CodeBlock>
        <Text as="p" lineHeight="relaxed" tone="tertiary">
          Then add <code>VITE_BACKEND_URL=http://127.0.0.1:3290</code> to{' '}
          <code>.env.local</code> and restart the dev server. To run the whole
          stack instead, use <code>npm run local</code> and open{' '}
          <code>http://editor.localhost:6310</code>. See CONTRIBUTING.md for
          details.
        </Text>
      </Stack>
    </Stack>
  )
}
