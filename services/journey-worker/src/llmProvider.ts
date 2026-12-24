// Multi-provider LLM registry for server-side agent runs.
//
// Supported providers:
//   - `anthropic`  — Native Anthropic SDK (default)
//   - `openai`     — OpenAI Chat Completions API (`https://api.openai.com/v1`)
//   - `openrouter` — OpenRouter API (`https://openrouter.ai/api/v1`)
//   - `ollama`     — Local or remote Ollama server (`http://127.0.0.1:11434/v1`, no key required)
//
// Non-Anthropic providers are adapted to the Anthropic `messages.create` /
// `beta.messages.create` streaming and non-streaming contract so every worker
// agent loop (journey, design-system import, outbound handoff, PR review, and
// Figma import) works across providers without duplicating loop logic.

import Anthropic from '@anthropic-ai/sdk';

export type LlmProviderName = 'anthropic' | 'openai' | 'openrouter' | 'ollama';

export interface LlmProviderPreset {
  readonly name: LlmProviderName;
  readonly defaultBaseUrl: string;
  readonly defaultModel: string;
  readonly requiresApiKey: boolean;
  readonly apiKeyEnvVars: readonly string[];
  readonly baseUrlEnvVars: readonly string[];
  readonly modelEnvVars: readonly string[];
}

export const LLM_PROVIDER_REGISTRY: Record<LlmProviderName, LlmProviderPreset> = {
  anthropic: {
    name: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-opus-5-5',
    requiresApiKey: true,
    apiKeyEnvVars: ['ANTHROPIC_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'ANTHROPIC_MODEL'],
  },
  openai: {
    name: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    requiresApiKey: true,
    apiKeyEnvVars: ['OPENAI_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OPENAI_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OPENAI_MODEL'],
  },
  openrouter: {
    name: 'openrouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4',
    requiresApiKey: true,
    apiKeyEnvVars: ['OPENROUTER_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OPENROUTER_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OPENROUTER_MODEL'],
  },
  ollama: {
    name: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:32b',
    requiresApiKey: false,
    apiKeyEnvVars: ['OLLAMA_API_KEY', 'LLM_API_KEY'],
    baseUrlEnvVars: ['OLLAMA_BASE_URL', 'LLM_BASE_URL'],
    modelEnvVars: ['LLM_MODEL', 'OLLAMA_MODEL'],
  },
};

export interface ResolvedLlmConfig {
  provider: LlmProviderName;
  apiKey: string;
  baseUrl: string;
  model: string;
  requiresApiKey: boolean;
}

function firstNonEmpty(env: NodeJS.ProcessEnv, keys: readonly string[]): string {
  for (const key of keys) {
    const val = env[key]?.trim();
    if (val) return val;
  }
  return '';
}

function normalizeBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

export function resolveLlmProviderName(
  env: NodeJS.ProcessEnv = process.env,
  explicitAnthropicKey?: string,
): LlmProviderName {
  const raw = env.LLM_PROVIDER?.trim().toLowerCase();
  if (raw) {
    if (raw in LLM_PROVIDER_REGISTRY) {
      return raw as LlmProviderName;
    }
    throw new Error(
      `Unsupported LLM_PROVIDER "${raw}". Supported providers: ${Object.keys(LLM_PROVIDER_REGISTRY).join(', ')}.`,
    );
  }

  // If a per-run or server Anthropic key is present, keep Anthropic as default.
  if (explicitAnthropicKey?.trim() || env.ANTHROPIC_API_KEY?.trim()) {
    return 'anthropic';
  }
  if (env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  if (env.OPENAI_API_KEY?.trim() || env.OPENAI_BASE_URL?.trim()) return 'openai';
  if (env.OLLAMA_BASE_URL?.trim() || env.OLLAMA_MODEL?.trim()) return 'ollama';
  return 'anthropic';
}

export function resolveLlmConfig(
  explicitAnthropicKey = '',
  env: NodeJS.ProcessEnv = process.env,
): ResolvedLlmConfig {
  const provider = resolveLlmProviderName(env, explicitAnthropicKey);
  const preset = LLM_PROVIDER_REGISTRY[provider];

  const apiKey =
    provider === 'anthropic'
      ? explicitAnthropicKey.trim() || firstNonEmpty(env, preset.apiKeyEnvVars)
      : firstNonEmpty(env, preset.apiKeyEnvVars);

  const baseUrl = normalizeBaseUrl(
    firstNonEmpty(env, preset.baseUrlEnvVars) || preset.defaultBaseUrl,
  );
  const model = firstNonEmpty(env, preset.modelEnvVars) || preset.defaultModel;

  return {
    provider,
    apiKey,
    baseUrl,
    model,
    requiresApiKey: preset.requiresApiKey,
  };
}

// ---------------------------------------------------------------------------
// OpenAI Chat Completions <-> Anthropic Messages translation
// ---------------------------------------------------------------------------

interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  source?: {
    type?: string;
    media_type?: string;
    data?: string;
  };
}

interface AnthropicMessageParam {
  role: 'user' | 'assistant';
  content: unknown;
}

interface AnthropicToolParam {
  name: string;
  description?: string;
  input_schema?: unknown;
}

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<Record<string, unknown>> | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface OpenAIChatRequestBody {
  model: string;
  messages: OpenAIChatMessage[];
  max_tokens?: number;
  stream?: boolean;
  stream_options?: { include_usage: boolean };
  tools?: Array<{
    type: 'function';
    function: {
      name: string;
      description?: string;
      parameters: unknown;
    };
  }>;
}

function extractSystemText(system: unknown): string {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item) {
          return String((item as { text?: unknown }).text ?? '');
        }
        return '';
      })
      .filter(Boolean)
      .join('\n\n');
  }
  return '';
}

function serializeToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item) {
          return String((item as { text?: unknown }).text ?? '');
        }
        return JSON.stringify(item);
      })
      .join('\n');
  }
  if (content === null || content === undefined) return '';
  return JSON.stringify(content);
}

export function translateAnthropicRequestToOpenAI(params: {
  model: string;
  max_tokens?: number;
  system?: unknown;
  messages: AnthropicMessageParam[];
  tools?: AnthropicToolParam[];
  stream?: boolean;
}): OpenAIChatRequestBody {
  const outMessages: OpenAIChatMessage[] = [];

  const systemText = extractSystemText(params.system);
  if (systemText) {
    outMessages.push({ role: 'system', content: systemText });
  }

  for (const msg of params.messages) {
    if (typeof msg.content === 'string') {
      outMessages.push({ role: msg.role, content: msg.content });
      continue;
    }

    if (!Array.isArray(msg.content)) {
      outMessages.push({ role: msg.role, content: String(msg.content ?? '') });
      continue;
    }

    const blocks = msg.content as AnthropicContentBlock[];

    if (msg.role === 'assistant') {
      const textParts: string[] = [];
      const toolCalls: NonNullable<OpenAIChatMessage['tool_calls']> = [];

      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use' && block.id && block.name) {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          });
        }
      }

      const assistantMsg: OpenAIChatMessage = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('\n') : null,
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      outMessages.push(assistantMsg);
    } else {
      // User turn may contain tool_result blocks (which map to separate `tool`
      // messages in OpenAI) as well as text and image blocks.
      const userParts: Array<Record<string, unknown>> = [];

      for (const block of blocks) {
        if (block.type === 'tool_result' && block.tool_use_id) {
          outMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            content: serializeToolResultContent(block.content),
          });
        } else if (block.type === 'text' && block.text !== undefined) {
          userParts.push({ type: 'text', text: block.text });
        } else if (
          block.type === 'image' &&
          block.source?.type === 'base64' &&
          block.source.data
        ) {
          const mediaType = block.source.media_type || 'image/png';
          userParts.push({
            type: 'image_url',
            image_url: { url: `data:${mediaType};base64,${block.source.data}` },
          });
        }
      }

      if (userParts.length === 1 && userParts[0].type === 'text') {
        outMessages.push({ role: 'user', content: String(userParts[0].text) });
      } else if (userParts.length > 0) {
        outMessages.push({ role: 'user', content: userParts });
      }
    }
  }

  const body: OpenAIChatRequestBody = {
    model: params.model,
    messages: outMessages,
  };

  if (typeof params.max_tokens === 'number' && params.max_tokens > 0) {
    body.max_tokens = params.max_tokens;
  }

  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema ?? { type: 'object', properties: {} },
      },
    }));
  }

  if (params.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }

  return body;
}

function mapFinishReason(reason: string | null | undefined): string {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  return 'end_turn';
}

interface OpenAIStreamChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
  } | null;
}

export async function* translateOpenAISseToAnthropicEvents(
  sseLines: AsyncIterable<string>,
  model: string,
): AsyncGenerator<Record<string, unknown>> {
  yield {
    type: 'message_start',
    message: {
      id: `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };

  let activeBlock: 'text' | 'thinking' | 'tool_use' | null = null;
  let activeBlockIndex = -1;
  let activeToolIndex = -1;
  let finishReason: string | null = null;
  let inputTokens = 0;
  let outputTokens = 0;

  const closeActiveBlock = (): Record<string, unknown> | null => {
    if (activeBlock === null) return null;
    const idx = activeBlockIndex;
    activeBlock = null;
    activeToolIndex = -1;
    return { type: 'content_block_stop', index: idx };
  };

  for await (const rawLine of sseLines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;

    let chunk: OpenAIStreamChunk;
    try {
      chunk = JSON.parse(payload) as OpenAIStreamChunk;
    } catch {
      continue;
    }

    if (chunk.usage) {
      if (typeof chunk.usage.prompt_tokens === 'number') {
        inputTokens = chunk.usage.prompt_tokens;
      }
      if (typeof chunk.usage.completion_tokens === 'number') {
        outputTokens = chunk.usage.completion_tokens;
      }
    }

    const choice = chunk.choices?.[0];
    if (!choice) continue;

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) continue;

    if (delta.reasoning_content) {
      if (activeBlock !== 'thinking') {
        const stopEv = closeActiveBlock();
        if (stopEv) yield stopEv;
        activeBlockIndex++;
        activeBlock = 'thinking';
        yield {
          type: 'content_block_start',
          index: activeBlockIndex,
          content_block: { type: 'thinking', thinking: '' },
        };
      }
      yield {
        type: 'content_block_delta',
        index: activeBlockIndex,
        delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
      };
    }

    if (delta.content) {
      if (activeBlock !== 'text') {
        const stopEv = closeActiveBlock();
        if (stopEv) yield stopEv;
        activeBlockIndex++;
        activeBlock = 'text';
        yield {
          type: 'content_block_start',
          index: activeBlockIndex,
          content_block: { type: 'text', text: '' },
        };
      }
      yield {
        type: 'content_block_delta',
        index: activeBlockIndex,
        delta: { type: 'text_delta', text: delta.content },
      };
    }

    if (delta.tool_calls && delta.tool_calls.length > 0) {
      for (const tc of delta.tool_calls) {
        const tcIndex = tc.index ?? 0;
        if (activeBlock !== 'tool_use' || activeToolIndex !== tcIndex) {
          const stopEv = closeActiveBlock();
          if (stopEv) yield stopEv;
          activeBlockIndex++;
          activeBlock = 'tool_use';
          activeToolIndex = tcIndex;
          yield {
            type: 'content_block_start',
            index: activeBlockIndex,
            content_block: {
              type: 'tool_use',
              id: tc.id || `toolu_${activeBlockIndex}_${tcIndex}`,
              name: tc.function?.name || '',
              input: {},
            },
          };
        }
        if (tc.function?.arguments) {
          yield {
            type: 'content_block_delta',
            index: activeBlockIndex,
            delta: {
              type: 'input_json_delta',
              partial_json: tc.function.arguments,
            },
          };
        }
      }
    }
  }

  const finalStop = closeActiveBlock();
  if (finalStop) yield finalStop;

  yield {
    type: 'message_delta',
    delta: { stop_reason: mapFinishReason(finishReason) },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
  yield { type: 'message_stop' };
}

async function* readSseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        yield buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer) yield buffer;
  } finally {
    reader.releaseLock();
  }
}

function buildProviderHeaders(config: ResolvedLlmConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (config.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://statecraftapp.com';
    headers['X-Title'] = 'Statecraft';
  }
  return headers;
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
    const body = translateAnthropicRequestToOpenAI({
      model,
      max_tokens: params.max_tokens,
      system: params.system,
      messages: params.messages,
      tools: params.tools,
      stream: Boolean(params.stream),
    });

    const endpoint = `${config.baseUrl}/chat/completions`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: buildProviderHeaders(config),
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(
        `LLM provider "${config.provider}" (${endpoint}) returned HTTP ${res.status}: ${errText.slice(0, 500)}`,
      );
    }

    if (params.stream) {
      if (!res.body) {
        throw new Error(`LLM provider "${config.provider}" returned an empty stream body.`);
      }
      return translateOpenAISseToAnthropicEvents(readSseLines(res.body), model);
    }

    const json = (await res.json()) as {
      id?: string;
      model?: string;
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
        finish_reason?: string | null;
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const choice = json.choices?.[0];
    const content: Array<Record<string, unknown>> = [];
    if (choice?.message?.content) {
      content.push({ type: 'text', text: choice.message.content });
    }
    for (const tc of choice?.message?.tool_calls ?? []) {
      let parsedInput: unknown = {};
      if (tc.function?.arguments) {
        try {
          parsedInput = JSON.parse(tc.function.arguments);
        } catch {
          parsedInput = {};
        }
      }
      content.push({
        type: 'tool_use',
        id: tc.id || `toolu_${content.length}`,
        name: tc.function?.name || '',
        input: parsedInput,
      });
    }

    return {
      id: json.id || `msg_${Date.now()}`,
      type: 'message',
      role: 'assistant',
      model: json.model || model,
      content,
      stop_reason: mapFinishReason(choice?.finish_reason),
      usage: {
        input_tokens: json.usage?.prompt_tokens ?? 0,
        output_tokens: json.usage?.completion_tokens ?? 0,
      },
    };
  };

  const messagesApi = { create: createMessage };
  return {
    messages: messagesApi,
    beta: { messages: messagesApi },
  } as unknown as Anthropic;
}

export function createLlmClient(
  explicitAnthropicKey: string,
  env: NodeJS.ProcessEnv = process.env,
): Anthropic {
  const config = resolveLlmConfig(explicitAnthropicKey, env);
  if (config.provider === 'anthropic') {
    if (!config.apiKey) {
      throw new Error(
        'No Anthropic API key is set, so this cannot run on the server. Add a key in Account → Integrations, set ANTHROPIC_API_KEY, or configure LLM_PROVIDER (openai, openrouter, ollama). Without a key, runs started from the desktop app or with statecraft export, propose or pr-review use the local coding agent instead.',
      );
    }
    return new Anthropic({
      apiKey: config.apiKey,
      ...(config.baseUrl !== LLM_PROVIDER_REGISTRY.anthropic.defaultBaseUrl
        ? { baseURL: config.baseUrl }
        : {}),
    });
  }

  if (config.requiresApiKey && !config.apiKey) {
    const expectedVars = LLM_PROVIDER_REGISTRY[config.provider].apiKeyEnvVars.join(' or ');
    throw new Error(
      `LLM provider "${config.provider}" requires an API key. Set ${expectedVars} in the server environment.`,
    );
  }

  return createOpenAICompatibleAnthropicAdapter(config);
}
