import { useState } from 'react';
import { useAction } from '../../../server/runtime/react';
import { api } from '../../../backend/_generated/api';
import { ErrorBanner } from '../ErrorBanner';
import { useErrorState } from '../../hooks/useErrorState';
import { Button, Field, Input, Row, Select, Stack, Text } from '../../ui';
import { LLM_PROVIDER_LABELS, type UiLlmProvider } from './llmProviderLabels';

const PROVIDER_DEFAULTS: Record<
  UiLlmProvider,
  {
    keyPlaceholder: string;
    modelPlaceholder: string;
    baseUrlPlaceholder?: string;
    requiresApiKey: boolean;
    requiresModel: boolean;
    showBaseUrl: boolean;
  }
> = {
  anthropic: {
    keyPlaceholder: 'sk-ant-…',
    modelPlaceholder: 'Latest Claude Opus (default)',
    requiresApiKey: true,
    requiresModel: false,
    showBaseUrl: false,
  },
  openai: {
    keyPlaceholder: 'sk-…',
    modelPlaceholder: 'gpt-4.1',
    requiresApiKey: true,
    requiresModel: false,
    showBaseUrl: false,
  },
  gemini: {
    keyPlaceholder: 'AIza…',
    modelPlaceholder: 'gemini-2.5-pro',
    requiresApiKey: true,
    requiresModel: false,
    showBaseUrl: false,
  },
  openrouter: {
    keyPlaceholder: 'sk-or-…',
    modelPlaceholder: 'anthropic/claude-sonnet-4',
    requiresApiKey: true,
    requiresModel: false,
    showBaseUrl: false,
  },
  ollama: {
    keyPlaceholder: 'Optional API key',
    modelPlaceholder: 'qwen2.5-coder:32b',
    baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
    requiresApiKey: false,
    requiresModel: false,
    showBaseUrl: true,
  },
  custom: {
    keyPlaceholder: 'Optional API key',
    modelPlaceholder: 'model-id (required)',
    baseUrlPlaceholder: 'https://api.example.com/v1',
    requiresApiKey: false,
    requiresModel: true,
    showBaseUrl: true,
  },
};

export function LlmKeyForm({
  allowPrivateBaseUrl = false,
  compact = false,
  onSaved,
}: {
  allowPrivateBaseUrl?: boolean;
  compact?: boolean;
  onSaved?: () => void;
}) {
  const setKey = useAction(api.agentKeys.setKey);
  const [selectedProvider, setProvider] = useState<UiLlmProvider>('anthropic');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const { error, handleError, clearError } = useErrorState();

  const providers: UiLlmProvider[] = allowPrivateBaseUrl
    ? ['anthropic', 'openai', 'gemini', 'openrouter', 'ollama', 'custom']
    : ['anthropic', 'openai', 'gemini', 'openrouter', 'custom'];
  const providerFallback = !providers.includes(selectedProvider);
  const provider: UiLlmProvider = providerFallback ? 'anthropic' : selectedProvider;
  const meta = PROVIDER_DEFAULTS[provider];

  const effectiveKey = providerFallback ? '' : apiKey;
  const effectiveModel = providerFallback ? '' : model;
  const effectiveBaseUrl = providerFallback ? '' : baseUrl;

  const trimmedKey = effectiveKey.trim();
  const trimmedModel = effectiveModel.trim();
  const trimmedBaseUrl = effectiveBaseUrl.trim();

  const keyValid = !meta.requiresApiKey
    ? true
    : provider === 'anthropic'
      ? trimmedKey.startsWith('sk-ant-') && trimmedKey.length >= 20
      : trimmedKey.length >= 10;
  const keyError =
    meta.requiresApiKey && trimmedKey.length > 0 && !keyValid
      ? provider === 'anthropic'
        ? 'Anthropic keys start with sk-ant- (at least 20 characters).'
        : 'Enter a valid API key (at least 10 characters).'
      : undefined;
  const modelValid = !meta.requiresModel || trimmedModel.length > 0;
  const baseUrlValid = provider !== 'custom' || trimmedBaseUrl.length > 0;
  const canSubmit = !busy && keyValid && modelValid && baseUrlValid;

  const handleSave = async () => {
    if (!canSubmit) return;
    setBusy(true);
    clearError();
    try {
      await setKey({
        provider,
        ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        ...(trimmedModel ? { model: trimmedModel } : {}),
        ...(meta.showBaseUrl && trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
      });
      setApiKey('');
      setModel('');
      setBaseUrl('');
      onSaved?.();
    } catch (e) {
      handleError(e, 'Could not save LLM configuration');
    } finally {
      setBusy(false);
    }
  };

  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSave();
    }
  };

  return (
    <Stack gap={compact ? 2.5 : 3}>
      <Row gap={2} wrap align="end">
        <Stack minWidth={180}>
          <Field label="Provider" labelStyle="sentence">
            <Select
              value={provider}
              onChange={(e) => {
                setProvider(e.target.value as UiLlmProvider);
                setApiKey('');
                setModel('');
                setBaseUrl('');
                clearError();
              }}
            >
              {providers.map((p) => (
                <option key={p} value={p}>
                  {LLM_PROVIDER_LABELS[p]}
                </option>
              ))}
            </Select>
          </Field>
        </Stack>

        <Stack grow minWidth={220}>
          <Field
            label={meta.requiresApiKey ? 'API key' : 'API key (optional)'}
            labelStyle="sentence"
            error={keyError}
          >
            <Input
              type="password"
              value={effectiveKey}
              onChange={(e) => {
                if (providerFallback) setProvider('anthropic');
                setApiKey(e.target.value);
              }}
              onKeyDown={onEnter}
              placeholder={meta.keyPlaceholder}
              autoComplete="off"
            />
          </Field>
        </Stack>
      </Row>

      <Row gap={2} wrap align="end">
        {meta.showBaseUrl ? (
          <Stack grow minWidth={220}>
            <Field
              label={provider === 'custom' ? 'Base URL' : 'Base URL (optional)'}
              labelStyle="sentence"
            >
              <Input
                type="url"
                value={effectiveBaseUrl}
                onChange={(e) => {
                  if (providerFallback) setProvider('anthropic');
                  setBaseUrl(e.target.value);
                }}
                onKeyDown={onEnter}
                placeholder={meta.baseUrlPlaceholder}
                autoComplete="off"
              />
            </Field>
          </Stack>
        ) : null}

        <Stack grow minWidth={180}>
          <Field
            label={meta.requiresModel ? 'Model' : 'Model (optional)'}
            labelStyle="sentence"
          >
            <Input
              type="text"
              value={effectiveModel}
              onChange={(e) => {
                if (providerFallback) setProvider('anthropic');
                setModel(e.target.value);
              }}
              onKeyDown={onEnter}
              placeholder={meta.modelPlaceholder}
              autoComplete="off"
            />
          </Field>
        </Stack>

        <Button
          variant="primary"
          onClick={() => void handleSave()}
          disabled={!canSubmit}
        >
          {busy ? 'Saving…' : 'Save'}
        </Button>
      </Row>

      {provider === 'custom' && !allowPrivateBaseUrl ? (
        <Text as="p" size="xs" tone="secondary">
          Public <code>https://</code> OpenAI-compatible endpoints only. Private or localhost URLs are blocked on this server.
        </Text>
      ) : null}

      {error ? <ErrorBanner error={error} onDismiss={clearError} /> : null}
    </Stack>
  );
}
