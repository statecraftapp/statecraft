// Shared OpenAI Chat Completions <-> Anthropic Messages API translator.
//
// Used by both the backend in-editor chat proxy (`/api/editor-agent/stream`)
// and the journey-worker OpenAI-compatible adapter. Dependency-free.

import type { LlmProviderName } from './llmProvider';

export interface AnthropicContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  /** Optional provider metadata (e.g. Gemini `extra_content.google.thought_signature`). */
  extra_content?: Record<string, unknown>;
  source?: {
    type?: string;
    media_type?: string;
    data?: string;
    url?: string;
  };
}

export interface AnthropicMessageParam {
  role: 'user' | 'assistant';
  content: unknown;
}

export interface AnthropicToolParam {
  name: string;
  description?: string;
  input_schema?: unknown;
}

export interface OpenAIChatToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  extra_content?: Record<string, unknown>;
}

export interface OpenAIChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<Record<string, unknown>> | null;
  tool_call_id?: string;
  tool_calls?: OpenAIChatToolCall[];
}

export interface OpenAIChatRequestBody {
  model: string;
  messages: OpenAIChatMessage[];
  max_tokens?: number;
  max_completion_tokens?: number;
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

/**
 * Redact anything resembling an API key or Bearer token (plus an optional
 * active secret key string) from upstream error text and truncate to `maxLen`.
 */
export function sanitizeLlmErrorText(raw: string, maxLen = 500, activeApiKey?: string): string {
  let text = raw;
  if (activeApiKey && activeApiKey.length >= 6) {
    text = text.split(activeApiKey).join('[redacted]');
  }
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk-ant-|sk-proj-|sk-or-|sk-|AIza)[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .slice(0, maxLen);
}

function toAnthropicBlocks(content: unknown): AnthropicContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content as AnthropicContentBlock[];
  return [{ type: 'text', text: String(content ?? '') }];
}

/**
 * Strip unsigned `thinking` blocks (missing/empty `signature`) from message
 * history before sending to Anthropic's native `/v1/messages` API. If removing
 * unsigned thinking blocks empties an assistant turn, merges any resulting
 * consecutive `user` turns so Anthropic's strict alternating-role requirement
 * is preserved.
 */
export function stripUnsignedThinkingBlocks<T extends AnthropicMessageParam>(messages: T[]): T[] {
  const filtered: T[] = [];
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      const blocks = msg.content as AnthropicContentBlock[];
      const kept = blocks.filter(
        (b) => b.type !== 'thinking' || (typeof b.signature === 'string' && b.signature.length > 0),
      );
      if (kept.length === 0) continue;
      filtered.push(kept.length === blocks.length ? msg : ({ ...msg, content: kept } as T));
    } else {
      filtered.push(msg);
    }
  }

  // Coalesce any adjacent messages of the same role created by dropping an empty turn.
  const coalesced: T[] = [];
  for (const msg of filtered) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.role === msg.role) {
      coalesced[coalesced.length - 1] = {
        ...prev,
        content: [...toAnthropicBlocks(prev.content), ...toAnthropicBlocks(msg.content)],
      } as T;
    } else {
      coalesced.push(msg);
    }
  }
  return coalesced;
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

function serializeToolResultContent(content: unknown, isError?: boolean): string {
  let body: string;
  if (typeof content === 'string') {
    body = content;
  } else if (Array.isArray(content)) {
    body = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object' && 'text' in item) {
          return String((item as { text?: unknown }).text ?? '');
        }
        return JSON.stringify(item);
      })
      .join('\n');
  } else if (content === null || content === undefined) {
    body = '';
  } else {
    body = JSON.stringify(content);
  }
  return isError ? `Error: ${body}` : body;
}

/**
 * Recursively sanitize a JSON Schema for Gemini's OpenAI-compatible endpoint,
 * which converts `parameters` to its protobuf `Schema` and rejects `$schema`,
 * `additionalProperties`, `propertyNames`, `const`, and unresolved `$defs`/`$ref`.
 */
export function sanitizeSchemaForGemini(
  schema: unknown,
  defs: Record<string, unknown> = {},
  seenRefs: Set<string> = new Set(),
): unknown {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeSchemaForGemini(item, defs, seenRefs));
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }
  const input = schema as Record<string, unknown>;

  // Collect local $defs / definitions so `$ref` can be inlined before stripping.
  const localDefs: Record<string, unknown> = { ...defs };
  for (const defKey of ['$defs', 'definitions'] as const) {
    const rawDefs = input[defKey];
    if (rawDefs && typeof rawDefs === 'object' && !Array.isArray(rawDefs)) {
      Object.assign(localDefs, rawDefs as Record<string, unknown>);
    }
  }

  if (typeof input.$ref === 'string') {
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(input.$ref);
    const refName = match?.[1];
    if (refName && refName in localDefs && !seenRefs.has(refName)) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(refName);
      return sanitizeSchemaForGemini(localDefs[refName], localDefs, nextSeen);
    }
    return { type: 'object' };
  }

  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (
      key === '$schema' ||
      key === 'additionalProperties' ||
      key === 'propertyNames' ||
      key === '$id' ||
      key === '$defs' ||
      key === 'definitions' ||
      key === '$ref'
    ) {
      continue;
    }
    if (key === 'const') {
      out.enum = [value];
      if (!out.type && typeof value === 'string') out.type = 'string';
      else if (!out.type && typeof value === 'number') out.type = 'number';
      else if (!out.type && typeof value === 'boolean') out.type = 'boolean';
      continue;
    }
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propVal] of Object.entries(value as Record<string, unknown>)) {
        props[propName] = sanitizeSchemaForGemini(propVal, localDefs, seenRefs);
      }
      if (Object.keys(props).length > 0) {
        out.properties = props;
      }
      continue;
    }
    if (key === 'type' && Array.isArray(value)) {
      const nonNullTypes = value.filter((t): t is string => typeof t === 'string' && t !== 'null');
      if (nonNullTypes.length === 1) {
        out.type = nonNullTypes[0];
      }
      continue;
    }
    if ((key === 'anyOf' || key === 'oneOf') && Array.isArray(value)) {
      const nonNull = value.filter(
        (v) => !(v && typeof v === 'object' && (v as Record<string, unknown>).type === 'null'),
      );
      if (nonNull.length === 1) {
        const collapsed = sanitizeSchemaForGemini(nonNull[0], localDefs, seenRefs);
        if (collapsed && typeof collapsed === 'object') {
          Object.assign(out, collapsed as Record<string, unknown>);
        }
      } else if (nonNull.length > 1) {
        const sanitizedBranches = nonNull
          .map((b) => sanitizeSchemaForGemini(b, localDefs, seenRefs))
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === 'object' && !Array.isArray(b)));
        const allTypes = sanitizedBranches
          .map((v) => v.type)
          .filter((t): t is string => typeof t === 'string');
        if (allTypes.length === sanitizedBranches.length && new Set(allTypes).size === 1) {
          const sharedType = allTypes[0];
          const allEnums = sanitizedBranches.every((b) => Array.isArray(b.enum));
          if (allEnums) {
            const merged = new Set<unknown>();
            for (const b of sanitizedBranches) {
              for (const item of b.enum as unknown[]) merged.add(item);
            }
            out.type = sharedType;
            out.enum = Array.from(merged);
          } else if (sharedType === 'object') {
            const mergedProps: Record<string, unknown> = {};
            for (const b of sanitizedBranches) {
              if (b.properties && typeof b.properties === 'object' && !Array.isArray(b.properties)) {
                Object.assign(mergedProps, b.properties as Record<string, unknown>);
              }
            }
            out.type = 'object';
            if (Object.keys(mergedProps).length > 0) {
              out.properties = mergedProps;
            }
          } else {
            out.type = sharedType;
          }
        }
        // Mixed types (e.g. string | number | boolean): omit `type` so Gemini
        // accepts any primitive/JSON value rather than rejecting numbers/booleans.
      }
      continue;
    }
    out[key] = sanitizeSchemaForGemini(value, localDefs, seenRefs);
  }

  // Ensure root/object schemas always declare `type: 'object'` when `properties` is present.
  if (out.properties && !out.type) {
    out.type = 'object';
  }
  return out;
}

function usesMaxCompletionTokens(provider: LlmProviderName | undefined, model: string): boolean {
  if (provider !== 'openai') return false;
  const lower = model.trim().toLowerCase();
  return /^o[1-9]/.test(lower) || /^gpt-5/.test(lower);
}

export function translateAnthropicRequestToOpenAI(params: {
  model: string;
  max_tokens?: number;
  /**
   * When true, forward `max_tokens` (or `max_completion_tokens` for OpenAI
   * reasoning/GPT-5 models). When false/omitted, omit token limits so models
   * with lower completion caps (e.g. gpt-4.1 at 32k, gpt-4o at 16k, Ollama at
   * 8k) do not reject Anthropic's 64k default with HTTP 400.
   */
  explicitMaxTokens?: boolean;
  provider?: LlmProviderName;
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
      const toolCalls: OpenAIChatToolCall[] = [];

      for (const block of blocks) {
        if (block.type === 'text' && block.text) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use' && block.id && block.name) {
          const tc: OpenAIChatToolCall = {
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input ?? {}),
            },
          };
          if (block.extra_content && typeof block.extra_content === 'object') {
            tc.extra_content = block.extra_content;
          }
          toolCalls.push(tc);
        }
      }

      // Skip thinking-only assistant turns: `{ role: 'assistant', content: null }`
      // without `tool_calls` is rejected by OpenAI and Gemini with HTTP 400.
      if (textParts.length === 0 && toolCalls.length === 0) {
        continue;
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
            content: serializeToolResultContent(block.content, block.is_error),
          });
        } else if (block.type === 'text' && block.text !== undefined) {
          userParts.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.source) {
          if (block.source.type === 'base64' && block.source.data) {
            const mediaType = block.source.media_type || 'image/png';
            userParts.push({
              type: 'image_url',
              image_url: { url: `data:${mediaType};base64,${block.source.data}` },
            });
          } else if (block.source.type === 'url' && block.source.url) {
            userParts.push({
              type: 'image_url',
              image_url: { url: block.source.url },
            });
          }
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

  if (params.explicitMaxTokens && typeof params.max_tokens === 'number' && params.max_tokens > 0) {
    if (usesMaxCompletionTokens(params.provider, params.model)) {
      body.max_completion_tokens = params.max_tokens;
    } else {
      body.max_tokens = params.max_tokens;
    }
  }

  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools.map((tool) => {
      const rawParams = tool.input_schema ?? { type: 'object', properties: {} };
      const parameters =
        params.provider === 'gemini' ? sanitizeSchemaForGemini(rawParams) : rawParams;
      return {
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters,
        },
      };
    });
  }

  if (params.stream) {
    body.stream = true;
    // Some self-hosted OpenAI-compatible servers reject `stream_options`.
    if (params.provider !== 'custom') {
      body.stream_options = { include_usage: true };
    }
  }

  return body;
}

function mapFinishReason(reason: string | null | undefined, hadToolCalls: boolean): string {
  if (reason === 'tool_calls') return 'tool_use';
  if (reason === 'length') return 'max_tokens';
  if (hadToolCalls && (reason === 'stop' || !reason)) return 'tool_use';
  return 'end_turn';
}

interface OpenAIStreamToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: Record<string, unknown>;
}

interface OpenAIStreamChunk {
  error?: { message?: string; type?: string; code?: unknown } | string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: OpenAIStreamToolCallDelta[];
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  } | null;
}

interface BufferedToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
  extra_content?: Record<string, unknown>;
}

export async function* translateOpenAISseToAnthropicEvents(
  sseLines: AsyncIterable<string>,
  model: string,
  activeApiKey?: string,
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

  let activeBlock: 'text' | 'thinking' | null = null;
  let activeBlockIndex = -1;
  let finishReason: string | null = null;
  let sawDone = false;
  let sawAnyContent = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadInputTokens = 0;

  // Buffer tool_calls by their OpenAI delta `index` and emit each tool call as
  // a contiguous, non-interleaved Anthropic block sequence at flush time. This
  // handles providers that interleave chunks across parallel tool calls and
  // keeps single-active-block SSE consumers (worker loops + editorAgentClient)
  // completely safe.
  const bufferedTools = new Map<number, BufferedToolCall>();
  const toolOrder: number[] = [];

  const closeActiveBlock = (): Record<string, unknown> | null => {
    if (activeBlock === null) return null;
    const idx = activeBlockIndex;
    activeBlock = null;
    return { type: 'content_block_stop', index: idx };
  };

  let nextSyntheticToolIndex = 0;
  const pendingDataLines: string[] = [];

  const parseChunk = (payload: string): OpenAIStreamChunk | null => {
    try {
      return JSON.parse(payload) as OpenAIStreamChunk;
    } catch {
      return null;
    }
  };

  function* processChunk(chunk: OpenAIStreamChunk): Generator<Record<string, unknown>, boolean> {
    if (chunk.error) {
      const errMsg =
        typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error.message || JSON.stringify(chunk.error);
      yield {
        type: 'error',
        error: {
          type: 'api_error',
          message: sanitizeLlmErrorText(errMsg, 500, activeApiKey),
        },
      };
      return true;
    }

    if (chunk.usage) {
      if (typeof chunk.usage.prompt_tokens === 'number') {
        inputTokens = chunk.usage.prompt_tokens;
      }
      if (typeof chunk.usage.completion_tokens === 'number') {
        outputTokens = chunk.usage.completion_tokens;
      }
      if (typeof chunk.usage.prompt_tokens_details?.cached_tokens === 'number') {
        cacheReadInputTokens = chunk.usage.prompt_tokens_details.cached_tokens;
      }
    }

    const choice = chunk.choices?.[0];
    if (!choice) return false;

    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }

    const delta = choice.delta;
    if (!delta) return false;

    const reasoning = delta.reasoning_content || delta.reasoning;
    if (reasoning) {
      sawAnyContent = true;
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
        delta: { type: 'thinking_delta', thinking: reasoning },
      };
    }

    if (delta.content) {
      sawAnyContent = true;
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
        let tcIndex: number;
        if (typeof tc.index === 'number') {
          tcIndex = tc.index;
          if (tcIndex >= nextSyntheticToolIndex) {
            nextSyntheticToolIndex = tcIndex + 1;
          }
          // If a provider reuses an index (e.g. 0) for a distinct new tool call ID,
          // allocate a fresh slot instead of corrupting the previous tool call.
          const existing = bufferedTools.get(tcIndex);
          if (existing && tc.id && existing.id && tc.id !== existing.id) {
            tcIndex = nextSyntheticToolIndex++;
          }
        } else {
          tcIndex = nextSyntheticToolIndex++;
        }
        let entry = bufferedTools.get(tcIndex);
        if (!entry) {
          entry = {
            index: tcIndex,
            id: tc.id || `toolu_${Date.now()}_${tcIndex}`,
            name: tc.function?.name || '',
            arguments: '',
          };
          bufferedTools.set(tcIndex, entry);
          toolOrder.push(tcIndex);
        } else {
          if (tc.id) entry.id = tc.id;
          // Some OpenAI-compatible providers (Ollama, vLLM, LiteLLM) repeat the
          // full function name on every chunk instead of omitting it after chunk 0.
          if (tc.function?.name && !entry.name) {
            entry.name = tc.function.name;
          }
        }
        if (tc.function?.arguments) {
          entry.arguments += tc.function.arguments;
        }
        if (tc.extra_content && typeof tc.extra_content === 'object') {
          entry.extra_content = { ...(entry.extra_content ?? {}), ...tc.extra_content };
        }
      }
    }
    return false;
  }

  for await (const rawLine of sseLines) {
    const line = rawLine.trim();
    if (!line) {
      if (pendingDataLines.length > 0) {
        const joined = pendingDataLines.join('\n').trim();
        pendingDataLines.length = 0;
        if (joined === '[DONE]') {
          sawDone = true;
        } else if (joined) {
          const parsed = parseChunk(joined);
          if (parsed) {
            const aborted = yield* processChunk(parsed);
            if (aborted) return;
          }
        }
      }
      continue;
    }
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      pendingDataLines.length = 0;
      sawDone = true;
      continue;
    }
    pendingDataLines.push(payload);
    const candidate = pendingDataLines.length === 1 ? payload : pendingDataLines.join('\n');
    const parsed = parseChunk(candidate);
    if (parsed) {
      pendingDataLines.length = 0;
      const aborted = yield* processChunk(parsed);
      if (aborted) return;
    }
  }

  if (pendingDataLines.length > 0) {
    const joined = pendingDataLines.join('\n').trim();
    pendingDataLines.length = 0;
    if (joined === '[DONE]') {
      sawDone = true;
    } else if (joined) {
      const parsed = parseChunk(joined);
      if (parsed) {
        const aborted = yield* processChunk(parsed);
        if (aborted) return;
      }
    }
  }

  const finalStop = closeActiveBlock();
  if (finalStop) yield finalStop;

  let emittedToolCount = 0;
  for (const tcIndex of toolOrder) {
    const entry = bufferedTools.get(tcIndex);
    if (!entry || !entry.name) continue;
    emittedToolCount++;
    activeBlockIndex++;
    const contentBlock: Record<string, unknown> = {
      type: 'tool_use',
      id: entry.id,
      name: entry.name,
      input: {},
    };
    if (entry.extra_content) {
      contentBlock.extra_content = entry.extra_content;
    }
    yield {
      type: 'content_block_start',
      index: activeBlockIndex,
      content_block: contentBlock,
    };
    if (entry.arguments) {
      yield {
        type: 'content_block_delta',
        index: activeBlockIndex,
        delta: {
          type: 'input_json_delta',
          partial_json: entry.arguments,
        },
      };
    }
    yield {
      type: 'content_block_stop',
      index: activeBlockIndex,
    };
  }

  if (!sawDone && !finishReason && !sawAnyContent && emittedToolCount === 0) {
    yield {
      type: 'error',
      error: {
        type: 'api_error',
        message: 'LLM stream ended unexpectedly without any response.',
      },
    };
    return;
  }

  const uncachedInput = Math.max(0, inputTokens - cacheReadInputTokens);
  const usage: Record<string, number> = {
    input_tokens: uncachedInput,
    output_tokens: outputTokens,
  };
  if (cacheReadInputTokens > 0) {
    usage.cache_read_input_tokens = cacheReadInputTokens;
  }

  yield {
    type: 'message_delta',
    delta: { stop_reason: mapFinishReason(finishReason, emittedToolCount > 0) },
    usage,
  };
  yield { type: 'message_stop' };
}

const MAX_SSE_LINE_CHARS = 2 * 1024 * 1024;

export async function* readSseLines(
  body: ReadableStream<Uint8Array>,
  maxLineChars = MAX_SSE_LINE_CHARS,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finished = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        yield buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        newlineIdx = buffer.indexOf('\n');
      }
      if (buffer.length > maxLineChars) {
        // Shared with journey-worker; throw a plain Error rather than BackendError.
        // eslint-disable-next-line no-restricted-syntax
        throw new Error(`SSE line exceeded maximum length (${maxLineChars} characters).`);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > maxLineChars) {
      // Shared with journey-worker; throw a plain Error rather than BackendError.
      // eslint-disable-next-line no-restricted-syntax
      throw new Error(`SSE line exceeded maximum length (${maxLineChars} characters).`);
    }
    if (buffer) yield buffer;
  } finally {
    if (!finished) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

export function formatAnthropicSseEvent(event: Record<string, unknown>): string {
  const type = typeof event.type === 'string' ? event.type : 'message';
  return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function buildProviderHeaders(config: {
  provider: LlmProviderName;
  apiKey: string;
}): Record<string, string> {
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
