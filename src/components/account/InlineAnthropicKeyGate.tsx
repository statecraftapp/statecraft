import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useAction, useQuery } from '../../../server/runtime/react';
import { api } from '../../../convex/_generated/api';
import type { Id } from '../../../convex/_generated/dataModel';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { useErrorState } from '../../hooks/useErrorState';
import { ErrorBanner } from '../ErrorBanner';
import { Button, Card, CopyField, Divider, Input, Row, Stack, Text } from '../../ui';
import { useAnthropicKeyReady } from './useAnthropicKeyReady';
import { anthropicKeyGateLede } from '../imports/modeCopy';
import {
  buildMcpImportOneLiner,
  buildMcpJourneyImportOneLiner,
  canManageLocalMachine,
  localSettingsLabel,
} from '../../lib/localMachine';

/**
 * Inline Anthropic API key gate for import screens that Statecraft runs itself.
 *
 * Renders nothing while key status is loading or once either a user BYO key
 * or an operator `ANTHROPIC_API_KEY` is present. When neither is configured,
 * lets the user paste and encrypt a key in place, or take a path that needs no
 * key: their own coding agent does the import (design system or journey, see
 * `convex/agentRuns.ts`), they register an existing `statecraft.yaml`, or they
 * pick a prebuilt open-source library.
 */
export function InlineAnthropicKeyGate({
  workspaceId,
  onPickLibrary,
  offerManifestPaths = true,
}: {
  workspaceId?: Id<'workspaces'>;
  onPickLibrary?: () => void;
  /** True on design-system import screens, false on journey import screens. */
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
  const oneLiner = offerManifestPaths
    ? buildMcpImportOneLiner(workspaceRef, workspaces?.length ?? 1)
    : buildMcpJourneyImportOneLiner({ workspaceRef, workspaceCount: workspaces?.length ?? 1 });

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

  const hasZeroKeyOptions = Boolean(onPickLibrary) || Boolean(workspaceId);

  return (
    <Card
      tone="raised"
      padding={4.5}
      title="Add an Anthropic API key"
    >
      <Stack gap={3.5}>
        <Text as="p" size="sm" tone="secondary" lineHeight="relaxed">
          {anthropicKeyGateLede(runtimeConfig().localMode)} Paste a key that starts
          with <code>sk-ant-</code>. Statecraft stores it encrypted.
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
                  Or start from a prebuilt open-source library without an API key.
                </Text>
              )}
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
