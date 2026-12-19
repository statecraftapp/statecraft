import { useState } from 'react';
import { useAction, useMutation, useQuery } from '../../../server/runtime/react';
import { api } from '../../../convex/_generated/api';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { Button, Input, Row, Stack, Text } from '../../ui';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { platformKeyNote } from '../imports/modeCopy';

// The user's own Anthropic API key. Agent runs (chat, imports, handoff) call
// Anthropic with it. Stored encrypted; only the last 4 characters come back.
export function AnthropicKeyPanel() {
  const keyInfo = useQuery(api.agentKeys.getAnthropicKeyInfo, {});
  const setKey = useAction(api.agentKeys.setKey);
  const clearKey = useMutation(api.agentKeys.clearKey);

  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const last4 = keyInfo?.last4 ?? null;

  const handleSave = async () => {
    setBusy(true);
    clearError();
    try {
      await setKey({ apiKey: value.trim() });
      setValue('');
    } catch (e) {
      handleError(e, 'Could not save key');
    } finally {
      setBusy(false);
    }
  };

  const handleClear = async () => {
    setBusy(true);
    clearError();
    try {
      await clearKey({});
    } catch (e) {
      handleError(e, 'Could not remove key');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap={3}>
      {keyInfo?.hasKey && last4 ? (
        <Stack gap={3}>
          <Text as="p" size="base" tone="secondary">
            Using your key (ending <code>…{last4}</code>).
          </Text>
          <Row>
            <Button variant="secondary" onClick={handleClear} disabled={busy}>
              {busy ? 'Removing…' : 'Remove key'}
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap={3}>
          {keyInfo?.platformKeyConfigured ? (
            <Text as="p" size="base" tone="secondary">
              {platformKeyNote(runtimeConfig().localMode)}
            </Text>
          ) : null}
        <Row gap={2} wrap>
          <Stack grow minWidth={240}>
            <Input
              type="password"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="sk-ant-…"
              autoComplete="off"
            />
          </Stack>
          <Button
            variant="primary"
            onClick={handleSave}
            disabled={busy || !value.trim().startsWith('sk-ant-')}
          >
            {busy ? 'Saving…' : 'Save key'}
          </Button>
        </Row>
        </Stack>
      )}
      <Text as="p" size="sm" tone="secondary" lineHeight="normal">
        Stored encrypted. Only the last 4 characters are shown back to you.
      </Text>
      {error && <ErrorBanner error={error} onDismiss={clearError} />}
    </Stack>
  );
}
