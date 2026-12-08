import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAction, useQuery } from 'convex/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { Button, Card, CopyField, Divider, Input, Row, Stack, Text } from '../../ui';
import { useAnthropicKeyReady } from './useAnthropicKeyReady';
import {
  buildMcpImportOneLiner,
  canManageLocalMachine,
  localSettingsLabel,
} from '../../lib/localMachine';

/**
 * Inline Anthropic API key gate for agent-driven import screens.
 *
 * Renders nothing while key status is loading or once either a user BYO key
 * or an operator `ANTHROPIC_API_KEY` is present. When neither is configured,
 * lets the user paste and encrypt a key in place — or take a zero-key path
 * (registering an existing `statecraft.yaml`, having a local coding agent
 * author `statecraft.yaml` via `statecraft publish --build-only`, or picking
 * a prebuilt open-source library).
 */
export function InlineAnthropicKeyGate({
  workspaceId,
  onPickLibrary,
  offerManifestPaths = true,
}: {
  workspaceId?: Id<'workspaces'>;
  onPickLibrary?: () => void;
  /** True on design-system import screens; false on journey import (which requires an AI run). */
  offerManifestPaths?: boolean;
}) {
  const { loading, ready } = useAnthropicKeyReady();
  const workspaces = useQuery(api.workspaces.list, workspaceId ? {} : 'skip');
  const setKey = useAction(api.agentKeys.setKey);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  if (loading || ready) return null;

  const localMachineAvailable = canManageLocalMachine();
  // On a team server the CLI must sign in to this server before it can register MCP.
  const mcpSetupCmd = runtimeConfig().localMode
    ? 'statecraft mcp install'
    : `statecraft login --server ${runtimeConfig().editorOrigin ?? window.location.origin} && statecraft mcp install`;
  const workspaceRef =
    (workspaceId && workspaces?.find((w) => w._id === workspaceId)?.slug) ||
    workspaceId ||
    undefined;
  const oneLiner = buildMcpImportOneLiner(
    workspaceRef,
    workspaces?.length ?? 1,
  );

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

  const hasZeroKeyOptions =
    Boolean(onPickLibrary) || Boolean(offerManifestPaths && workspaceId);

  return (
    <Card
      tone="raised"
      padding={4.5}
      title="Anthropic API key required for AI import"
    >
      <Stack gap={3.5}>
        <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
          Statecraft&apos;s built-in import agent uses Claude to read repository
          code and assemble a working setup. Paste an Anthropic API key (
          <code>sk-ant-…</code>) below to unlock automatic import. Keys are
          stored encrypted in this Statecraft database.
        </Text>

        <Row gap={2} wrap>
          <Stack grow minWidth={240}>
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

        {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}

        {hasZeroKeyOptions ? (
          <Stack gap={3}>
            <Divider label="No API key?" />
            <Stack gap={2}>
              <Text as="p" size="xs" tone="secondary" lineHeight="normal">
                {offerManifestPaths ? (
                  <>
                    Connect a coding agent with <code>{mcpSetupCmd}</code>
                    {localMachineAvailable ? ` (or ${localSettingsLabel()})` : ''}, then ask in your
                    repository:
                  </>
                ) : (
                  'Or start from a prebuilt open-source library without an API key.'
                )}
              </Text>
              {offerManifestPaths ? (
                <CopyField
                  size="sm"
                  label="Ask your coding agent"
                  value={oneLiner}
                />
              ) : null}
              {((offerManifestPaths && workspaceId && localMachineAvailable) ||
                Boolean(onPickLibrary)) ? (
                <Row gap={2} wrap>
                  {offerManifestPaths && workspaceId && localMachineAvailable ? (
                    <Button size="sm" asChild>
                      <Link
                        to="/w/$workspaceId/design-systems"
                        params={{ workspaceId }}
                      >
                        Connect existing statecraft.yaml
                      </Link>
                    </Button>
                  ) : null}
                  {onPickLibrary ? (
                    <Button size="sm" onClick={onPickLibrary}>
                      Choose an open-source library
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
