import { useState } from 'react';
import { useMutation, useQuery } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { Button, Row, Stack, StatusDot, Text } from '../../ui';
import { runtimeConfig } from '../../lib/runtimeConfig';
import { platformKeyNote } from '../imports/modeCopy';
import { LlmKeyForm } from './LlmKeyForm';
import { LLM_PROVIDER_LABELS, type UiLlmProvider } from './llmProviderLabels';

// Displays the active server LLM provider registry status (Anthropic, OpenAI,
// Google Gemini, OpenRouter, Ollama, or Custom) alongside the user's personal
// BYO provider configuration.
export function AnthropicKeyPanel() {
  const keyInfo = useQuery(api.agentKeys.getAnthropicKeyInfo, {});
  const clearKey = useMutation(api.agentKeys.clearKey);

  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const serverLlm = keyInfo?.serverLlm;
  const userLlm = keyInfo?.userLlm ?? null;
  const serverProviderLabel = serverLlm
    ? LLM_PROVIDER_LABELS[serverLlm.provider as UiLlmProvider] ?? serverLlm.provider
    : 'Anthropic';
  const userProviderLabel = userLlm
    ? LLM_PROVIDER_LABELS[userLlm.provider as UiLlmProvider] ?? userLlm.provider
    : null;

  const handleClear = async () => {
    setBusy(true);
    clearError();
    try {
      await clearKey({});
    } catch (e) {
      handleError(e, 'Could not remove provider configuration');
    } finally {
      setBusy(false);
    }
  };

  if (keyInfo === undefined) {
    return (
      <Text as="p" size="sm" tone="secondary">
        Loading provider configuration…
      </Text>
    );
  }

  return (
    <Stack gap={3}>
      {serverLlm ? (
        <Row gap={2} align="center" wrap>
          <StatusDot tone={serverLlm.configured ? 'success' : 'muted'} emphasis>
            {serverLlm.configured ? `${serverProviderLabel} active on server` : 'No server provider configured'}
          </StatusDot>
          {serverLlm.configured ? (
            <Text as="span" size="sm" tone="secondary">
              Model: <code>{serverLlm.model}</code>
            </Text>
          ) : null}
        </Row>
      ) : null}
      {userLlm ? (
        <Stack gap={3}>
          <Text as="p" size="base" tone="secondary">
            Using personal <strong>{userProviderLabel}</strong>
            {userLlm.hasApiKey && userLlm.last4 ? (
              <>
                {' '}key (ending <code>…{userLlm.last4}</code>)
              </>
            ) : (
              <> (no API key)</>
            )}
            , model <code>{userLlm.model}</code>
            {userLlm.provider === 'ollama' || userLlm.provider === 'custom' ? (
              <>
                {' '}at <code>{userLlm.baseUrl}</code>
              </>
            ) : null}
            .
          </Text>
          <Row>
            <Button variant="secondary" onClick={() => void handleClear()} disabled={busy}>
              {busy ? 'Removing…' : 'Remove personal provider'}
            </Button>
          </Row>
        </Stack>
      ) : (
        <Stack gap={3}>
          {keyInfo?.platformKeyConfigured ? (
            <Text as="p" size="base" tone="secondary">
              {serverLlm && serverLlm.provider !== 'anthropic'
                ? `In-app chat and server-side runs use ${serverProviderLabel} (${serverLlm.model}). Save a personal provider below to override it.`
                : platformKeyNote(runtimeConfig().localMode)}
            </Text>
          ) : null}
          <LlmKeyForm allowPrivateBaseUrl={keyInfo?.allowPrivateBaseUrl ?? false} />
        </Stack>
      )}
      <Text as="p" size="sm" tone="secondary" lineHeight="normal">
        Personal API keys are stored encrypted; only the last 4 characters are shown back. Your personal provider
        overrides the server default for both in-editor chat and background agent runs.
      </Text>
      {error && <ErrorBanner error={error} onDismiss={clearError} />}
    </Stack>
  );
}
