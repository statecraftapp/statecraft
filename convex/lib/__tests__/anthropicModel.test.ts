import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_ANTHROPIC_MODEL,
  configuredAnthropicModelFrom,
  createLatestOpusResolver,
  pickLatestOpusModel,
} from '../anthropicModel';

test('pickLatestOpusModel selects the newest active compatible Opus model', () => {
  const picked = pickLatestOpusModel([
    // Newer non-Opus lines must be skipped.
    { id: 'claude-fable-5-2', line: 'fable', lifecycle: 'active', created_at: '2026-12-10T00:00:00Z' },
    { id: 'claude-sonnet-5-5', line: 'sonnet', lifecycle: 'active', created_at: '2026-12-09T00:00:00Z' },
    // `line: null` must never be inferred from `id`.
    { id: 'claude-opus-9-experimental', line: null, lifecycle: 'active', created_at: '2026-12-15T00:00:00Z' },
    // Deprecated / retired Opus models must be skipped.
    { id: 'claude-opus-6-preview', line: 'opus', lifecycle: 'deprecated', created_at: '2026-12-14T00:00:00Z' },
    // Older active Opus listed out of order.
    { id: 'claude-opus-5', line: 'opus', lifecycle: 'active', created_at: '2026-09-01T00:00:00Z' },
    // Newest active Opus.
    {
      id: 'claude-opus-5-6',
      line: 'opus',
      lifecycle: 'active',
      created_at: '2026-12-01T00:00:00Z',
      capabilities: {
        thinking: { types: { adaptive: { supported: true } } },
        effort: { medium: { supported: true } },
      },
    },
  ]);
  assert.equal(picked, 'claude-opus-5-6');
});

test('pickLatestOpusModel skips Opus entries without adaptive thinking or medium effort', () => {
  const picked = pickLatestOpusModel([
    {
      id: 'claude-opus-no-adaptive',
      line: 'opus',
      lifecycle: 'active',
      created_at: '2026-12-12T00:00:00Z',
      capabilities: {
        thinking: { types: { adaptive: { supported: false } } },
        effort: { medium: { supported: true } },
      },
    },
    {
      id: 'claude-opus-no-medium',
      line: 'opus',
      lifecycle: 'active',
      created_at: '2026-12-11T00:00:00Z',
      capabilities: {
        thinking: { types: { adaptive: { supported: true } } },
        effort: { medium: { supported: false } },
      },
    },
    {
      id: 'claude-opus-5-5',
      line: 'opus',
      lifecycle: 'active',
      created_at: '2026-11-01T00:00:00Z',
    },
  ]);
  assert.equal(picked, 'claude-opus-5-5');
  assert.equal(pickLatestOpusModel([]), DEFAULT_ANTHROPIC_MODEL);
});

test('createLatestOpusResolver caches per key, deduplicates concurrent calls, and honors ANTHROPIC_MODEL', async () => {
  let nowMs = 1_000;
  let calls = 0;
  let shouldFail = false;
  let nextModelId = 'claude-opus-5-6';

  const resolve = createLatestOpusResolver({
    now: () => nowMs,
    ttlMs: 10_000,
    failureTtlMs: 2_000,
    fetchImpl: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      if (shouldFail) {
        return new Response('upstream error', { status: 503 });
      }
      return new Response(
        JSON.stringify({
          data: [{ id: nextModelId, line: 'opus', lifecycle: 'active' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  // Pinned env bypasses fetch entirely.
  assert.equal(configuredAnthropicModelFrom({ ANTHROPIC_MODEL: 'claude-sonnet-5-5' }), 'claude-sonnet-5-5');
  assert.equal(configuredAnthropicModelFrom({ ANTHROPIC_MODEL: 'latest' }), null);
  assert.equal(
    await resolve({ apiKey: 'sk-ant-key-1', env: { ANTHROPIC_MODEL: 'claude-sonnet-5-5' } }),
    'claude-sonnet-5-5',
  );
  assert.equal(calls, 0);

  // Missing API key falls back without fetching.
  assert.equal(await resolve({ apiKey: null }), DEFAULT_ANTHROPIC_MODEL);
  assert.equal(calls, 0);

  // Concurrent requests for the same key share one in-flight `/v1/models` call.
  const [m1, m2] = await Promise.all([
    resolve({ apiKey: 'sk-ant-key-1' }),
    resolve({ apiKey: 'sk-ant-key-1' }),
  ]);
  assert.equal(m1, 'claude-opus-5-6');
  assert.equal(m2, 'claude-opus-5-6');
  assert.equal(calls, 1);

  // Cached within TTL.
  nowMs += 5_000;
  nextModelId = 'claude-opus-5-7';
  assert.equal(await resolve({ apiKey: 'sk-ant-key-1' }), 'claude-opus-5-6');
  assert.equal(calls, 1);

  // After TTL expiry, transient refresh failure keeps the previously resolved model.
  nowMs += 6_000;
  shouldFail = true;
  assert.equal(await resolve({ apiKey: 'sk-ant-key-1' }), 'claude-opus-5-6');
  assert.equal(calls, 2);

  // A brand-new key on initial failure falls back to DEFAULT_ANTHROPIC_MODEL (`claude-opus-5-5`).
  assert.equal(await resolve({ apiKey: 'sk-ant-key-2' }), DEFAULT_ANTHROPIC_MODEL);
  assert.equal(calls, 3);

  // After failure cooldown, recovery picks up the newer Opus release.
  nowMs += 3_000;
  shouldFail = false;
  assert.equal(await resolve({ apiKey: 'sk-ant-key-1' }), 'claude-opus-5-7');
  assert.equal(calls, 4);
});
