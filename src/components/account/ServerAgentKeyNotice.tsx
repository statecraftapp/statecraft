import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAction } from '../../../server/runtime/react';
import { api } from '../../../convex/_generated/api';
import { useErrorState } from '../../hooks/useErrorState';
import { desktopAppLink } from '../../lib/desktop';
import { canManageLocalMachine } from '../../lib/localMachine';
import { isMacPlatform } from '../../lib/platformKeys';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, Card, CopyField, Divider, Input, Row, Stack, Text, TextLink } from '../../ui';
import { ErrorBanner } from '../ErrorBanner';

/**
 * Upfront inline gate for agent screens whose model step runs on the server
 * when no local coding agent can be launched from this window (`route === 'needsKey'`).
 *
 * Lets the user paste and encrypt an Anthropic API key in place (unlocking the
 * form immediately), open the same screen in the macOS desktop app to use a
 * local coding agent, or copy an optional `statecraft mcp` terminal prompt.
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
  const setKey = useAction(api.agentKeys.setKey);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const localMachine = canManageLocalMachine();
  const localMode = runtimeConfig().localMode;
  const mac = isMacPlatform();
  const origin = runtimeConfig().editorOrigin ?? window.location.origin;
  const mcpSetupCmd = localMode
    ? 'statecraft mcp install'
    : `statecraft login --server ${origin} && statecraft mcp install`;

  const handleSave = async () => {
    const trimmed = value.trim();
    if (!trimmed.startsWith('sk-ant-')) return;
    setBusy(true);
    clearError();
    try {
      await setKey({ apiKey: trimmed });
      setValue('');
    } catch (e) {
      handleError(e, 'Could not save Anthropic API key');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      tone="raised"
      padding={4}
      title={
        localMachine
          ? 'Install a coding agent or add an Anthropic API key'
          : 'Add an Anthropic API key to run this in the browser'
      }
    >
      <Stack gap={3}>
        <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
          {localMachine
            ? `Install Claude Code or Codex CLI on this computer to run ${featureLabel} with your coding agent, or paste an Anthropic API key below.`
            : `A web browser cannot launch Claude Code or Codex on your computer, so ${featureLabel} runs on this server and needs an Anthropic API key. Paste a key below (stored encrypted)${mac ? ', or open Statecraft in the macOS desktop app to use your local coding agent without a key' : ''}.`}
        </Text>

        <Row gap={2} wrap>
          <Stack grow minWidth={220}>
            <Input
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleSave();
                }
              }}
              placeholder="sk-ant-…"
              autoComplete="off"
              aria-label="Anthropic API key"
            />
          </Stack>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            disabled={busy || !value.trim().startsWith('sk-ant-')}
          >
            {busy ? 'Saving…' : 'Save key'}
          </Button>
        </Row>

        {error ? <ErrorBanner error={error} onDismiss={clearError} compact /> : null}

        {(!localMachine || mcpPrompt) ? (
          <Stack gap={2.5}>
            <Divider label="No API key?" />
            {mcpPrompt ? (
              <Stack gap={2}>
                <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                  Connect your coding agent in a terminal with <code>{mcpSetupCmd}</code>, then run
                  it in your repository checkout:
                </Text>
                <CopyField size="sm" label="Ask your coding agent" value={mcpPrompt} />
              </Stack>
            ) : null}
            {!localMachine ? (
              <Row justify="between" gap={2} wrap>
                <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                  <TextLink asChild>
                    <Link to="/account/desktop">
                      See what works in this browser vs. on your computer
                    </Link>
                  </TextLink>
                </Text>
                {mac && desktopPath ? (
                  <Button asChild size="sm" variant="secondary">
                    <a href={desktopAppLink(desktopPath)}>Open in the desktop app</a>
                  </Button>
                ) : null}
              </Row>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}
