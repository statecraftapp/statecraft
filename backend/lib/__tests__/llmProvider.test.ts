import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  isLlmProviderName,
  resolveServerLlmConfig,
  resolveUserByoLlmConfig,
  serverLlmSummaryFromEnv,
  validateByoLlmInput,
} from '../llmProvider';
import {
  readSseLines,
  sanitizeLlmErrorText,
  sanitizeSchemaForGemini,
  stripUnsignedThinkingBlocks,
  translateAnthropicRequestToOpenAI,
  translateOpenAISseToAnthropicEvents,
} from '../llmTranslation';
import { readBoundedText, ssrfSafeFetch } from '../llmFetch';
import { checkLlmBaseUrlForSsrf, isMetadataHost, isPrivateHost } from '../ssrfGuard';

describe('backend/lib/llmProvider', () => {
  it('auto-detects gemini and custom server providers', () => {
    const gemini = resolveServerLlmConfig({ GEMINI_API_KEY: 'AIzaTestKey12345' });
    assert.equal(gemini.provider, 'gemini');
    assert.equal(gemini.model, 'gemini-2.5-pro');
    assert.equal(gemini.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(gemini.configured, true);

    const custom = resolveServerLlmConfig({
      LLM_BASE_URL: 'https://llm.internal.example/v1/',
      LLM_MODEL: 'llama-3.3-70b',
    });
    assert.equal(custom.provider, 'custom');
    assert.equal(custom.baseUrl, 'https://llm.internal.example/v1');
    assert.equal(custom.model, 'llama-3.3-70b');
    assert.equal(custom.configured, true);
  });

  it('defaults legacy user BYO rows without provider to anthropic', () => {
    const cfg = resolveUserByoLlmConfig({ apiKey: 'sk-ant-legacy-key-123456' });
    assert.equal(cfg.provider, 'anthropic');
    assert.equal(cfg.byoKey, true);
    assert.equal(cfg.configured, true);
    assert.equal(cfg.userSuppliedBaseUrl, false);
  });

  it('resolves keyless Ollama BYO row as configured without requiring an API key', () => {
    const cfg = resolveUserByoLlmConfig({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5-coder:32b',
    });
    assert.equal(cfg.provider, 'ollama');
    assert.equal(cfg.apiKey, '');
    assert.equal(cfg.configured, true);
    assert.equal(cfg.byoKey, true);
    assert.equal(cfg.userSuppliedBaseUrl, true);
  });

  it('validates BYO inputs and enforces SSRF policy for custom/ollama base URLs', () => {
    // Team server (no private hosts allowed): blocks ollama loopback and http:// public custom URLs.
    const teamOllama = validateByoLlmInput({ provider: 'ollama' }, {});
    assert.equal(teamOllama.ok, false);

    const teamHttpCustom = validateByoLlmInput(
      { provider: 'custom', baseUrl: 'http://api.example.com/v1', model: 'm1' },
      {},
    );
    assert.equal(teamHttpCustom.ok, false);

    const teamHttpsCustom = validateByoLlmInput(
      { provider: 'custom', baseUrl: 'https://api.example.com/v1', model: 'm1' },
      {},
    );
    assert.equal(teamHttpsCustom.ok, true);

    // Local mode allows Ollama on loopback, but still blocks cloud metadata.
    const localOllama = validateByoLlmInput({ provider: 'ollama' }, { LOCAL_SINGLE_USER: '1' });
    assert.equal(localOllama.ok, true);

    const localMetadata = validateByoLlmInput(
      { provider: 'custom', baseUrl: 'http://169.254.169.254/latest/meta-data', model: 'm1' },
      { LOCAL_SINGLE_USER: '1' },
    );
    assert.equal(localMetadata.ok, false);

    // STATECRAFT_BLOCK_PRIVATE_HOSTS overrides LOCAL_SINGLE_USER.
    const blockedLocal = validateByoLlmInput(
      { provider: 'ollama' },
      { LOCAL_SINGLE_USER: '1', STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' },
    );
    assert.equal(blockedLocal.ok, false);

    // Fixed cloud providers reject custom base URLs in BYO.
    const openaiCustomUrl = validateByoLlmInput(
      { provider: 'openai', apiKey: 'sk-proj-1234567890', baseUrl: 'https://evil.example/v1' },
      {},
    );
    assert.equal(openaiCustomUrl.ok, false);

    // Rejects userinfo / query smuggling in base URLs.
    const smuggled = checkLlmBaseUrlForSsrf('https://user:pass@api.example.com/v1?k=1');
    assert.equal(smuggled.ok, false);
  });

  it('normalizes Anthropic latest/opus-latest aliases so dynamic resolution runs', () => {
    const serverLatest = resolveServerLlmConfig({
      ANTHROPIC_API_KEY: 'sk-ant-test-12345678901234',
      ANTHROPIC_MODEL: 'latest',
    });
    assert.equal(serverLatest.explicitModel, false);
    assert.notEqual(serverLatest.model, 'latest');

    const byoLatest = resolveUserByoLlmConfig({
      provider: 'anthropic',
      apiKey: 'sk-ant-test-12345678901234',
      model: 'opus-latest',
    });
    assert.equal(byoLatest.explicitModel, false);
    assert.notEqual(byoLatest.model, 'opus-latest');
  });

  it('rejects trailing-dot private/metadata hosts and port 0 in checkLlmBaseUrlForSsrf', () => {
    assert.equal(checkLlmBaseUrlForSsrf('https://localhost./v1', { allowPrivate: false }).ok, false);
    assert.equal(
      checkLlmBaseUrlForSsrf('https://metadata.google.internal./v1', { allowPrivate: true }).ok,
      false,
    );
    assert.equal(checkLlmBaseUrlForSsrf('https://api.example.com:0/v1').ok, false);
    assert.equal(
      checkLlmBaseUrlForSsrf('http://localhost.:11434/v1', { allowPrivate: true }).ok,
      true,
    );
  });

  it('serverLlmSummaryFromEnv falls back safely on invalid LLM_PROVIDER', () => {
    const summary = serverLlmSummaryFromEnv({ LLM_PROVIDER: 'invalid-xyz' });
    assert.equal(summary.provider, 'anthropic');
    assert.equal(summary.configured, false);
  });
});

describe('backend/lib/llmTranslation', () => {
  it('omits max_tokens by default and uses max_completion_tokens for OpenAI reasoning/GPT-5 models', () => {
    const defaultBody = translateAnthropicRequestToOpenAI({
      model: 'gpt-4.1',
      provider: 'openai',
      max_tokens: 64_000,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(defaultBody.max_tokens, undefined);
    assert.equal(defaultBody.max_completion_tokens, undefined);

    const gpt5Body = translateAnthropicRequestToOpenAI({
      model: 'gpt-5',
      provider: 'openai',
      max_tokens: 16_000,
      explicitMaxTokens: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(gpt5Body.max_tokens, undefined);
    assert.equal(gpt5Body.max_completion_tokens, 16_000);
  });

  it('supports URL-based images (Figma) and skips thinking-only assistant turns', () => {
    const body = translateAnthropicRequestToOpenAI({
      model: 'gpt-4.1',
      provider: 'openai',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Build this frame' },
            { type: 'image', source: { type: 'url', url: 'https://figma-alpha.s3.amazonaws.com/f.png' } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'hmm', signature: '' }],
        },
      ],
    });
    assert.equal(body.messages.length, 1);
    assert.ok(Array.isArray(body.messages[0].content));
    assert.deepEqual((body.messages[0].content as Array<Record<string, unknown>>)[1], {
      type: 'image_url',
      image_url: { url: 'https://figma-alpha.s3.amazonaws.com/f.png' },
    });
  });

  it('sanitizes Zod v4 tool schemas (const, $defs/$ref, mixed anyOf) for Gemini and preserves thought_signature', () => {
    const sanitized = sanitizeSchemaForGemini({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      additionalProperties: false,
      propertyNames: { type: 'string' },
      $defs: {
        Item: { type: 'object', properties: { kind: { const: 'box' } }, additionalProperties: false },
      },
      properties: {
        optionalVal: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        mixedVal: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
        item: { $ref: '#/$defs/Item' },
      },
    }) as Record<string, unknown>;
    assert.equal('$schema' in sanitized, false);
    assert.equal('additionalProperties' in sanitized, false);
    assert.equal('propertyNames' in sanitized, false);
    const props = sanitized.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(props.optionalVal, { type: 'string' });
    assert.equal('type' in props.mixedVal, false);
    assert.deepEqual(props.item, {
      type: 'object',
      properties: { kind: { enum: ['box'], type: 'string' } },
    });

    const body = translateAnthropicRequestToOpenAI({
      model: 'gemini-2.5-pro',
      provider: 'gemini',
      messages: [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'call_1',
              name: 'read_file',
              input: { path: 'a.ts' },
              extra_content: { google: { thought_signature: 'sig_abc' } },
            },
          ],
        },
      ],
    });
    assert.deepEqual(body.messages[0].tool_calls?.[0].extra_content, {
      google: { thought_signature: 'sig_abc' },
    });
  });

  it('buffers interleaved parallel tool_calls, avoids duplicating repeated names, and handles truncated/error streams', async () => {
    async function* interleavedSse() {
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c0","function":{"name":"read_file","arguments":"{\\"x\\":"}}]}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"c1","function":{"name":"b","arguments":"{\\"y\\":2}"}}]}}]}';
      // Providers like Ollama/vLLM repeat `function.name` on subsequent chunks:
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"read_file","arguments":"1}"}}]},"finish_reason":"stop"}]}';
      yield 'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":40}}}';
      yield 'data: [DONE]';
    }

    const events: Array<Record<string, unknown>> = [];
    for await (const ev of translateOpenAISseToAnthropicEvents(interleavedSse(), 'gpt-4.1')) {
      events.push(ev);
    }

    const starts = events.filter((e) => e.type === 'content_block_start');
    assert.equal(starts.length, 2);
    assert.equal((starts[0].content_block as { id: string; name: string }).id, 'c0');
    assert.equal((starts[0].content_block as { id: string; name: string }).name, 'read_file');
    assert.equal((starts[1].content_block as { id: string; name: string }).id, 'c1');

    const msgDelta = events.find((e) => e.type === 'message_delta') as {
      delta: { stop_reason: string };
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
    };
    assert.equal(msgDelta.delta.stop_reason, 'tool_use');
    assert.equal(msgDelta.usage.input_tokens, 60);
    assert.equal(msgDelta.usage.cache_read_input_tokens, 40);

    async function* errorSse() {
      yield 'data: {"error":{"message":"Upstream failed with Bearer sk-ant-secret1234567890"}}';
    }
    const errEvents: Array<Record<string, unknown>> = [];
    for await (const ev of translateOpenAISseToAnthropicEvents(errorSse(), 'gpt-4.1')) {
      errEvents.push(ev);
    }
    const errEv = errEvents.find((e) => e.type === 'error') as { error: { message: string } };
    assert.ok(errEv);
    assert.doesNotMatch(errEv.error.message, /sk-ant-secret/);

    // Truncated empty stream without [DONE] or finish_reason yields error.
    async function* emptySse() {
      yield '';
    }
    const truncEvents: Array<Record<string, unknown>> = [];
    for await (const ev of translateOpenAISseToAnthropicEvents(emptySse(), 'gpt-4.1')) {
      truncEvents.push(ev);
    }
    assert.ok(truncEvents.some((e) => e.type === 'error'));
  });

  it('strips unsigned thinking blocks, coalesces adjacent user turns, and redacts custom API keys', () => {
    const cleaned = stripUnsignedThinkingBlocks([
      { role: 'user', content: 'first' },
      {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'from deepseek', signature: '' }],
      },
      { role: 'user', content: 'second' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'signed', signature: 'sig123' },
          { type: 'text', text: 'hello' },
        ],
      },
    ]);
    // Dropping the thinking-only assistant turn must merge the two adjacent user turns.
    assert.equal(cleaned.length, 2);
    assert.equal(cleaned[0].role, 'user');
    assert.ok(Array.isArray(cleaned[0].content));
    assert.equal((cleaned[0].content as unknown[]).length, 2);
    assert.equal(cleaned[1].role, 'assistant');

    const redacted = sanitizeLlmErrorText(
      'Invalid key sk-proj-abcdefghij1234 and gsk_custom_secret_token_999',
      500,
      'gsk_custom_secret_token_999',
    );
    assert.doesNotMatch(redacted, /sk-proj-abcdefghij/);
    assert.doesNotMatch(redacted, /gsk_custom_secret_token_999/);
  });
});

describe('backend/lib/llmFetch ssrfSafeFetch', () => {
  it('blocks DNS rebinding to private/metadata IPs at socket connect time', async () => {
    await assert.rejects(
      () =>
        ssrfSafeFetch(
          'https://rebind.example.com/v1/chat/completions',
          { method: 'POST', body: '{}' },
          { allowPrivate: false },
          async () => [{ address: '169.254.169.254', family: 4 }],
        ),
      /disallowed address/,
    );
  });

  it('handles HTTP 204 null-body status safely without crashing and refuses redirects', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/204') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const noContent = await ssrfSafeFetch(
        `http://127.0.0.1:${addr.port}/204`,
        { method: 'POST', body: '{}' },
        { allowPrivate: true },
      );
      assert.equal(noContent.status, 204);

      await assert.rejects(
        () =>
          ssrfSafeFetch(
            `http://127.0.0.1:${addr.port}/v1/chat/completions`,
            { method: 'POST', body: '{}' },
            { allowPrivate: true },
          ),
        /unexpected redirect/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects plain http:// to synthetic private hostnames that resolve to a public IP', async () => {
    await assert.rejects(
      () =>
        ssrfSafeFetch(
          'http://spoof.local:11434/v1/chat/completions',
          { method: 'POST', body: '{}' },
          { allowPrivate: true },
          async () => [{ address: '93.184.216.34', family: 4 }],
        ),
      /plain HTTP is not allowed/,
    );
  });

  it('truncates readBoundedText at maxBytes', async () => {
    const res = new Response('abcdefghij');
    const text = await readBoundedText(res, 4);
    assert.equal(text, 'abcd');
  });
});

describe('regression fixes for provider validation, schema sanitization, SSE, and IPv6 SSRF', () => {
  it('rejects prototype-chain provider names and control characters in apiKey', () => {
    assert.equal(isLlmProviderName('constructor'), false);
    assert.equal(isLlmProviderName('__proto__'), false);
    assert.equal(isLlmProviderName('toString'), false);

    const protoCheck = validateByoLlmInput({ provider: 'constructor' }, {});
    assert.equal(protoCheck.ok, false);
    if (!protoCheck.ok) assert.equal(protoCheck.hint, 'unsupported-provider');

    const crlfCheck = validateByoLlmInput(
      { provider: 'openai', apiKey: 'sk-valid12345\r\nX-Injected: 1' },
      {},
    );
    assert.equal(crlfCheck.ok, false);
    if (!crlfCheck.ok) assert.equal(crlfCheck.hint, 'wrong-shape');
  });

  it('merges same-type enum and object unions and normalizes array types in sanitizeSchemaForGemini', () => {
    const schema = sanitizeSchemaForGemini({
      type: 'object',
      properties: {
        align: { anyOf: [{ const: 'left' }, { const: 'right' }] },
        nullableStr: { type: ['string', 'null'] },
        onlyNull: { anyOf: [{ type: 'null' }] },
        variant: {
          oneOf: [
            { type: 'object', properties: { a: { type: 'string' } } },
            { type: 'object', properties: { b: { type: 'number' } } },
          ],
        },
      },
    }) as Record<string, unknown>;
    const props = schema.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.align.type, 'string');
    assert.deepEqual(props.align.enum, ['left', 'right']);
    assert.equal(props.nullableStr.type, 'string');
    assert.equal('anyOf' in props.onlyNull, false);
    assert.equal(props.variant.type, 'object');
    assert.deepEqual(Object.keys(props.variant.properties as Record<string, unknown>).sort(), ['a', 'b']);
  });

  it('handles indexless parallel tool_calls, multi-line SSE data, and empty reasoning_content fallback', async () => {
    async function* lines() {
      yield 'data: {"choices":[{"delta":{"reasoning_content":"","reasoning":"step 1"}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"id":"c1","function":{"name":"a","arguments":"{\\"x\\":1}"}}]}}]}';
      yield 'data: {"choices":[{"delta":{"tool_calls":[{"id":"c2","function":{"name":"b","arguments":"{\\"y\\":2}"}}]}}]}';
      yield 'data: {"choices":[';
      yield 'data: {"finish_reason":"tool_calls"}]}';
      yield '';
      yield 'data: [DONE]';
    }
    const events: Array<Record<string, unknown>> = [];
    for await (const ev of translateOpenAISseToAnthropicEvents(lines(), 'test-model')) {
      events.push(ev);
    }
    const thinking = events.find(
      (e) => e.type === 'content_block_delta' && (e.delta as Record<string, unknown>)?.type === 'thinking_delta',
    );
    assert.equal((thinking?.delta as Record<string, unknown>)?.thinking, 'step 1');

    const toolStarts = events.filter(
      (e) =>
        e.type === 'content_block_start' &&
        (e.content_block as Record<string, unknown>)?.type === 'tool_use',
    );
    assert.equal(toolStarts.length, 2);
    assert.equal((toolStarts[0].content_block as Record<string, unknown>).name, 'a');
    assert.equal((toolStarts[1].content_block as Record<string, unknown>).name, 'b');
  });

  it('cancels upstream stream on early readSseLines exit and enforces maxLineChars', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('data: line1\ndata: line2\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const line of readSseLines(stream)) {
      assert.equal(line, 'data: line1');
      break;
    }
    assert.equal(cancelled, true);

    const hugeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(200)));
        controller.close();
      },
    });
    await assert.rejects(async () => {
      for await (const _line of readSseLines(hugeStream, 50)) {
        // should throw before yielding
      }
    }, /maximum length/);
  });

  it('blocks IPv6 multicast, site-local, RFC 2765 IPv4-translated, and 6to4 private/metadata addresses', () => {
    assert.equal(isPrivateHost('ff02::1'), true);
    assert.equal(isPrivateHost('fec0::1'), true);
    assert.equal(isPrivateHost('::ffff:0:127.0.0.1'), true);
    assert.equal(isPrivateHost('2002:0a00:0001::1'), true);
    assert.equal(isMetadataHost('::ffff:0:169.254.169.254'), true);
    assert.equal(isMetadataHost('2002:a9fe:a9fe::1'), true);
  });
});

