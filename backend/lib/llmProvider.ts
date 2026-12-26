// Shared multi-provider LLM registry and config resolver.
//
// Dependency-free so it can be imported by the backend (http.ts, agentKeys.ts,
// editorAgent.ts, serverSetup.ts), the journey-worker, and unit tests.
//
// Supported providers:
//   - `anthropic`  — Native Anthropic Messages API (default)
//   - `openai`     — OpenAI Chat Completions API (`https://api.openai.com/v1`)
//   - `gemini`     — Google Gemini OpenAI-compatible API
//   - `openrouter` — OpenRouter API (`https://openrouter.ai/api/v1`)
//   - `ollama`     — Local or self-hosted Ollama (`http://127.0.0.1:11434/v1`, keyless)
//   - `custom`     — Any OpenAI-compatible endpoint (requires baseUrl + model)

import { configuredAnthropicModelFrom, DEFAULT_ANTHROPIC_MODEL } from './anthropicModel';
import { checkLlmBaseUrlForSsrf, privateHostsAllowed, type SsrfCheck } from './ssrfGuard';

export type LlmProviderName =
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'openrouter'
  | 'ollama'
  | 'custom';

export const LLM_PROVIDER_NAMES: readonly LlmProviderName[] = [
  'anthropic',
  'openai',
  'gemini',
  'openrouter',
  'ollama',
  'custom',
] as const;

export interface LlmProviderPreset {
  readonly name: LlmProviderName;
  readonly label: string;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly requiresApiKey: boolean;
  readonly allowsCustomBaseUrlInByo: boolean;
  readonly requiresBaseUrlInByo: boolean;
  readonly requiresModelInByo: boolean;
  readonly apiKeyEnvVars: readonly string[];
  readonly baseUrlEnvVars: readonly string[];
  readonly modelEnvVars: readonly string[];
}

export const LLM_PROVIDER_REGISTRY: Record<LlmProviderName, LlmProviderPreset> = {
  anthropic: {
    name: 'anthropic',
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: DEFAULT_ANTHROPIC_MODEL,
    requiresApiKey: true,
    allowsCustomBaseUrlInByo: false,
    requiresBaseUrlInByo: false,
    requiresModelInByo: false,
    apiKeyEnvVars: ['ANTHROPIC_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'ANTHROPIC_MODEL'],
  },
  openai: {
    name: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    requiresApiKey: true,
    allowsCustomBaseUrlInByo: false,
    requiresBaseUrlInByo: false,
    requiresModelInByo: false,
    apiKeyEnvVars: ['OPENAI_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OPENAI_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OPENAI_MODEL'],
  },
  gemini: {
    name: 'gemini',
    label: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    requiresApiKey: true,
    allowsCustomBaseUrlInByo: false,
    requiresBaseUrlInByo: false,
    requiresModelInByo: false,
    apiKeyEnvVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['GEMINI_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'GEMINI_MODEL'],
  },
  openrouter: {
    name: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    requiresApiKey: true,
    allowsCustomBaseUrlInByo: false,
    requiresBaseUrlInByo: false,
    requiresModelInByo: false,
    apiKeyEnvVars: ['OPENROUTER_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OPENROUTER_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OPENROUTER_MODEL'],
  },
  ollama: {
    name: 'ollama',
    label: 'Ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:32b',
    requiresApiKey: false,
    allowsCustomBaseUrlInByo: true,
    requiresBaseUrlInByo: false,
    requiresModelInByo: false,
    apiKeyEnvVars: ['OLLAMA_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OLLAMA_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OLLAMA_MODEL'],
  },
  custom: {
    name: 'custom',
    label: 'Custom (OpenAI-compatible)',
    defaultBaseUrl: '',
    defaultModel: '',
    requiresApiKey: false,
    allowsCustomBaseUrlInByo: true,
    requiresBaseUrlInByo: true,
    requiresModelInByo: true,
    apiKeyEnvVars: ['LLM_API_KEY'],
    baseUrlEnvVars: ['LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL'],
  },
};

export interface ResolvedLlmConfig {
  provider: LlmProviderName;
  apiKey: string;
  baseUrl: string;
  model: string;
  /** True when the user or operator explicitly configured a model ID (not a fallback default). */
  explicitModel: boolean;
  requiresApiKey: boolean;
  configured: boolean;
  byoKey: boolean;
  /** True when `baseUrl` was supplied by a user BYO record (triggers SSRF checks). */
  userSuppliedBaseUrl: boolean;
}

export interface ServerLlmSummary {
  provider: LlmProviderName;
  model: string;
  baseUrl: string;
  configured: boolean;
}

export interface StoredUserLlmRecord {
  provider?: string;
  apiKey?: string | null;
  model?: string;
  baseUrl?: string;
}

type Env = Record<string, string | undefined>;

export function isLlmProviderName(value: string): value is LlmProviderName {
  return Object.prototype.hasOwnProperty.call(LLM_PROVIDER_REGISTRY, value);
}

export function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function firstNonEmpty(env: Env, keys: readonly string[]): string {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return '';
}

export function resolveServerProviderName(env: Env): LlmProviderName {
  const raw = env.LLM_PROVIDER?.trim().toLowerCase();
  if (raw) {
    if (isLlmProviderName(raw)) return raw;
    // Shared with journey-worker; throw a plain Error rather than BackendError.
    // eslint-disable-next-line no-restricted-syntax
    throw new Error(
      `Unsupported LLM_PROVIDER "${raw}". Supported providers: ${LLM_PROVIDER_NAMES.join(', ')}.`,
    );
  }
  if (env.ANTHROPIC_API_KEY?.trim()) return 'anthropic';
  if (env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  if (env.OPENAI_API_KEY?.trim() || env.OPENAI_BASE_URL?.trim()) return 'openai';
  if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim() || env.GEMINI_BASE_URL?.trim()) {
    return 'gemini';
  }
  if (env.OLLAMA_BASE_URL?.trim() || env.OLLAMA_MODEL?.trim()) return 'ollama';
  if (env.LLM_BASE_URL?.trim() && env.LLM_MODEL?.trim()) return 'custom';
  return 'anthropic';
}

export function resolveServerLlmConfig(env: Env): ResolvedLlmConfig {
  const provider = resolveServerProviderName(env);
  const preset = LLM_PROVIDER_REGISTRY[provider];
  const apiKey = firstNonEmpty(env, preset.apiKeyEnvVars);
  const baseUrl = normalizeBaseUrl(
    firstNonEmpty(env, preset.baseUrlEnvVars) || preset.defaultBaseUrl,
  );
  const rawConfiguredModel = firstNonEmpty(env, preset.modelEnvVars);
  const configuredModel =
    provider === 'anthropic'
      ? (configuredAnthropicModelFrom({ ANTHROPIC_MODEL: rawConfiguredModel }) ?? '')
      : rawConfiguredModel;
  const model = configuredModel || preset.defaultModel;
  const configured =
    provider === 'custom'
      ? Boolean(baseUrl && model)
      : !preset.requiresApiKey || Boolean(apiKey);

  return {
    provider,
    apiKey,
    baseUrl,
    model,
    explicitModel: Boolean(configuredModel),
    requiresApiKey: preset.requiresApiKey,
    configured,
    byoKey: false,
    userSuppliedBaseUrl: false,
  };
}

/**
 * Non-throwing summary of the server's configured LLM provider for UI status
 * displays (`serverSetup` / `agentKeys`). Falls back to `anthropic` if
 * `LLM_PROVIDER` contains an unrecognized value.
 */
export function serverLlmSummaryFromEnv(env: Env): ServerLlmSummary {
  try {
    const cfg = resolveServerLlmConfig(env);
    return {
      provider: cfg.provider,
      model: cfg.model || LLM_PROVIDER_REGISTRY[cfg.provider].defaultModel,
      baseUrl: cfg.baseUrl,
      configured: cfg.configured,
    };
  } catch {
    return {
      provider: 'anthropic',
      model: DEFAULT_ANTHROPIC_MODEL,
      baseUrl: LLM_PROVIDER_REGISTRY.anthropic.defaultBaseUrl,
      configured: false,
    };
  }
}

/**
 * Resolve a stored user BYO LLM record into a `ResolvedLlmConfig`.
 * Legacy rows have `provider === undefined`, which defaults to `'anthropic'`.
 */
export function resolveUserByoLlmConfig(record: StoredUserLlmRecord): ResolvedLlmConfig {
  const rawProvider = record.provider?.trim().toLowerCase() || 'anthropic';
  const provider: LlmProviderName = isLlmProviderName(rawProvider) ? rawProvider : 'anthropic';
  const preset = LLM_PROVIDER_REGISTRY[provider];
  const apiKey = record.apiKey?.trim() ?? '';
  const rawBaseUrl = preset.allowsCustomBaseUrlInByo
    ? normalizeBaseUrl(record.baseUrl?.trim() || preset.defaultBaseUrl)
    : preset.defaultBaseUrl;
  const rawUserModel = record.model?.trim() || '';
  const userModel =
    provider === 'anthropic'
      ? (configuredAnthropicModelFrom({ ANTHROPIC_MODEL: rawUserModel }) ?? '')
      : rawUserModel;
  const model = userModel || preset.defaultModel;
  const configured =
    provider === 'custom'
      ? Boolean(rawBaseUrl && model)
      : !preset.requiresApiKey || Boolean(apiKey);

  return {
    provider,
    apiKey,
    baseUrl: rawBaseUrl,
    model,
    explicitModel: Boolean(userModel),
    requiresApiKey: preset.requiresApiKey,
    configured,
    byoKey: true,
    userSuppliedBaseUrl: preset.allowsCustomBaseUrlInByo,
  };
}

export interface ValidateByoInput {
  provider?: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

export interface ValidatedByoConfig {
  provider: LlmProviderName;
  apiKey: string;
  model?: string;
  baseUrl?: string;
}

export function validateByoLlmInput(
  input: ValidateByoInput,
  env: Env,
): { ok: true; value: ValidatedByoConfig } | { ok: false; hint: string; message: string } {
  const rawProvider = (input.provider?.trim().toLowerCase() || 'anthropic');
  if (!isLlmProviderName(rawProvider)) {
    return {
      ok: false,
      hint: 'unsupported-provider',
      message: `Unsupported provider "${rawProvider}". Supported providers: ${LLM_PROVIDER_NAMES.join(', ')}.`,
    };
  }
  const preset = LLM_PROVIDER_REGISTRY[rawProvider];
  const apiKey = input.apiKey?.trim() ?? '';
  const model = input.model?.trim() || undefined;
  const rawBaseUrl = input.baseUrl?.trim() || '';

  if (apiKey && (/[\r\n\0]/.test(apiKey) || apiKey.length > 1024)) {
    return {
      ok: false,
      hint: 'wrong-shape',
      message: `That doesn't look like a valid ${preset.label} API key.`,
    };
  }

  if (preset.requiresApiKey) {
    if (!apiKey) {
      return {
        ok: false,
        hint: 'missing-key',
        message: `${preset.label} requires an API key.`,
      };
    }
    if (rawProvider === 'anthropic') {
      if (!apiKey.startsWith('sk-ant-') || apiKey.length < 20) {
        return {
          ok: false,
          hint: 'wrong-shape',
          message: 'That doesn\'t look like an Anthropic API key (expected an "sk-ant-…" value).',
        };
      }
    } else if (apiKey.length < 10) {
      return {
        ok: false,
        hint: 'wrong-shape',
        message: `That doesn't look like a valid ${preset.label} API key.`,
      };
    }
  }

  if (preset.requiresModelInByo && !model) {
    return {
      ok: false,
      hint: 'missing-model',
      message: `${preset.label} requires a model ID.`,
    };
  }

  if (model && model.length > 200) {
    return {
      ok: false,
      hint: 'invalid-model',
      message: 'Model ID is too long.',
    };
  }

  let baseUrl: string | undefined;
  if (preset.allowsCustomBaseUrlInByo) {
    const effectiveUrl = normalizeBaseUrl(rawBaseUrl || preset.defaultBaseUrl);
    if (!effectiveUrl) {
      return {
        ok: false,
        hint: 'missing-base-url',
        message: `${preset.label} requires a base URL.`,
      };
    }
    const ssrf: SsrfCheck = checkLlmBaseUrlForSsrf(effectiveUrl, {
      allowPrivate: privateHostsAllowed(env),
    });
    if (!ssrf.ok) {
      return {
        ok: false,
        hint: ssrf.reason ?? 'invalid-base-url',
        message: ssrf.message ?? 'Invalid LLM base URL.',
      };
    }
    baseUrl = effectiveUrl;
  } else if (rawBaseUrl) {
    return {
      ok: false,
      hint: 'base-url-not-allowed',
      message: `Custom base URLs are only supported for Ollama or Custom endpoints, not ${preset.label}.`,
    };
  }

  return {
    ok: true,
    value: {
      provider: rawProvider,
      apiKey,
      model,
      baseUrl,
    },
  };
}
