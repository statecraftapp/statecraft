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
import {
  resolveServerLlmConfig,
  resolveUserByoLlmConfig,
  validateByoLlmInput,
  type LlmProviderName,
  type ResolvedLlmConfig,
  type ServerLlmSummary,
} from './lib/llmProvider';
import { privateHostsAllowed } from './lib/ssrfGuard';

// -----------------------------------------------------------------------------
// Bring-your-own LLM provider config & API key, stored AES-GCM encrypted at
// rest under AGENT_KEY_ENC_SECRET (via `lib/secretBox`); only `last4` is
// returned to the client. Decrypted keys travel to the worker only over the
// run-scoped service-token channel, never to the browser.
// -----------------------------------------------------------------------------

function encSecret(): string {
  const secret = process.env.AGENT_KEY_ENC_SECRET;
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'agent-key-enc-secret-missing',
      message: 'AGENT_KEY_ENC_SECRET is not configured — cannot store personal API keys.',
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

interface StoredKeyRow {
  provider?: string;
  ciphertext?: string;
  iv?: string;
  last4?: string;
  model?: string;
  baseUrl?: string;
}

export interface UserLlmInfo {
  provider: LlmProviderName;
  model: string;
  baseUrl: string;
  hasApiKey: boolean;
  last4: string | null;
}

// -----------------------------------------------------------------------------
// User-facing: set / clear / info
// -----------------------------------------------------------------------------

export const setKey = action({
  args: {
    provider: v.optional(v.string()),
    apiKey: v.optional(v.string()),
    model: v.optional(v.string()),
    baseUrl: v.optional(v.string()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ last4: string | null; provider: LlmProviderName }> => {
    const { userId } = await ctx.runQuery(
      internal.users.requireAuthedUser,
      {},
    );

    const validated = validateByoLlmInput(args, process.env);
    if (!validated.ok) {
      throwAppError('VALIDATION', {
        resource: 'llm-key',
        hint: validated.hint,
        message: validated.message,
      });
    }
    const { provider, apiKey, model, baseUrl } = validated.value;

    let ciphertext: string | undefined;
    let iv: string | undefined;
    let last4: string | null = null;
    if (apiKey) {
      const encrypted = await encryptKey(apiKey);
      ciphertext = encrypted.ciphertext;
      iv = encrypted.iv;
      last4 = apiKey.slice(-4);
    }

    await ctx.runMutation(internal.agentKeys._upsertKey, {
      userId,
      provider,
      ...(ciphertext !== undefined ? { ciphertext } : {}),
      ...(iv !== undefined ? { iv } : {}),
      ...(last4 !== null ? { last4 } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(baseUrl !== undefined ? { baseUrl } : {}),
    });
    return { last4, provider };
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
    serverLlm: ServerLlmSummary;
    userLlm: UserLlmInfo | null;
    allowPrivateBaseUrl: boolean;
  }> => {
    const serverLlm = serverLlmSummary();
    const platformKeyConfigured = serverLlm.configured;
    const allowPrivateBaseUrl = privateHostsAllowed(process.env);
    const userId = await auth.getUserId(ctx);
    if (!userId) {
      return {
        hasKey: false,
        last4: null,
        platformKeyConfigured,
        serverLlm: {
          ...serverLlm,
          baseUrl: '',
        },
        userLlm: null,
        allowPrivateBaseUrl: false,
      };
    }
    const row = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!row) {
      return {
        hasKey: false,
        last4: null,
        platformKeyConfigured,
        serverLlm,
        userLlm: null,
        allowPrivateBaseUrl,
      };
    }
    const hasEncryptedKey = Boolean(row.ciphertext && row.iv);
    const resolved = resolveUserByoLlmConfig({
      provider: row.provider,
      apiKey: hasEncryptedKey ? 'placeholder' : '',
      model: row.model,
      baseUrl: row.baseUrl,
    });
    return {
      hasKey: resolved.configured,
      last4: row.last4 ?? null,
      platformKeyConfigured,
      serverLlm,
      userLlm: {
        provider: resolved.provider,
        model: resolved.model,
        baseUrl: resolved.baseUrl,
        hasApiKey: hasEncryptedKey,
        last4: row.last4 ?? null,
      },
      allowPrivateBaseUrl,
    };
  },
});

export const _upsertKey = internalMutation({
  args: {
    userId: v.id('users'),
    provider: v.string(),
    ciphertext: v.optional(v.string()),
    iv: v.optional(v.string()),
    last4: v.optional(v.string()),
    model: v.optional(v.string()),
    baseUrl: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', args.userId))
      .unique();
    const doc = {
      userId: args.userId,
      provider: args.provider,
      ...(args.ciphertext !== undefined ? { ciphertext: args.ciphertext } : {}),
      ...(args.iv !== undefined ? { iv: args.iv } : {}),
      ...(args.last4 !== undefined ? { last4: args.last4 } : {}),
      ...(args.model !== undefined ? { model: args.model } : {}),
      ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
      createdAt: Date.now(),
    };
    if (existing) {
      // Use `replace` (never `patch`) so switching from a keyed provider to a
      // keyless provider (e.g. Ollama) erases the old ciphertext/iv/last4 and
      // can never leak the previous provider's API key to the new endpoint.
      await ctx.db.replace(existing._id, doc);
      return;
    }
    await ctx.db.insert('userAnthropicKeys', doc);
  },
});

async function resolveConfigFromRowOrServer(
  row: StoredKeyRow | null,
): Promise<ResolvedLlmConfig> {
  if (row) {
    let plaintext = '';
    if (row.ciphertext && row.iv) {
      try {
        plaintext = await decryptKey({ ciphertext: row.ciphertext, iv: row.iv });
      } catch (err) {
        // Fail closed rather than silently falling back to (and billing) the
        // server's shared provider when a user's saved key cannot be decrypted.
        console.error('[agentKeys] could not decrypt a saved personal key; failing closed', err);
        const failed = resolveUserByoLlmConfig({
          provider: row.provider,
          apiKey: '',
          model: row.model,
          baseUrl: row.baseUrl,
        });
        return { ...failed, apiKey: '', configured: false };
      }
    }
    return resolveUserByoLlmConfig({
      provider: row.provider,
      apiKey: plaintext,
      model: row.model,
      baseUrl: row.baseUrl,
    });
  }
  return resolveServerLlmConfig(process.env);
}

// -----------------------------------------------------------------------------
// Worker handoff. After claiming a run the worker calls this, with the run's
// own token, to fetch the resolved LLM config for that run. The worker holds
// no shared API keys in its environment.
// -----------------------------------------------------------------------------

export const _resolveKeyBlobForRun = internalQuery({
  args: {
    serviceToken: v.string(),
    runId: v.string(),
  },
  handler: async (ctx, { serviceToken, runId }): Promise<StoredKeyRow | null> => {
    await peekLiveRunToken(ctx, serviceToken, runId);
    const id = ctx.db.normalizeId('runs', runId);
    const run = id ? await ctx.db.get(id) : null;
    if (!run?.userId) return null;

    const keyRow = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', run.userId))
      .unique();
    if (!keyRow) return null;
    return {
      provider: keyRow.provider,
      ciphertext: keyRow.ciphertext,
      iv: keyRow.iv,
      last4: keyRow.last4,
      model: keyRow.model,
      baseUrl: keyRow.baseUrl,
    };
  },
});

/**
 * The LLM configuration a run's model calls use: the run owner's BYO config
 * first (including keyless Ollama/custom configs), or else the server's shared
 * provider config. Preserves `apiKey` and `byoKey` for backwards compatibility.
 */
export const getAnthropicKeyForRun = action({
  args: {
    serviceToken: v.string(),
    runId: v.string(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    apiKey: string | null;
    byoKey: boolean;
    provider: LlmProviderName;
    model: string;
    explicitModel: boolean;
    baseUrl: string;
    requiresApiKey: boolean;
    configured: boolean;
    userSuppliedBaseUrl: boolean;
  }> => {
    const row = await ctx.runQuery(
      internal.agentKeys._resolveKeyBlobForRun,
      args,
    );
    const resolved = await resolveConfigFromRowOrServer(row);
    return {
      apiKey: resolved.apiKey || null,
      byoKey: resolved.byoKey,
      provider: resolved.provider,
      model: resolved.model,
      explicitModel: resolved.explicitModel,
      baseUrl: resolved.baseUrl,
      requiresApiKey: resolved.requiresApiKey,
      configured: resolved.configured,
      userSuppliedBaseUrl: resolved.userSuppliedBaseUrl,
    };
  },
});

// -----------------------------------------------------------------------------
// In-editor chat handoff. The editor-agent streaming proxy
// (`/api/editor-agent/stream`) resolves the authed user's BYO config (if any)
// or the server's configured provider. Plaintext keys never reach the browser.
// -----------------------------------------------------------------------------

export const _resolveKeyBlobForUser = internalQuery({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<StoredKeyRow | null> => {
    const keyRow = await ctx.db
      .query('userAnthropicKeys')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .unique();
    if (!keyRow) return null;
    return {
      provider: keyRow.provider,
      ciphertext: keyRow.ciphertext,
      iv: keyRow.iv,
      last4: keyRow.last4,
      model: keyRow.model,
      baseUrl: keyRow.baseUrl,
    };
  },
});

export const getLlmConfigForUser = internalAction({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }): Promise<ResolvedLlmConfig> => {
    const row = await ctx.runQuery(
      internal.agentKeys._resolveKeyBlobForUser,
      { userId },
    );
    return resolveConfigFromRowOrServer(row);
  },
});
