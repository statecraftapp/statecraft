import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveLlmConfig,
  resolveLlmProviderName,
  translateAnthropicRequestToOpenAI,
  translateOpenAISseToAnthropicEvents,
} from '../llmProvider.js';

describe('llmProvider registry', () => {
  it('defaults to anthropic when an explicit key is supplied', () => {
    const cfg = resolveLlmConfig('sk-ant-test', {});
    assert.equal(cfg.provider, 'anthropic');
    assert.equal(cfg.apiKey, 'sk-ant-test');
    assert.equal(cfg.requiresApiKey, true);
  });

  it('resolves explicit LLM_PROVIDER presets for openai, openrouter, and ollama', () => {
    const openai = resolveLlmConfig('', {
      LLM_PROVIDER: 'openai',
      OPENAI_API_KEY: 'sk-openai',
    });
    assert.equal(openai.provider, 'openai');
    assert.equal(openai.baseUrl, 'https://api.openai.com/v1');
    assert.equal(openai.model, 'gpt-4.1');
    assert.equal(openai.apiKey, 'sk-openai');

    const openrouter = resolveLlmConfig('', {
      LLM_PROVIDER: 'openrouter',
      OPENROUTER_API_KEY: 'sk-or-123',
      LLM_MODEL: 'openai/gpt-4.1-mini',
    });
    assert.equal(openrouter.provider, 'openrouter');
    assert.equal(openrouter.baseUrl, 'https://openrouter.ai/api/v1');
    assert.equal(openrouter.model, 'openai/gpt-4.1-mini');

    const ollama = resolveLlmConfig('', {
      LLM_PROVIDER: 'ollama',
      OLLAMA_BASE_URL: 'http://localhost:11434/v1/',
    });
    assert.equal(ollama.provider, 'ollama');
    assert.equal(ollama.baseUrl, 'http://localhost:11434/v1');
    assert.equal(ollama.requiresApiKey, false);
    assert.equal(ollama.model, 'qwen2.5-coder:32b');
  });

  it('auto-detects provider from env vars when LLM_PROVIDER and Anthropic key are unset', () => {
    assert.equal(resolveLlmProviderName({ OPENROUTER_API_KEY: 'sk-or' }), 'openrouter');
    assert.equal(resolveLlmProviderName({ OPENAI_API_KEY: 'sk-oai' }), 'openai');
    assert.equal(resolveLlmProviderName({ OLLAMA_MODEL: 'llama3.3' }), 'ollama');
  });

  it('rejects unknown LLM_PROVIDER values', () => {
    assert.throws(
      () => resolveLlmProviderName({ LLM_PROVIDER: 'unknown-provider' }),
      /Unsupported LLM_PROVIDER/,
    );
  });

  it('translates Anthropic system, images, tool_use, and tool_result into OpenAI Chat format', () => {
    const body = translateAnthropicRequestToOpenAI({
      model: 'gpt-4.1',
      max_tokens: 4096,
      stream: true,
      system: [{ type: 'text', text: 'System instructions' }],
      tools: [
        {
          name: 'read_file',
          description: 'Reads a file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect this screenshot' },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking file.' },
            { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
            { type: 'text', text: 'Continue.' },
          ],
        },
      ],
    });

    assert.equal(body.model, 'gpt-4.1');
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(body.tools?.length, 1);
    assert.equal(body.tools?.[0].function.name, 'read_file');

    assert.equal(body.messages[0].role, 'system');
    assert.equal(body.messages[0].content, 'System instructions');
    assert.equal(body.messages[1].role, 'user');
    assert.ok(Array.isArray(body.messages[1].content));
    assert.equal(body.messages[2].role, 'assistant');
    assert.equal(body.messages[2].tool_calls?.[0].id, 'call_1');
    assert.equal(body.messages[3].role, 'tool');
    assert.equal(body.messages[3].tool_call_id, 'call_1');
    assert.equal(body.messages[3].content, 'file body');
    assert.equal(body.messages[4].role, 'user');
    assert.equal(body.messages[4].content, 'Continue.');
  });

  it('translates OpenAI SSE chunks (reasoning, text, tool_calls, usage) to Anthropic stream events', async () => {
    async function* fakeSse() {
      yield 'data: {"choices":[{"delta":{"reasoning_content":"Plan step"}}]}';
      yield 'data: {"choices":[{"delta":{"content":"Hello "}}]}';
      yield 'data: {"choices":[{"delta":{"content":"world"}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"x.ts\\"}"}}]},"finish_reason":"tool_calls"}]}';
      yield 'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45}}';
      yield 'data: [DONE]';
    }

    const events: Array<Record<string, unknown>> = [];
    for await (const ev of translateOpenAISseToAnthropicEvents(fakeSse(), 'gpt-4.1')) {
      events.push(ev);
    }

    const types = events.map((e) => e.type);
    assert.equal(types[0], 'message_start');
    assert.equal(types[types.length - 1], 'message_stop');

    const deltaEv = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
      usage: { input_tokens: number; output_tokens: number };
    };
    assert.equal(deltaEv.delta.stop_reason, 'tool_use');
    assert.deepEqual(deltaEv.usage, { input_tokens: 120, output_tokens: 45 });

    const textDeltas = events
      .filter((e) => e.type === 'content_block_delta')
      .map((e) => e.delta as { type: string; text?: string; thinking?: string; partial_json?: string });
    assert.equal(
      textDeltas
        .filter((d) => d.type === 'thinking_delta')
        .map((d) => d.thinking)
        .join(''),
      'Plan step',
    );
    assert.equal(
      textDeltas
        .filter((d) => d.type === 'text_delta')
        .map((d) => d.text)
        .join(''),
      'Hello world',
    );
    assert.equal(
      textDeltas
        .filter((d) => d.type === 'input_json_delta')
        .map((d) => d.partial_json)
        .join(''),
      '{"path":"x.ts"}',
    );
  });
});
