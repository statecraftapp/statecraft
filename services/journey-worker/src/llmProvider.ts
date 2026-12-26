// Multi-provider LLM client adapter for server-side worker runs.
//
// Delegates provider resolution, OpenAI <-> Anthropic translation, and
// SSRF-safe fetch to the shared `backend/lib/` modules so the worker and
// in-editor chat proxy stay 100% consistent.

import Anthropic from '@anthropic-ai/sdk';
import {
  LLM_PROVIDER_REGISTRY,
  resolveServerLlmConfig,
  resolveServerProviderName,
  type LlmProviderName,
  type LlmProviderPreset,
  type ResolvedLlmConfig,
} from '../../../backend/lib/llmProvider.js';
import {
  buildProviderHeaders,
  readSseLines,
  sanitizeLlmErrorText,
  stripUnsignedThinkingBlocks,
  translateAnthropicRequestToOpenAI,
  translateOpenAISseToAnthropicEvents,
  type AnthropicMessageParam,
  type AnthropicToolParam,
  type OpenAIChatMessage,
  type OpenAIChatRequestBody,
} from '../../../backend/lib/llmTranslation.js';
import { readBoundedText, ssrfSafeFetch } from '../../../backend/lib/llmFetch.js';
import { privateHostsAllowed } from '../../../backend/lib/ssrfGuard.js';

export {
  LLM_PROVIDER_REGISTRY,
  translateAnthropicRequestToOpenAI,
  translateOpenAISseToAnthropicEvents,
  type LlmProviderName,
  type LlmProviderPreset,
  type ResolvedLlmConfig,
  type OpenAIChatMessage,
  type OpenAIChatRequestBody,
};

export function resolveLlmProviderName(
  env: NodeJS.ProcessEnv = process.env,
  explicitAnthropicKey?: string,
): LlmProviderName {
  if (explicitAnthropicKey?.trim()) {
    return 'anthropic';
  }
  return resolveServerProviderName(env);
}

export function resolveLlmConfig(
  explicitAnthropicKey = '',
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLlmConfig {
  const trimmedKey = explicitAnthropicKey.trim();
  if (trimmedKey) {
    const preset = LLM_PROVIDER_REGISTRY.anthropic;
    const configuredModel = env.LLM_MODEL?.trim() || env.ANTHROPIC_MODEL?.trim() || '';
    const baseUrl = (env.LLM_BASE_URL?.trim() || preset.defaultBaseUrl).replace(/\/+$/, '');
    return {
      provider: 'anthropic',
      apiKey: trimmedKey,
      baseUrl,
      model: configuredModel || preset.defaultModel,
      explicitModel: Boolean(configuredModel),
      requiresApiKey: true,
      configured: true,
      byoKey: true,
      userSuppliedBaseUrl: false,
    };
  }
  return resolveServerLlmConfig(env);
}

function createOpenAICompatibleAnthropicAdapter(config: ResolvedLlmConfig): Anthropic {
  const createMessage = async (params: {
    model?: string;
    max_tokens?: number;
    system?: unknown;
    messages: AnthropicMessageParam[];
    tools?: AnthropicToolParam[];
    stream?: boolean;
  }): Promise<unknown> => {
    const model = params.model || config.model;
    const envMaxTokens = Number(process.env.LLM_MAX_TOKENS);
    const body = translateAnthropicRequestToOpenAI({
      model,
      provider: config.provider,
      ...(Number.isInteger(envMaxTokens) && envMaxTokens > 0
        ? { max_tokens: envMaxTokens, explicitMaxTokens: true }
        : {}),
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      stream: Boolean(params.stream),
    });

    const endpoint = `${config.baseUrl}/chat/completions`;
    const headersTimeoutMs = config.provider === 'ollama' ? 120_000 : 60_000;
    const reqInit = {
      method: 'POST',
      headers: buildProviderHeaders({ provider: config.provider, apiKey: config.apiKey }),
      body: JSON.stringify(body),
    };

    let res: Response;
    if (config.userSuppliedBaseUrl) {
      res = await ssrfSafeFetch(
        endpoint,
        { ...reqInit, headersTimeoutMs },
        { allowPrivate: privateHostsAllowed(process.env) },
      );
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(
          new Error(`LLM request timed out after ${headersTimeoutMs}ms waiting for response headers.`),
        );
      }, headersTimeoutMs);
      try {
        res = await fetch(endpoint, { ...reqInit, signal: controller.signal, redirect: 'error' });
      } finally {
        clearTimeout(timer);
      }
    }

    if (!res.ok) {
      const errText = await readBoundedText(res).catch(() => '');
      const label = LLM_PROVIDER_REGISTRY[config.provider].label;
      throw new Error(
        `LLM provider "${label}" returned HTTP ${res.status}: ${sanitizeLlmErrorText(errText, 500, config.apiKey)}`,
      );
    }

    if (params.stream) {
      if (!res.body) {
        throw new Error(`LLM provider "${config.provider}" returned an empty stream body.`);
      }
      const events = translateOpenAISseToAnthropicEvents(readSseLines(res.body), model, config.apiKey);
      return (async function* () {
        for await (const ev of events) {
          if (ev.type === 'error') {
            const errObj = ev.error as { message?: string } | undefined;
            throw new Error(
              `LLM provider "${config.provider}" stream error: ${errObj?.message ?? 'unknown error'}`,
            );
          }
          yield ev;
        }
      })();
    }

    const rawJson = await readBoundedText(res, 2 * 1024 * 1024);
    let json: {
      id?: string;
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
            extra_content?: Record<string, unknown>;
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      json = JSON.parse(rawJson) as typeof json;
    } catch {
      const label = LLM_PROVIDER_REGISTRY[config.provider].label;
      throw new Error(
        `LLM provider "${label}" returned invalid JSON: ${sanitizeLlmErrorText(rawJson, 300, config.apiKey)}`,
      );
    }

    const choice = json.choices?.[0];
    const content: Array<Record<string, unknown>> = [];
    if (choice?.message?.content) {
      content.push({ type: 'text', text: choice.message.content });
    }
    const toolCalls = choice?.message?.tool_calls ?? [];
    for (const tc of toolCalls) {
      let parsedInput: unknown = {};
      if (tc.function?.arguments) {
        try {
          parsedInput = JSON.parse(tc.function.arguments);
        } catch {
          parsedInput = {};
        }
      }
      const block: Record<string, unknown> = {
        type: 'tool_use',
        id: tc.id || `toolu_${content.length}`,
        name: tc.function?.name || '',
        input: parsedInput,
      };
      if (tc.extra_content && typeof tc.extra_content === 'object') {
        block.extra_content = tc.extra_content;
      }
      content.push(block);
    }

    const finishReason = choice?.finish_reason;
    const stopReason =
      finishReason === 'tool_calls' || (toolCalls.length > 0 && finishReason === 'stop')
        ? 'tool_use'
        : finishReason === 'length'
          ? 'max_tokens'
          : 'end_turn';

    return {
      id: json.id || `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: json.model || model,
      content,
      stop_reason: stopReason,
      usage: {
        input_tokens: json.usage?.prompt_tokens ?? 0,
        output_tokens: json.usage?.completion_tokens ?? 0,
      },
    };
  };

  const messagesApi = { create: createMessage };
  return {
    apiKey: config.apiKey,
    messages: messagesApi,
    beta: { messages: messagesApi },
  } as unknown as Anthropic;
}

export function createLlmClient(
  configOrKey: ResolvedLlmConfig | string,
  env: NodeJS.ProcessEnv = process.env,
): Anthropic {
  const config: ResolvedLlmConfig =
    typeof configOrKey === 'string' ? resolveLlmConfig(configOrKey, env) : configOrKey;

  if (config.provider === 'anthropic') {
    if (!config.apiKey) {
      throw new Error(
        'No LLM API key is set, so this cannot run on the server. Add a key in Account → Integrations, set ANTHROPIC_API_KEY, or configure LLM_PROVIDER (openai, gemini, openrouter, ollama, custom). Without a key, runs started from the desktop app or with statecraft export, propose or pr-review use the local coding agent instead.',
      );
    }
    const client = new Anthropic({
      apiKey: config.apiKey,
      ...(config.baseUrl && config.baseUrl !== LLM_PROVIDER_REGISTRY.anthropic.defaultBaseUrl
        ? { baseURL: config.baseUrl }
        : {}),
    });
    // Strip unsigned thinking blocks if any ever enter Anthropic message history.
    const wrapCreate = <T extends (params: any, options?: any) => any>(orig: T): T =>
      ((params: Parameters<T>[0], options?: Parameters<T>[1]) => {
        if (params && Array.isArray(params.messages)) {
          return orig(
            {
              ...params,
              messages: stripUnsignedThinkingBlocks(
                params.messages as unknown as AnthropicMessageParam[],
              ),
            },
            options,
          );
        }
        return orig(params, options);
      }) as T;
    client.messages.create = wrapCreate(client.messages.create.bind(client.messages));
    client.beta.messages.create = wrapCreate(client.beta.messages.create.bind(client.beta.messages));
    return client;
  }

  if (!config.configured) {
    const preset = LLM_PROVIDER_REGISTRY[config.provider];
    if (config.requiresApiKey && !config.apiKey) {
      const expectedVars = preset.apiKeyEnvVars.join(' or ');
      throw new Error(
        `LLM provider "${preset.label}" requires an API key. Add a key in Account → Integrations or set ${expectedVars} in the server environment.`,
      );
    }
    throw new Error(
      `LLM provider "${preset.label}" is not fully configured (missing base URL or model).`,
    );
  }

  return createOpenAICompatibleAnthropicAdapter(config);
}
