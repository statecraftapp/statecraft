import { Link } from '@tanstack/react-router';
import { useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import type { Id } from '../../../backend/_generated/dataModel';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { Button, Card, CopyField, Divider, Row, Stack, Text } from '../../ui';
import { useAnthropicKeyReady } from './useAnthropicKeyReady';
import { anthropicKeyGateLede } from '../imports/modeCopy';
import {
  buildMcpImportOneLiner,
  buildMcpJourneyImportOneLiner,
  canManageLocalMachine,
  localSettingsLabel,
} from '../../lib/localMachine';
import { LlmKeyForm } from './LlmKeyForm';

/**
 * Inline LLM API key gate for import screens that Statecraft runs itself.
 *
 * Renders nothing while key status is loading or once either a user BYO
 * provider or an operator server LLM provider is configured. When neither is
 * configured, lets the user configure a personal LLM provider in place, or
 * take a path that needs no key: their own coding agent does the import, they
 * register an existing `statecraft.yaml`, or they pick a prebuilt library.
 */
export function InlineAnthropicKeyGate({
  workspaceId,
  onUsePlainHtml,
  offerManifestPaths = true,
}: {
  workspaceId?: Id<'workspaces'>;
  onUsePlainHtml?: () => void;
  /** True on design-system import screens, false on journey import screens. */
  offerManifestPaths?: boolean;
}) {
  const { loading, ready, allowPrivateBaseUrl } = useAnthropicKeyReady();
  const workspaces = useQuery(api.workspaces.list, workspaceId ? {} : 'skip');

  if (loading || ready) return null;

  const localMachineAvailable = canManageLocalMachine();
  // On a team server the CLI must sign in to this server before it can register MCP.
  const mcpSetupCmd = runtimeConfig().localMode
    ? 'statecraft mcp install'
    : `statecraft login ${runtimeConfig().editorOrigin ?? window.location.origin} && statecraft mcp install`;
  const workspaceRef =
    (workspaceId && workspaces?.find((w) => w._id === workspaceId)?.slug) ||
    workspaceId ||
    undefined;
  const oneLiner = offerManifestPaths
    ? buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1)
    : buildMcpJourneyImportOneLiner({ workspaceRef, workspaceCount: workspaces?.length ?? 1 });

  const hasZeroKeyOptions = Boolean(onUsePlainHtml) || Boolean(workspaceId);

  return (
    <Card
      tone="raised"
      padding={4.5}
      title="Add an LLM API key"
    >
      <Stack gap={3.5}>
        <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
          {anthropicKeyGateLede(runtimeConfig().localMode)} Choose a provider (Anthropic, OpenAI,
          Google Gemini, OpenRouter, or an OpenAI-compatible endpoint). Statecraft stores keys encrypted.
        </Text>

        <LlmKeyForm allowPrivateBaseUrl={allowPrivateBaseUrl} compact />

        {hasZeroKeyOptions ? (
          <Stack gap={3}>
            <Divider label="No API key?" />
            <Stack gap={2}>
              {workspaceId ? (
                <>
                  <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                    Use your own coding agent instead. Connect it with <code>{mcpSetupCmd}</code>
                    {localMachineAvailable ? ` (or ${localSettingsLabel()})` : ''}, then ask in your
                    repository:
                  </Text>
                  <CopyField
                    size="sm"
                    label="Ask your coding agent"
                    value={oneLiner}
                  />
                </>
              ) : (
                <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                  Or start with plain HTML without an API key.
                </Text>
              )}
              {((offerManifestPaths && workspaceId && localMachineAvailable) ||
                Boolean(onUsePlainHtml)) ? (
                <Row gap={2} wrap>
                  {offerManifestPaths && workspaceId && localMachineAvailable ? (
                    <Button size="sm" asChild>
                      <Link
                        to="/w/$workspaceId/start"
                        params={{ workspaceId }}
                        search={{ view: 'manifest' }}
                      >
                        Connect existing statecraft.yaml
                      </Link>
                    </Button>
                  ) : null}
                  {onUsePlainHtml ? (
                    <Button size="sm" onClick={onUsePlainHtml}>
                      Start with plain HTML
                    </Button>
                  ) : null}
                </Row>
              ) : null}
            </Stack>
          </Stack>
        ) : null}
      </Stack>
    </Card>
  );
}
