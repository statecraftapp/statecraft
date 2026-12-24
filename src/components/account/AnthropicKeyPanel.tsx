import { useState } from 'react';
import { useAction, useMutation, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { Button, Input, Row, Stack, StatusDot, Text } from '../../ui';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { platformKeyNote } from '../imports/modeCopy';

const PROVIDER_LABELS = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
} as const;

// Displays the active server LLM provider registry status (Anthropic, OpenAI,
// OpenRouter, or Ollama) alongside the user's personal BYO Anthropic key.
export function AnthropicKeyPanel() {
  const keyInfo = useQuery(api.agentKeys.getAnthropicKeyInfo, {});
  const setKey = useAction(api.agentKeys.setKey);
  const clearKey = useMutation(api.agentKeys.clearKey);

  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const last4 = keyInfo?.last4 ?? null;
  const serverLlm = keyInfo?.serverLlm;
  const providerLabel = serverLlm ? PROVIDER_LABELS[serverLlm.provider] : 'Anthropic';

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
      {serverLlm ? (
        <Row gap={2} align="center" wrap>
          <StatusDot tone={serverLlm.configured ? 'success' : 'muted'} emphasis>
            {serverLlm.configured ? `${providerLabel} active` : 'No server provider configured'}
          </StatusDot>
          <Text as="span" size="sm" tone="secondary">
            Model: <code>{serverLlm.model}</code>
          </Text>
        </Row>
      ) : null}
      {keyInfo?.hasKey && last4 ? (
        <Stack gap={3}>
          <Text as="p" size="base" tone="secondary">
            Using personal Anthropic key (ending <code>…{last4}</code>).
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
              {serverLlm && serverLlm.provider !== 'anthropic'
                ? `Server-side runs use ${providerLabel} (${serverLlm.model}). Save a personal Anthropic key below to override with Anthropic.`
                : platformKeyNote(runtimeConfig().localMode)}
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
        Personal keys are stored encrypted; only the last 4 characters are shown back. Server operators can configure
        Anthropic, OpenAI, OpenRouter, or Ollama via <code>LLM_PROVIDER</code>.
      </Text>
      {error && <ErrorBanner error={error} onDismiss={clearError} />}
    </Stack>
  );
}
