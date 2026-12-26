// User-scoped third-party integration credentials (Linear, Notion).
// Tokens are verified against each provider's identity endpoint before saving
// and stored AES-GCM-encrypted via `lib/secretBox` (`INTEGRATION_ENC_SECRET`,
// falling back to `AGENT_KEY_ENC_SECRET`). Browser queries only receive
// `provider`, `label`, and `last4`; plaintext is served only to workers via
// `getIntegrationTokenForRun`.

import { v } from '../server/runtime/values';
import { action, internalMutation, internalQuery, mutation, query } from './_generated/server';
import { internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { auth } from './auth';
import { peekLiveRunToken } from './serviceTokens';
import { throwAppError } from './lib/appErrors';
import { getRunOfKind } from './lib/runs';
import { encryptSecret, decryptSecret, type SecretBlob } from './lib/secretBox';

const PROVIDER = v.union(v.literal('linear'), v.literal('notion'));
export type IntegrationProvider = 'linear' | 'notion';

const PROVIDER_LABELS: Record<IntegrationProvider, string> = {
  linear: 'Linear',
  notion: 'Notion',
};

function encSecret(): string {
  // Prefer dedicated secret for key separation; fall back to AGENT_KEY_ENC_SECRET.
  const secret = process.env.INTEGRATION_ENC_SECRET ?? process.env.AGENT_KEY_ENC_SECRET;
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'integration-enc-secret-missing',
      message:
        'Neither INTEGRATION_ENC_SECRET nor AGENT_KEY_ENC_SECRET is configured — cannot store integration credentials.',
    });
  }
  return secret;
}

// Provider token verification

// Catch network errors only so VALIDATION errors from failVerify propagate.
async function safeFetch(provider: IntegrationProvider, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throwAppError('EXTERNAL_SERVICE', {
      resource: 'integration',
      hint: `${provider}-unreachable`,
      message: `Couldn't reach ${PROVIDER_LABELS[provider]} to verify the token. Try again in a moment.`,
    });
  }
}

async function verifyAndLabel(provider: IntegrationProvider, token: string): Promise<string> {
  if (provider === 'linear') {
    const res = await safeFetch('linear', 'https://api.linear.app/graphql', {
      method: 'POST',
      headers: { authorization: token, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ viewer { id name } organization { name } }' }),
    });
    if (!res.ok) return failVerify('linear', res.status);
    const json = (await res.json().catch(() => null)) as {
      data?: { viewer?: { name?: string }; organization?: { name?: string } };
      errors?: unknown;
    } | null;
    if (!json || json.errors || !json.data?.viewer) return failVerify('linear', 401);
    return json.data.organization?.name?.trim() || json.data.viewer.name?.trim() || 'Linear workspace';
  }
  // Notion API version 2026-03-11; /v1/users/me returns `name` and `bot.workspace_name`.
  const res = await safeFetch('notion', 'https://api.notion.com/v1/users/me', {
    headers: { authorization: `Bearer ${token}`, 'notion-version': '2026-03-11' },
  });
  if (!res.ok) return failVerify('notion', res.status);
  const json = (await res.json().catch(() => null)) as {
    name?: string;
    bot?: { workspace_name?: string };
  } | null;
  if (!json) return failVerify('notion', 401);
  return json.bot?.workspace_name?.trim() || json.name?.trim() || 'Notion workspace';
}

function failVerify(provider: IntegrationProvider, status: number): never {
  const name = PROVIDER_LABELS[provider];
  throwAppError('VALIDATION', {
    resource: 'integration',
    hint: `${provider}-token-invalid`,
    message:
      status === 401 || status === 403 || status === 400
        ? `That ${name} token didn't authenticate. Double-check you pasted a valid API token.`
        : `${name} rejected the token (HTTP ${status}). Try again or paste a fresh token.`,
  });
}

// User-facing actions, mutations, and queries

export const connect = action({
  args: { provider: PROVIDER, token: v.string() },
  handler: async (ctx, { provider, token }): Promise<{ provider: IntegrationProvider; label: string; last4: string }> => {
    const trimmed = token.trim();
    if (trimmed.length < 8) {
      throwAppError('VALIDATION', {
        resource: 'integration',
        hint: 'token-too-short',
        message: 'That token looks too short to be valid.',
      });
    }
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const label = await verifyAndLabel(provider, trimmed);
    const { ciphertext, iv } = await encryptSecret(encSecret(), trimmed);
    await ctx.runMutation(internal.integrations._upsert, {
      userId,
      provider,
      ciphertext,
      iv,
      label,
      last4: trimmed.slice(-4),
    });
    return { provider, label, last4: trimmed.slice(-4) };
  },
});

export const disconnect = mutation({
  args: { provider: PROVIDER },
  handler: async (ctx, { provider }) => {
    const userId = await auth.getUserId(ctx);
    if (!userId) throwAppError('UNAUTHENTICATED', { action: 'sign-in' });
    const existing = await ctx.db
      .query('integrationCredentials')
      .withIndex('by_user_provider', (q) => q.eq('userId', userId).eq('provider', provider))
      .unique();
    if (existing) await ctx.db.delete(existing._id);
  },
});

export const listConnections = query({
  args: {},
  handler: async (
    ctx,
  ): Promise<Array<{ provider: IntegrationProvider; label: string; last4: string; createdAt: number }>> => {
    const userId = await auth.getUserId(ctx);
    if (!userId) return [];
    const rows = await ctx.db
      .query('integrationCredentials')
      .withIndex('by_user', (q) => q.eq('userId', userId))
      .collect();
    return rows.map((r) => ({ provider: r.provider, label: r.label, last4: r.last4, createdAt: r.createdAt }));
  },
});

export const _upsert = internalMutation({
  args: {
    userId: v.id('users'),
    provider: PROVIDER,
    ciphertext: v.string(),
    iv: v.string(),
    label: v.string(),
    last4: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query('integrationCredentials')
      .withIndex('by_user_provider', (q) => q.eq('userId', args.userId).eq('provider', args.provider))
      .unique();
    if (existing) {
      await ctx.db.patch(existing._id, {
        ciphertext: args.ciphertext,
        iv: args.iv,
        label: args.label,
        last4: args.last4,
        createdAt: Date.now(),
      });
      return;
    }
    await ctx.db.insert('integrationCredentials', {
      userId: args.userId,
      provider: args.provider,
      ciphertext: args.ciphertext,
      iv: args.iv,
      label: args.label,
      last4: args.last4,
      createdAt: Date.now(),
    });
  },
});

// Resource pickers for HandoffDestinationModal (never exposes tokens)

export const _resolveIntegrationBlobForUser = internalQuery({
  args: { userId: v.id('users'), provider: PROVIDER },
  handler: async (ctx, { userId, provider }): Promise<SecretBlob | null> => {
    const row = await ctx.db
      .query('integrationCredentials')
      .withIndex('by_user_provider', (q) => q.eq('userId', userId).eq('provider', provider))
      .unique();
    if (!row) return null;
    return { ciphertext: row.ciphertext, iv: row.iv };
  },
});

export const listLinearTeams = action({
  args: {},
  handler: async (ctx): Promise<{ connected: boolean; teams: Array<{ id: string; name: string }> }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const blob = await ctx.runQuery(internal.integrations._resolveIntegrationBlobForUser, {
      userId,
      provider: 'linear',
    });
    if (!blob) return { connected: false, teams: [] };
    const token = await decryptSecret(encSecret(), blob);
    const res = await safeFetch('linear', 'https://api.linear.app/graphql', {
      method: 'POST',
      headers: { authorization: token, 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ teams(first: 250) { nodes { id name } } }' }),
    });
    if (!res.ok) failVerify('linear', res.status);
    const json = (await res.json().catch(() => null)) as {
      data?: { teams?: { nodes?: Array<{ id: string; name: string }> } };
      errors?: unknown;
    } | null;
    if (!json || json.errors || !json.data?.teams) failVerify('linear', 401);
    return { connected: true, teams: json.data.teams.nodes ?? [] };
  },
});

interface NotionSearchPage {
  id: string;
  properties?: Record<string, { type?: string; title?: Array<{ plain_text?: string }> }>;
}

// Notion page titles live in whichever property has `type: 'title'`.
function extractNotionTitle(page: NotionSearchPage): string {
  for (const prop of Object.values(page.properties ?? {})) {
    if (prop?.type === 'title' && Array.isArray(prop.title)) {
      const text = prop.title.map((t) => t.plain_text ?? '').join('').trim();
      if (text) return text.length > 120 ? `${text.slice(0, 119)}…` : text;
    }
  }
  return 'Untitled';
}

const NOTION_HEADERS = (token: string) => ({
  authorization: `Bearer ${token}`,
  'notion-version': '2026-03-11',
  'content-type': 'application/json',
});

// Extract a dashed UUID from a Notion URL, bare 32-hex id, or dashed UUID.
function extractNotionId(input: string): string | null {
  const s = input.trim();
  const dashed = s.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  if (dashed) return dashed[0].toLowerCase();
  const runs = s.match(/[0-9a-f]{32}/gi);
  if (runs && runs.length) {
    const r = runs[runs.length - 1].toLowerCase();
    return `${r.slice(0, 8)}-${r.slice(8, 12)}-${r.slice(12, 16)}-${r.slice(16, 20)}-${r.slice(20)}`;
  }
  return null;
}

// Search pages visible to the integration (empty query returns 25 most recently edited).
export const listNotionTargets = action({
  args: { query: v.optional(v.string()) },
  handler: async (
    ctx,
    { query },
  ): Promise<{ connected: boolean; pages: Array<{ id: string; title: string }> }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const blob = await ctx.runQuery(internal.integrations._resolveIntegrationBlobForUser, {
      userId,
      provider: 'notion',
    });
    if (!blob) return { connected: false, pages: [] };
    const token = await decryptSecret(encSecret(), blob);
    const q = query?.trim();
    const res = await safeFetch('notion', 'https://api.notion.com/v1/search', {
      method: 'POST',
      headers: NOTION_HEADERS(token),
      body: JSON.stringify({
        ...(q ? { query: q } : {}),
        filter: { property: 'object', value: 'page' },
        sort: { direction: 'descending', timestamp: 'last_edited_time' },
        page_size: 25,
      }),
    });
    if (!res.ok) failVerify('notion', res.status);
    const json = (await res.json().catch(() => null)) as { results?: NotionSearchPage[] } | null;
    const pages = (json?.results ?? [])
      .filter((p) => !!p.id)
      .map((p) => ({ id: p.id, title: extractNotionTitle(p) }));
    return { connected: true, pages };
  },
});

// Validate and resolve a pasted Notion page link or id.
export const resolveNotionPage = action({
  args: { input: v.string() },
  handler: async (ctx, { input }): Promise<{ id: string; title: string }> => {
    const { userId } = await ctx.runQuery(internal.users.requireAuthedUser, {});
    const blob = await ctx.runQuery(internal.integrations._resolveIntegrationBlobForUser, {
      userId,
      provider: 'notion',
    });
    if (!blob) {
      throwAppError('PRECONDITION', {
        resource: 'integration',
        hint: 'notion-not-connected',
        message: 'Connect your Notion account first.',
      });
    }
    const id = extractNotionId(input);
    if (!id) {
      throwAppError('VALIDATION', {
        resource: 'integration',
        hint: 'notion-bad-page',
        message: "That doesn't look like a Notion page link or id. Copy a page's link in Notion (⋯ → Copy link).",
      });
    }
    const token = await decryptSecret(encSecret(), blob);
    const res = await safeFetch('notion', `https://api.notion.com/v1/pages/${id}`, {
      headers: NOTION_HEADERS(token),
    });
    if (res.status === 404) {
      throwAppError('VALIDATION', {
        resource: 'integration',
        hint: 'notion-page-not-shared',
        message:
          "Couldn't open that page — make sure it's shared with the Statecraft integration (page ⋯ → Connections), then try again.",
      });
    }
    if (!res.ok) failVerify('notion', res.status);
    const page = (await res.json().catch(() => null)) as NotionSearchPage | null;
    return { id: page?.id ?? id, title: page ? extractNotionTitle(page) : 'Notion page' };
  },
});

// Worker handoff: fetch decrypted token for a proposal run over the service-token channel.

export const _resolveIntegrationBlobForRun = internalQuery({
  args: {
    serviceToken: v.string(),
    runId: v.id('runs'),
    provider: PROVIDER,
  },
  handler: async (ctx, { serviceToken, runId, provider }): Promise<SecretBlob | null> => {
    await peekLiveRunToken(ctx, serviceToken, runId, 'journey:run');
    const run = await getRunOfKind(ctx, runId, 'proposal');
    const userId: Id<'users'> | null = run?.userId ?? null;
    if (!userId) return null;
    const row = await ctx.db
      .query('integrationCredentials')
      .withIndex('by_user_provider', (q) => q.eq('userId', userId).eq('provider', provider))
      .unique();
    if (!row) return null;
    return { ciphertext: row.ciphertext, iv: row.iv };
  },
});

export const getIntegrationTokenForRun = action({
  args: {
    serviceToken: v.string(),
    runId: v.id('runs'),
    provider: PROVIDER,
  },
  handler: async (ctx, args): Promise<{ token: string | null }> => {
    const blob = await ctx.runQuery(internal.integrations._resolveIntegrationBlobForRun, args);
    if (!blob) return { token: null };
    return { token: await decryptSecret(encSecret(), blob) };
  },
});
