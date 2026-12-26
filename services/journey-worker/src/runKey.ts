// The resolved LLM configuration for one run.
//
// The worker holds no shared API keys in its environment. The backend keeps
// the shared provider credentials and user BYO configs, and hands out the
// resolved config run by run over the run's own service token.

import {
  LLM_PROVIDER_REGISTRY,
  normalizeBaseUrl,
  type ResolvedLlmConfig,
} from '../../../backend/lib/llmProvider.js';
import type { BackendClientWrapper } from './backendClient.js';
import { describeError } from './errors.js';

export type RunLlmConfig = ResolvedLlmConfig;

/** Backwards-compatible alias for `RunLlmConfig`. */
export type RunKey = RunLlmConfig;

/** Fetch the run's LLM config, trying twice. Throws when the server does not answer. */
export async function fetchRunKey(
  client: Pick<BackendClientWrapper, 'getAnthropicKeyForRun'>,
  runToken: string,
  runId: string,
): Promise<RunLlmConfig> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await client.getAnthropicKeyForRun(runToken, runId);
      const provider = res.provider ?? 'anthropic';
      const preset = LLM_PROVIDER_REGISTRY[provider];
      return {
        provider,
        apiKey: res.apiKey ?? '',
        baseUrl: normalizeBaseUrl(res.baseUrl || preset.defaultBaseUrl),
        model: res.model ?? preset.defaultModel,
        explicitModel: res.explicitModel ?? false,
        requiresApiKey: res.requiresApiKey ?? preset.requiresApiKey,
        configured: res.configured ?? (!preset.requiresApiKey || Boolean(res.apiKey)),
        byoKey: res.byoKey,
        userSuppliedBaseUrl:
          res.userSuppliedBaseUrl ?? Boolean(res.byoKey && preset.allowsCustomBaseUrlInByo),
      };
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Could not get the LLM configuration for this run: ${describeError(lastError)}`);
}
