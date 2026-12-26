import { Link } from '@tanstack/react-router';
import { desktopAppLink } from '../../lib/desktop';
import { canManageLocalMachine } from '../../lib/localMachine';
import { isMacPlatform } from '../../lib/platformKeys';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, Card, CopyField, Divider, Row, Stack, Text, TextLink } from '../../ui';
import { LlmKeyForm } from './LlmKeyForm';
import { useAnthropicKeyReady } from './useAnthropicKeyReady';

/**
 * Upfront inline gate for agent screens whose model step runs on the server
 * when no local coding agent can be launched from this window (`route === 'needsKey'`).
 *
 * Lets the user configure a personal LLM provider in place (unlocking the form
 * immediately), open the same screen in the macOS desktop app to use a local
 * coding agent, or copy an optional `statecraft mcp` terminal prompt.
 */
export function ServerAgentKeyNotice({
  featureLabel,
  desktopPath,
  mcpPrompt,
}: {
  featureLabel: string;
  desktopPath?: string;
  mcpPrompt?: string;
}) {
  const { allowPrivateBaseUrl, loading } = useAnthropicKeyReady();
  const localMachine = canManageLocalMachine();
  const localMode = runtimeConfig().localMode;
  const mac = isMacPlatform();
  const origin = runtimeConfig().editorOrigin ?? window.location.origin;
  const mcpSetupCmd = localMode
    ? 'statecraft mcp install'
    : `statecraft login ${origin} && statecraft mcp install`;

  return (
    <Card
      tone="raised"
      padding={4}
      title={
        localMachine
          ? 'Install a coding agent or add an LLM API key'
          : 'Add an LLM API key to run this in the browser'
      }
    >
      <Stack gap={3}>
        <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
          {localMachine
            ? `Install Claude Code or Codex CLI on this computer to run ${featureLabel} with your coding agent, or configure an LLM provider below.`
            : `A web browser cannot launch Claude Code or Codex on your computer, so ${featureLabel} runs on this server and needs an LLM API key. Configure a provider below (keys are stored encrypted)${mac ? ', or open Statecraft in the macOS desktop app to use your local coding agent without a key' : ''}.`}
        </Text>

        {!loading ? <LlmKeyForm allowPrivateBaseUrl={allowPrivateBaseUrl} compact /> : null}

        {!localMachine && mac && desktopPath ? (
          <Row gap={2} wrap>
            <Button size="sm" asChild>
              <a href={desktopAppLink(desktopPath)}>Open in desktop app</a>
            </Button>
          </Row>
        ) : null}

        {mcpPrompt ? (
          <Stack gap={2.5}>
            <Divider label="Or run from your terminal" />
            <Text as="p" size="xs" tone="secondary" lineHeight="normal">
              Connect your coding agent with <code>{mcpSetupCmd}</code>, then ask:
            </Text>
            <CopyField size="sm" label="Ask your coding agent" value={mcpPrompt} />
          </Stack>
        ) : null}

        <Text as="p" size="xs" tone="secondary">
          Manage saved providers anytime in{' '}
          <TextLink asChild>
            <Link to="/account/integrations">Account → Integrations</Link>
          </TextLink>
          .
        </Text>
      </Stack>
    </Card>
  );
}
