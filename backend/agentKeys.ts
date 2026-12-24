import { v } from '../server/runtime/values';
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from './_generated/server';
import { internal } from './_generated/api';
import { auth } from './auth';
import { peekLiveRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { encryptSecret, decryptSecret, type SecretBlob } from './lib/secretBox';
import { serverLlmSummary } from './serverSetup';

// -----------------------------------------------------------------------------
// Bring-your-own Anthropic key. Stored AES-GCM encrypted at rest under
// AGENT_KEY_ENC_SECRET; only `last4` is ever returned to the client. The
// decrypted key travels to the worker only over the service-token channel,
// never to the browser. Encrypt and decrypt happen in Backend actions so the
// IV comes from non-deterministic randomness. The crypto itself lives in
// lib/secretBox, shared with the integration-credentials path.
// -----------------------------------------------------------------------------

function encSecret(): string {
  const secret = process.env.AGENT_KEY_ENC_SECRET;
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'agent-key-enc-secret-missing',
      message: 'AGENT_KEY_ENC_SECRET is not configured — cannot store BYO Anthropic keys.',
    });
  }
  return secret;
}

async function encryptKey(plaintext: string): Promise<SecretBlob> {
  return encryptSecret(encSecret(), plaintext);
}

async function decryptKey(blob: SecretBlob): Promise<string> {
  return decryptSecret(encSecret(), blob);
}

// -----------------------------------------------------------------------------
// User-facing: set / clear / info
// -----------------------------------------------------------------------------

export const setKey = action({
  args: { apiKey: v.string() },
  handler: async (ctx, { apiKey }): Promise<{ last4: string }> => {
    const trimmed = apiKey.trim();
    if (!trimmed.startsWith('sk-ant-') || trimmed.length < 20) {
      throwAppError('VALIDATION', {
        resource: 'anthropic-key',
        hint: 'wrong-shape',
        message: 'That doesn\'t look like an Anthropic API key (expected an "sk-ant-…" value).',
      });
    }
    const { userId } = await ctx.runQuery(
      internal.users.requireAuthedUser,
      {},
    );
    const { ciphertext, iv } = await encryptKey(trimmed);
    const last4 = trimmed.slice(-4);
    await ctx.runMutation(internal.agentKeys._upsertKey, {
      userId,
      ciphertext,
      iv,
      last4,
    });
    return { last4 };
  },
});

export const clearKey = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const existing = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (existing) await ctx.db.delete(existing._id);
  },
});

export const getAnthropicKeyInfo = query({
  args: {},
  handler: async (
    ctx,
  ): Promise<{
    hasKey: boolean;
    last4: string | null;
    platformKeyConfigured: boolean;
    serverLlm: {
      provider: 'anthropic' | 'openai' | 'openrouter' | 'ollama';
      model: string;
      baseUrl: string;
      configured: boolean;
    };
  }> => {
    const serverLlm = serverLlmSummary();
    const platformKeyConfigured = serverLlm.configured;
    const userId = await auth.getUserId(ctx);
    if (!userId) {
      return { hasKey: false, last4: null, platformKeyConfigured, serverLlm };
    }
    const row = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    return {
      hasKey: row !== null,
      last4: row?.last4 ?? null,
      platformKeyConfigured,
      serverLlm,
    };
  },
});

export const _upsertKey = internalMutation({
  args: {
    userId: v.id('users'),
    ciphertext: v.string(),
    iv: v.string(),
    last4: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', args.userId))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, {
        ciphertext: args.ciphertext,
        iv: args.iv,
        last4: args.last4,
        createdAt: Date.now(),
      });
      return;
    }
    await ctx.db.insert('userAnthropicKeys', {
      userId: args.userId,
      ciphertext: args.ciphertext,
      iv: args.iv,
      last4: args.last4,
      createdAt: Date.now(),
    });
  },
});

// -----------------------------------------------------------------------------
// Worker handoff. After claiming a run the worker calls this, with the run's
// own token, to fetch the Anthropic key for that run. The worker holds no
// shared key itself, because the server keeps `ANTHROPIC_API_KEY` here.
// -----------------------------------------------------------------------------

export const _resolveKeyBlobForRun = internalQuery({
  args: {
    serviceToken: v.string(),
    runId: v.string(),
  },
  handler: async (
    ctx,
    { serviceToken, runId },
  ): Promise<{ ciphertext: string; iv: string } | null> => {
    await peekLiveRunToken(ctx, serviceToken, runId);
    const id = ctx.db.normalizeId('runs', runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run?.userId) return null;

    const keyRow = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', run.userId))
      .unique();
    if (!keyRow) return null;
    return { ciphertext: keyRow.ciphertext, iv: keyRow.iv };
  },
});

/**
 * The key a run's model calls use: the run owner's own key, or else the
 * server's shared key. `apiKey` is null when neither is set. `byoKey` is true
 * for the owner's own key. An own key that cannot be decrypted is skipped.
 */
export const getAnthropicKeyForRun = action({
  args: {
    serviceToken: v.string(),
    runId: v.string(),
  },
  handler: async (ctx, args): Promise<{ apiKey: string | null; byoKey: boolean }> => {
    const blob = await ctx.runQuery(
      internal.agentKeys._resolveKeyBlobForRun,
      args,
    );
    if (blob) {
      try {
        return { apiKey: await decryptKey(blob), byoKey: true };
      } catch (err) {
        console.error('[agentKeys] could not decrypt a saved key, using the shared key', err);
      }
    }
    return { apiKey: process.env.ANTHROPIC_API_KEY?.trim() || null, byoKey: false };
  },
});

// -----------------------------------------------------------------------------
// In-editor chat handoff. The editor-agent streaming proxy
// (`/api/editor-agent/stream`) needs the authed user's BYO key (if any) to
// call Anthropic. Unlike the worker path above, the caller is the user's own
// authenticated session, with no run row, so we key directly on the userId
// resolved from auth. The plaintext is returned only to the internal action
// that immediately forwards it to Anthropic; it never reaches the browser,
// since it is read inside the httpAction's server-side scope.
// -----------------------------------------------------------------------------

export const _resolveKeyBlobForUser = internalQuery({
  args: { userId: v.id('users') },
  handler: async (
    ctx,
    { userId },
  ): Promise<{ ciphertext: string; iv: string } | null> => {
    const keyRow = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!keyRow) return null;
    return { ciphertext: keyRow.ciphertext, iv: keyRow.iv };
  },
});

export const getKeyForUser = internalAction({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<{ apiKey: string | null }> => {
    const blob = await ctx.runQuery(
      internal.agentKeys._resolveKeyBlobForUser,
      { userId },
    );
    if (!blob) return { apiKey: null };
    return { apiKey: await decryptKey(blob) };
  },
});
