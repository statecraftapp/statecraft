import { httpRouter } from '../server/runtime/server';
import { BackendError } from '../server/runtime/values';
import { httpAction } from './_generated/server';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { auth } from './auth';
import { configuredAnthropicModelFrom, resolveAnthropicModel } from './lib/anthropicModel';
import { isAppErrorData } from './lib/appErrors';
import { MIN_BINARY_VERSION, SYNC_ROOT_AGENTS_MD } from './agentDocs';
import { ERROR_CODES, parseErrorCode, type ErrorCode } from './prReviewRuns';
import { LLM_PROVIDER_REGISTRY } from './lib/llmProvider';
import {
  buildProviderHeaders,
  formatAnthropicSseEvent,
  readSseLines,
  sanitizeLlmErrorText,
  stripUnsignedThinkingBlocks,
  translateAnthropicRequestToOpenAI,
  translateOpenAISseToAnthropicEvents,
  type AnthropicMessageParam,
  type AnthropicToolParam,
} from './lib/llmTranslation';
import { readBoundedText, ssrfSafeFetch } from './lib/llmFetch';
import { privateHostsAllowed } from './lib/ssrfGuard';

const http = httpRouter();

auth.addHttpRoutes(http);

// Applied to responses constructed by our routes (not `auth.addHttpRoutes`).
// Referrer-Policy prevents `/api/unsubscribe?token=...` from leaking in Referer.
const BASE_SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
};

function secured(response: Response): Response {
  for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) {
    if (!response.headers.has(k)) response.headers.set(k, v);
  }
  return response;
}

function unsubscribePage(message: string): Response {
  return secured(new Response(
    `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;max-width:420px;margin:64px auto;padding:32px;text-align:center;line-height:1.5;color:#222;"><h1 style="font-size:20px;margin:0 0 12px;">Statecraft</h1><p style="margin:0;font-size:15px;">${message}</p></body></html>`,
    {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      },
    },
  ));
}

http.route({
  path: '/api/unsubscribe',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const url = new URL(req.url);
    const token = url.searchParams.get('token');
    const category = url.searchParams.get('category');
    if (
      !token ||
      (category !== 'invites' && category !== 'comments' && category !== 'runs')
    ) {
      return unsubscribePage('Invalid unsubscribe link.');
    }
    const applied = await ctx.runMutation(internal.users.applyUnsubscribe, {
      token,
      category,
    });
    if (!applied) return unsubscribePage('This unsubscribe link is no longer valid.');
    const label = {
      comments: 'comment notifications',
      invites: 'workspace invite emails',
      runs: 'agent run emails',
    }[category];
    return unsubscribePage(`You've been unsubscribed from ${label}. You can re-enable these in your notification settings.`);
  }),
});

// Public endpoint fetched by the daemon on startup to update prompt docs without a binary release.
http.route({
  path: '/api/agent-docs/sync-root',
  method: 'GET',
  handler: httpAction(async () => {
    return secured(
      new Response(
        JSON.stringify({
          content: SYNC_ROOT_AGENTS_MD,
          minBinaryVersion: MIN_BINARY_VERSION,
        }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'public, max-age=60',
          },
        },
      ),
    );
  }),
});

// PR-review HTTP routes for CI Actions (bearer-authed with a `pr-review:run` `sck_...` token).

function jsonResponse(status: number, body: unknown): Response {
  return secured(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }),
  );
}

// Maps `[code]` error prefixes from `backend/prReviewRuns.ts` to HTTP status codes.
const PR_REVIEW_CODES_400 = new Set<ErrorCode>([
  ERROR_CODES.INVALID_REPO,
  ERROR_CODES.INVALID_PR_NUMBER,
  ERROR_CODES.INVALID_HEAD_SHA,
  ERROR_CODES.INVALID_BASE_SHA,
  ERROR_CODES.SCOPE_TOO_LONG,
  ERROR_CODES.DS_SLUG_REQUIRED,
  ERROR_CODES.DS_NOT_FOUND,
  ERROR_CODES.GH_NOT_CONNECTED,
  ERROR_CODES.GH_INSUFFICIENT_SCOPE,
]);

function statusForPrReviewError(msg: string): { status: number; error: string } {
  const { code, cleanMessage } = parseErrorCode(msg);
  if (!code) return { status: 500, error: msg };
  if (code === ERROR_CODES.TOKEN_MISSING_SCOPE) {
    return { status: 403, error: cleanMessage };
  }
  if (PR_REVIEW_CODES_400.has(code)) {
    return { status: 400, error: cleanMessage };
  }
  // STALE_ATTEMPT, TOKEN_NOT_FOUND, and RUN_NOT_FOUND fall through to 500.
  return { status: 500, error: cleanMessage };
}

// Matches the cap enforced by `_createFromHttp`.
const MAX_SCOPE_LEN = 4000;

http.route({
  path: '/api/pr-reviews/run',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    if (!bearer) {
      return jsonResponse(401, { error: 'Missing Authorization: Bearer token' });
    }

    let body: {
      repo?: unknown;
      prNumber?: unknown;
      baseSha?: unknown;
      headSha?: unknown;
      scope?: unknown;
      designSystem?: unknown;
      // Runner-side build mode fields.
      buildMode?: unknown;
      ephemeralDesignSystemId?: unknown;
      ephemeralDesignSystemSlug?: unknown;
      provider?: unknown;
      host?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonResponse(400, { error: 'Body must be JSON' });
    }

    if (typeof body.repo !== 'string' || !body.repo.trim()) {
      return jsonResponse(400, { error: 'repo (string) is required' });
    }
    if (typeof body.prNumber !== 'number' || !Number.isInteger(body.prNumber)) {
      return jsonResponse(400, { error: 'prNumber (integer) is required' });
    }
    if (typeof body.baseSha !== 'string' || !body.baseSha.trim()) {
      return jsonResponse(400, { error: 'baseSha (string) is required' });
    }
    if (typeof body.headSha !== 'string' || !body.headSha.trim()) {
      return jsonResponse(400, { error: 'headSha (string) is required' });
    }
    if (body.scope !== undefined && typeof body.scope !== 'string') {
      return jsonResponse(400, { error: 'scope, if provided, must be a string' });
    }
    if (typeof body.scope === 'string' && body.scope.length > MAX_SCOPE_LEN) {
      return jsonResponse(400, {
        error: `scope must be ${MAX_SCOPE_LEN} characters or less (got ${body.scope.length})`,
      });
    }
    if (body.designSystem !== undefined && typeof body.designSystem !== 'string') {
      return jsonResponse(400, { error: 'designSystem, if provided, must be a string' });
    }
    // Defaults to 'github' when omitted.
    if (body.provider !== undefined && body.provider !== 'github' && body.provider !== 'gitlab') {
      return jsonResponse(400, { error: "provider, if provided, must be 'github' or 'gitlab'" });
    }
    if (body.host !== undefined && typeof body.host !== 'string') {
      return jsonResponse(400, { error: 'host, if provided, must be a string' });
    }
    if (
      body.buildMode !== undefined &&
      body.buildMode !== 'worker' &&
      body.buildMode !== 'runner'
    ) {
      return jsonResponse(400, {
        error: 'buildMode, if provided, must be "worker" or "runner"',
      });
    }
    if (
      body.ephemeralDesignSystemId !== undefined &&
      typeof body.ephemeralDesignSystemId !== 'string'
    ) {
      return jsonResponse(400, {
        error: 'ephemeralDesignSystemId, if provided, must be a string (Backend Id)',
      });
    }
    if (
      body.ephemeralDesignSystemSlug !== undefined &&
      typeof body.ephemeralDesignSystemSlug !== 'string'
    ) {
      return jsonResponse(400, {
        error: 'ephemeralDesignSystemSlug, if provided, must be a string',
      });
    }
    if (body.buildMode === 'runner' && typeof body.ephemeralDesignSystemId !== 'string') {
      return jsonResponse(400, {
        error: 'buildMode=runner requires ephemeralDesignSystemId',
      });
    }

    // Uses a mutation so token resolution can patch `lastUsedAt`.
    let tokenInfo: { tokenId: Id<'workspaceApiTokens'> } | null = null;
    try {
      tokenInfo = await ctx.runMutation(internal.prReviewRuns._resolveTokenForHttp, {
        bearerToken: bearer,
      });
    } catch (err) {
      return jsonResponse(500, {
        error: `Token resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!tokenInfo) {
      return jsonResponse(401, { error: 'Token not recognized or revoked' });
    }

    try {
      const result = await ctx.runMutation(internal.prReviewRuns._createFromHttp, {
        tokenId: tokenInfo.tokenId,
        repo: body.repo.trim(),
        prNumber: body.prNumber,
        baseSha: body.baseSha.trim(),
        headSha: body.headSha.trim(),
        scope: typeof body.scope === 'string' ? body.scope : undefined,
        provider: body.provider === 'gitlab' ? ('gitlab' as const) : undefined,
        host: typeof body.host === 'string' ? body.host.trim() : undefined,
        designSystemSlug:
          typeof body.designSystem === 'string' ? body.designSystem : undefined,
        buildMode:
          body.buildMode === 'runner' || body.buildMode === 'worker'
            ? body.buildMode
            : undefined,
        ephemeralDesignSystemId:
          typeof body.ephemeralDesignSystemId === 'string'
            ? (body.ephemeralDesignSystemId as Id<'designSystems'>)
            : undefined,
        ephemeralDesignSystemSlug:
          typeof body.ephemeralDesignSystemSlug === 'string'
            ? body.ephemeralDesignSystemSlug
            : undefined,
      });
      return jsonResponse(202, {
        runId: result.runId,
        reused: result.reused,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { status, error } = statusForPrReviewError(msg);
      return jsonResponse(status, { error });
    }
  }),
});

// Mints a 45-min `bundle:publish` token bound to a fresh ephemeral `designSystems`
// row so the runner can publish a PR bundle without touching the canonical DS.
http.route({
  path: '/api/pr-reviews/mint-ephemeral-publish-token',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    if (!bearer) {
      return jsonResponse(401, { error: 'Missing Authorization: Bearer token' });
    }

    let body: {
      repo?: unknown;
      prNumber?: unknown;
      headSha?: unknown;
      designSystem?: unknown;
      provider?: unknown;
      host?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonResponse(400, { error: 'Body must be JSON' });
    }

    if (typeof body.repo !== 'string' || !body.repo.trim()) {
      return jsonResponse(400, { error: 'repo (string) is required' });
    }
    if (typeof body.prNumber !== 'number' || !Number.isInteger(body.prNumber)) {
      return jsonResponse(400, { error: 'prNumber (integer) is required' });
    }
    if (typeof body.headSha !== 'string' || !body.headSha.trim()) {
      return jsonResponse(400, { error: 'headSha (string) is required' });
    }
    if (typeof body.designSystem !== 'string' || !body.designSystem.trim()) {
      return jsonResponse(400, { error: 'designSystem (canonical slug) is required' });
    }

    let tokenInfo: { tokenId: Id<'workspaceApiTokens'> } | null = null;
    try {
      tokenInfo = await ctx.runMutation(internal.prReviewRuns._resolveTokenForHttp, {
        bearerToken: bearer,
      });
    } catch (err) {
      return jsonResponse(500, {
        error: `Token resolution failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    if (!tokenInfo) {
      return jsonResponse(401, { error: 'Token not recognized or revoked' });
    }

    try {
      const result = await ctx.runMutation(
        internal.prReviewRuns._mintEphemeralPublishTokenFromHttp,
        {
          tokenId: tokenInfo.tokenId,
          repo: body.repo.trim(),
          prNumber: body.prNumber,
          headSha: body.headSha.trim(),
          designSystemSlug: body.designSystem.trim(),
          provider: body.provider === 'gitlab' ? ('gitlab' as const) : undefined,
          host: typeof body.host === 'string' ? body.host.trim() : undefined,
        },
      );
      return jsonResponse(200, result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { status, error } = statusForPrReviewError(msg);
      return jsonResponse(status, { error });
    }
  }),
});

// Called by the folder-import relay to verify a daemon (`role: 'serve'`) or
// worker (`role: 'worker'`) before bridging sockets. Returns 200 `{ ok, ... }`;
// 4xx/5xx indicates malformed requests or auth failure.
http.route({
  path: '/api/folder-relay/verify',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    // Require the shared relay secret when configured to prevent unauthenticated
    // run-state enumeration; left optional in dev when unset.
    const expectedRelaySecret = process.env.FOLDER_RELAY_VERIFY_SECRET;
    if (expectedRelaySecret) {
      const presented = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      const enc = new TextEncoder();
      const a = enc.encode(presented);
      const b = enc.encode(expectedRelaySecret);
      let diff = a.length ^ b.length;
      const len = Math.min(a.length, b.length);
      for (let i = 0; i < len; i++) diff |= a[i] ^ b[i];
      if (diff !== 0) {
        return jsonResponse(401, { error: 'Unauthorized' });
      }
    }
    let body: {
      runId?: unknown;
      role?: unknown;
      secret?: unknown;
      serviceToken?: unknown;
      attemptId?: unknown;
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return jsonResponse(400, { error: 'Body must be JSON' });
    }
    if (typeof body.runId !== 'string' || !body.runId.trim()) {
      return jsonResponse(400, { error: 'runId (string) is required' });
    }
    if (body.role !== 'serve' && body.role !== 'worker') {
      return jsonResponse(400, { error: "role must be 'serve' or 'worker'" });
    }
    try {
      const result = await ctx.runQuery(internal.folderRelay._verifyFolderRelay, {
        runId: body.runId.trim(),
        role: body.role,
        secret: typeof body.secret === 'string' ? body.secret : undefined,
        serviceToken: typeof body.serviceToken === 'string' ? body.serviceToken : undefined,
        attemptId: typeof body.attemptId === 'string' ? body.attemptId : undefined,
      });
      return jsonResponse(200, result);
    } catch (err) {
      return jsonResponse(500, {
        error: `Verification failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }),
});

// Cancels an in-flight PR-review run. Returns 202 if cancelled, 200 if already terminal.
http.route({
  path: '/api/pr-reviews/run',
  method: 'DELETE',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    if (!bearer) {
      return jsonResponse(401, { error: 'Missing Authorization: Bearer token' });
    }

    const url = new URL(req.url);
    const runIdRaw = url.searchParams.get('runId')?.trim() ?? '';
    if (!runIdRaw) {
      return jsonResponse(400, { error: 'runId query parameter is required' });
    }
    const runId = runIdRaw as Id<'runs'>;

    let result;
    try {
      result = await ctx.runMutation(api.prReviewRuns.cancelByToken, {
        bearerToken: bearer,
        runId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { code, cleanMessage } = parseErrorCode(msg);
      if (code === ERROR_CODES.TOKEN_NOT_RECOGNIZED) {
        return jsonResponse(401, { error: cleanMessage });
      }
      if (code === ERROR_CODES.TOKEN_MISSING_SCOPE) {
        return jsonResponse(403, { error: cleanMessage });
      }
      if (code === ERROR_CODES.RUN_NOT_IN_WORKSPACE || code === ERROR_CODES.RUN_NOT_FOUND) {
        return jsonResponse(404, { error: cleanMessage });
      }
      return jsonResponse(500, { error: cleanMessage });
    }
    return jsonResponse(result.skipped ? 200 : 202, result);
  }),
});

// Polls run status and previewLinks via `prReviewRuns.pollStatusByToken`.
http.route({
  path: '/api/pr-reviews/run',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization') ?? '';
    const bearer = auth.replace(/^Bearer\s+/i, '').trim();
    if (!bearer) {
      return jsonResponse(401, { error: 'Missing Authorization: Bearer token' });
    }

    const url = new URL(req.url);
    const runIdRaw = url.searchParams.get('runId')?.trim() ?? '';
    if (!runIdRaw) {
      return jsonResponse(400, { error: 'runId query parameter is required' });
    }
    const runId = runIdRaw as Id<'runs'>;

    let result;
    try {
      result = await ctx.runQuery(api.prReviewRuns.pollStatusByToken, {
        bearerToken: bearer,
        runId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const { code, cleanMessage } = parseErrorCode(msg);
      if (code === ERROR_CODES.TOKEN_NOT_RECOGNIZED) {
        return jsonResponse(401, { error: cleanMessage });
      }
      if (code === ERROR_CODES.TOKEN_MISSING_SCOPE) {
        return jsonResponse(403, { error: cleanMessage });
      }
      if (code === ERROR_CODES.RUN_NOT_IN_WORKSPACE) {
        return jsonResponse(404, { error: cleanMessage });
      }
      return jsonResponse(500, { error: cleanMessage });
    }
    if (!result) {
      return jsonResponse(404, { error: 'Run not found' });
    }
    return jsonResponse(200, result);
  }),
});

// GitHub App webhook (HMAC-SHA256 verified) and OAuth callback (returns the
// short-lived token in the URL fragment so it is not logged server-side).

import { verifyWebhookSignature as verifyGithubWebhookSignature } from './lib/githubApp';
import { githubWebUrl } from './lib/providerUrls';

const GITHUB_USER_TOKEN_FRAGMENT = 'github_user_token';
const GITHUB_USER_TOKEN_EXPIRES_FRAGMENT = 'github_user_token_expires_at';

http.route({
  path: '/api/github/webhook',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    if (!process.env.GITHUB_APP_WEBHOOK_SECRET) {
      return secured(new Response('webhook not configured', { status: 503 }));
    }
    const body = await req.text();
    const sig = req.headers.get('x-hub-signature-256');
    const valid = await verifyGithubWebhookSignature(body, sig);
    if (!valid) return secured(new Response('invalid signature', { status: 403 }));
    const event = req.headers.get('x-github-event') ?? '';
    const deliveryId = req.headers.get('x-github-delivery') ?? undefined;
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return secured(new Response('invalid json', { status: 400 }));
    }
    await ctx.runMutation(internal.githubApp.applyWebhook, {
      event,
      deliveryId,
      payload,
    });
    return secured(new Response(null, { status: 202 }));
  }),
});

// Allowlist for post-OAuth redirects and editor CORS origins (prevents open redirects).
function isAllowedEditorOrigin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const appUrl = process.env.APP_URL;
  if (appUrl) {
    try {
      if (new URL(appUrl).origin === parsed.origin) return true;
    } catch {
      // ignore malformed APP_URL
    }
  }
  if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') return true;
  if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') return true;
  // Dev editor uses `editor.localhost`; `*.localhost` is loopback-only (RFC 6761).
  if (parsed.protocol === 'http:' && parsed.hostname.endsWith('.localhost')) return true;
  return false;
}

http.route({
  path: '/api/github/oauth-callback',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errorParam = url.searchParams.get('error');
    if (errorParam) {
      return secured(
        new Response(`GitHub authorization failed: ${errorParam}`, {
          status: 400,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
    }
    if (!code || !state) {
      return secured(new Response('missing code or state', { status: 400 }));
    }
    const clientId = process.env.GITHUB_APP_CLIENT_ID;
    const clientSecret = process.env.GITHUB_APP_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      return secured(new Response('oauth not configured', { status: 503 }));
    }
    const consumed = await ctx.runMutation(internal.oauthStates._consume, {
      state,
      expectedProvider: 'github',
    });
    if (!consumed) {
      return secured(new Response('invalid or expired state', { status: 400 }));
    }
    if (!isAllowedEditorOrigin(consumed.redirectTo)) {
      return secured(new Response('redirect target not allowed', { status: 400 }));
    }
    const tokenRes = await fetch(`${githubWebUrl()}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
      }),
    });
    if (!tokenRes.ok) {
      const t = await tokenRes.text().catch(() => '');
      return secured(
        new Response(`token exchange failed (${tokenRes.status}): ${t.slice(0, 200)}`, {
          status: 502,
        }),
      );
    }
    const data = (await tokenRes.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!data.access_token) {
      return secured(
        new Response(
          `token exchange returned error: ${data.error ?? 'unknown'} ${data.error_description ?? ''}`,
          { status: 502 },
        ),
      );
    }
    // Default to GitHub's 8h user-token TTL; manage-repos re-prompts instead of refreshing.
    const expiresIn = data.expires_in ?? 8 * 60 * 60;
    const expiresAt = Date.now() + expiresIn * 1000;
    const fragment =
      `${GITHUB_USER_TOKEN_FRAGMENT}=${encodeURIComponent(data.access_token)}` +
      `&${GITHUB_USER_TOKEN_EXPIRES_FRAGMENT}=${expiresAt}`;
    const redirectUrl = `${consumed.redirectTo}#${fragment}`;
    return secured(
      new Response(null, {
        status: 302,
        headers: { Location: redirectUrl },
      }),
    );
  }),
});

// Figma OAuth callback. Exchanges the code and stores encrypted tokens
// server-side (nothing is passed to the SPA in the redirect URL).
http.route({
  path: '/api/figma/oauth-callback',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errorParam = url.searchParams.get('error');
    if (errorParam) {
      return secured(
        new Response(`Figma authorization failed: ${errorParam}`, {
          status: 400,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
    }
    if (!code || !state) {
      return secured(new Response('missing code or state', { status: 400 }));
    }
    if (!process.env.FIGMA_CLIENT_ID || !process.env.FIGMA_CLIENT_SECRET) {
      return secured(new Response('figma oauth not configured', { status: 503 }));
    }
    let redirectTo: string | null;
    try {
      redirectTo = await ctx.runAction(internal.figma.completeFigmaConnect, { state, code });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'exchange failed';
      return secured(new Response(`figma token exchange failed: ${msg.slice(0, 200)}`, { status: 502 }));
    }
    if (!redirectTo) {
      return secured(new Response('invalid or expired state', { status: 400 }));
    }
    if (!isAllowedEditorOrigin(redirectTo)) {
      return secured(new Response('redirect target not allowed', { status: 400 }));
    }
    return secured(new Response(null, { status: 302, headers: { Location: redirectTo } }));
  }),
});

// GitLab OAuth callback. Exchanges the code and stores encrypted tokens server-side.
http.route({
  path: '/api/gitlab/oauth-callback',
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const errorParam = url.searchParams.get('error');
    if (errorParam) {
      return secured(
        new Response(`GitLab authorization failed: ${errorParam}`, {
          status: 400,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        }),
      );
    }
    if (!code || !state) {
      return secured(new Response('missing code or state', { status: 400 }));
    }
    // Provider-matched so a GitHub OAuth state nonce cannot be redeemed here.
    const consumed = await ctx.runMutation(internal.oauthStates._consume, {
      state,
      expectedProvider: 'gitlab',
    });
    if (!consumed) {
      return secured(new Response('invalid or expired state', { status: 400 }));
    }
    if (!isAllowedEditorOrigin(consumed.redirectTo)) {
      return secured(new Response('redirect target not allowed', { status: 400 }));
    }
    try {
      await ctx.runAction(internal.gitConnections._completeGitlabConnect, {
        userId: consumed.userId,
        code,
      });
    } catch (err) {
      return secured(
        new Response(
          `Couldn't complete the GitLab connection: ${
            err instanceof Error ? err.message : String(err)
          }`,
          { status: 502, headers: { 'content-type': 'text/plain; charset=utf-8' } },
        ),
      );
    }
    return secured(
      new Response(null, { status: 302, headers: { Location: consumed.redirectTo } }),
    );
  }),
});

// Streaming Anthropic proxy for the in-browser editor chat. Verifies workspace
// editor membership, resolves the BYO or platform API key server-side, and
// forwards the Anthropic SSE stream.

// Model-echo allowlist so multi-turn tool loops stay on turn 1's model (thinking signatures are model-bound).
const CLIENT_CLAUDE_MODEL_RE = /^claude-[a-z0-9.-]{1,64}$/;
// Shared budget for adaptive thinking + response text.
const EDITOR_CHAT_MAX_TOKENS = 32_000;
const MAX_EDITOR_CHAT_BODY_BYTES = 2_000_000;

function statusForAppError(err: unknown): { status: number; body: unknown } | null {
  if (!(err instanceof BackendError) || !isAppErrorData(err.data)) return null;
  const data = err.data;
  switch (data.code) {
    case 'UNAUTHENTICATED':
      return { status: 401, body: { error: 'Sign in to use chat', action: data.action } };
    case 'FORBIDDEN_MEMBERSHIP':
    case 'FORBIDDEN_ROLE':
      return { status: 403, body: { error: data.message ?? 'You cannot edit this workspace', action: data.action } };
    case 'NOT_FOUND':
      return { status: 404, body: { error: `${data.resource ?? 'resource'} not found` } };
    default:
      return { status: 500, body: { error: data.message ?? 'Internal error' } };
  }
}

function editorChatCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin');
  if (origin && isAllowedEditorOrigin(origin)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-expose-headers': 'x-statecraft-model, x-statecraft-provider',
      'access-control-max-age': '86400',
      vary: 'Origin',
    };
  }
  return {};
}

http.route({
  path: '/api/editor-agent/stream',
  method: 'OPTIONS',
  handler: httpAction(async (_ctx, req) => {
    return new Response(null, { status: 204, headers: editorChatCorsHeaders(req) });
  }),
});

http.route({
  path: '/api/editor-agent/stream',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const cors = editorChatCorsHeaders(req);
    const respond = async (): Promise<Response> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return jsonResponse(401, { error: 'unauthenticated' });

    const raw = await req.text();
    if (raw.length > MAX_EDITOR_CHAT_BODY_BYTES) {
      return jsonResponse(413, { error: 'conversation too large' });
    }
    let body: {
      workspaceId?: unknown;
      model?: unknown;
      system?: unknown;
      messages?: unknown;
      tools?: unknown;
      maxTokens?: unknown;
    };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch {
      return jsonResponse(400, { error: 'Body must be JSON' });
    }

    if (typeof body.workspaceId !== 'string' || !body.workspaceId) {
      return jsonResponse(400, { error: 'workspaceId (string) is required' });
    }
    if (typeof body.system !== 'string' || !body.system) {
      return jsonResponse(400, { error: 'system (string) is required' });
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonResponse(400, { error: 'messages (non-empty array) is required' });
    }
    if (!Array.isArray(body.tools)) {
      return jsonResponse(400, { error: 'tools (array) is required' });
    }
    const requestedModel =
      typeof body.model === 'string' && CLIENT_CLAUDE_MODEL_RE.test(body.model)
        ? body.model
        : null;
    const workspaceId = body.workspaceId as Id<'workspaces'>;

    let userId: Id<'users'>;
    try {
      const gate = await ctx.runQuery(internal.editorAgent._gateEditorChat, {
        workspaceId,
      });
      userId = gate.userId;
    } catch (err) {
      const mapped = statusForAppError(err);
      if (mapped) return jsonResponse(mapped.status, mapped.body);
      return jsonResponse(500, {
        error: err instanceof Error ? err.message : 'gate failed',
      });
    }

    const llm = await ctx.runAction(
      internal.editorAgent._resolveEditorLlmConfig,
      { userId },
    );
    if (!llm.configured) {
      return jsonResponse(402, {
        error: 'No LLM provider configured — add an API key in Account → Integrations to use chat',
        action: 'add-byo-key',
      });
    }

    if (llm.provider === 'anthropic') {
      const operatorEnv = llm.byoKey ? {} : { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL };
      const model = llm.explicitModel
        ? llm.model
        : configuredAnthropicModelFrom(operatorEnv) ??
          requestedModel ??
          (await resolveAnthropicModel({ apiKey: llm.apiKey, env: operatorEnv }));
      const messages = stripUnsignedThinkingBlocks(body.messages as AnthropicMessageParam[]);
      const baseUrl = llm.baseUrl || LLM_PROVIDER_REGISTRY.anthropic.defaultBaseUrl;
      const configuredMaxTokens = Number(process.env.LLM_MAX_TOKENS);
      const maxTokens =
        Number.isInteger(configuredMaxTokens) && configuredMaxTokens > 0
          ? configuredMaxTokens
          : EDITOR_CHAT_MAX_TOKENS;

      let upstream: Response;
      try {
        upstream = await fetch(`${baseUrl}/v1/messages`, {
          method: 'POST',
          headers: {
            'x-api-key': llm.apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            // Explicit `summarized` so Opus 5 doesn't default to `omitted` (empty
            // thinking blocks in the UI). Matches worker loops; `editorAgentClient.ts`
            // echoes signed thinking blocks back across turns.
            thinking: { type: 'adaptive', display: 'summarized' },
            // Explicit `medium` (API default is `high`), matching worker loops.
            output_config: { effort: 'medium' },
            system: [
              {
                type: 'text',
                text: body.system,
                cache_control: { type: 'ephemeral', ttl: '5m' },
              },
            ],
            tools: body.tools,
            messages,
            stream: true,
          }),
          signal: req.signal,
          redirect: 'error',
        });
      } catch (err) {
        return jsonResponse(502, {
          error: `Upstream request failed: ${sanitizeLlmErrorText(err instanceof Error ? err.message : String(err), 500, llm.apiKey)}`,
        });
      }

      if (!upstream.ok || !upstream.body) {
        const text = await readBoundedText(upstream).catch(() => '');
        const status =
          !upstream.ok && upstream.status >= 400 && upstream.status !== 401
            ? upstream.status
            : 502;
        return jsonResponse(status, {
          error: `Anthropic error (${upstream.status})`,
          detail: sanitizeLlmErrorText(text, 500, llm.apiKey),
        });
      }

      return secured(
        new Response(upstream.body, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            'x-statecraft-model': model,
            'x-statecraft-provider': llm.provider,
          },
        }),
      );
    }

    // OpenAI-compatible path (OpenAI, Google Gemini, OpenRouter, Ollama, Custom).
    // Ignore client-supplied `body.model` so callers cannot substitute arbitrary
    // models against a shared server key.
    const model = llm.model;
    const explicitMaxTokens = Number(process.env.LLM_MAX_TOKENS);
    const openAiBody = translateAnthropicRequestToOpenAI({
      model,
      provider: llm.provider,
      ...(Number.isInteger(explicitMaxTokens) && explicitMaxTokens > 0
        ? { max_tokens: explicitMaxTokens, explicitMaxTokens: true }
        : {}),
      system: body.system,
      messages: body.messages as AnthropicMessageParam[],
      tools: body.tools as AnthropicToolParam[],
      stream: true,
    });

    const upstreamController = new AbortController();
    const onReqAbort = () => upstreamController.abort();
    if (req.signal.aborted) {
      upstreamController.abort();
    } else {
      req.signal.addEventListener('abort', onReqAbort, { once: true });
    }
    const cleanupAbort = () => {
      req.signal.removeEventListener('abort', onReqAbort);
    };

    const endpoint = `${llm.baseUrl}/chat/completions`;
    const reqInit = {
      method: 'POST',
      headers: buildProviderHeaders({ provider: llm.provider, apiKey: llm.apiKey }),
      body: JSON.stringify(openAiBody),
      signal: upstreamController.signal,
    };

    let upstream: Response;
    try {
      upstream = llm.userSuppliedBaseUrl
        ? await ssrfSafeFetch(endpoint, reqInit, {
            allowPrivate: privateHostsAllowed(process.env),
          })
        : await fetch(endpoint, { ...reqInit, redirect: 'error' });
    } catch (err) {
      cleanupAbort();
      return jsonResponse(502, {
        error: `Upstream request failed: ${sanitizeLlmErrorText(err instanceof Error ? err.message : String(err), 500, llm.apiKey)}`,
      });
    }

    if (!upstream.ok || !upstream.body) {
      cleanupAbort();
      const text = await readBoundedText(upstream).catch(() => '');
      const label = LLM_PROVIDER_REGISTRY[llm.provider].label;
      const status =
        !upstream.ok && upstream.status >= 400 && upstream.status !== 401
          ? upstream.status
          : 502;
      return jsonResponse(status, {
        error: `${label} error (${upstream.status})`,
        detail: sanitizeLlmErrorText(text, 500, llm.apiKey),
      });
    }

    const upstreamBody = upstream.body;
    const encoder = new TextEncoder();
    const sseStream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for await (const ev of translateOpenAISseToAnthropicEvents(
            readSseLines(upstreamBody),
            model,
            llm.apiKey,
          )) {
            controller.enqueue(encoder.encode(formatAnthropicSseEvent(ev)));
          }
          controller.close();
        } catch (err) {
          if (!upstreamController.signal.aborted) {
            const ev = {
              type: 'error',
              error: {
                type: 'api_error',
                message: sanitizeLlmErrorText(
                  err instanceof Error ? err.message : String(err),
                  500,
                  llm.apiKey,
                ),
              },
            };
            try {
              controller.enqueue(encoder.encode(formatAnthropicSseEvent(ev)));
            } catch {
              /* stream already closed */
            }
          }
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        } finally {
          cleanupAbort();
        }
      },
      cancel() {
        upstreamController.abort();
        cleanupAbort();
      },
    });

    return secured(
      new Response(sseStream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-statecraft-model': model,
          'x-statecraft-provider': llm.provider,
        },
      }),
    );
    };
    let out: Response;
    try {
      out = await respond();
    } catch (err) {
      out = jsonResponse(500, {
        error: sanitizeLlmErrorText(err instanceof Error ? err.message : String(err), 500),
      });
    }
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  }),
});

// GET /api/ds-assets/<designSystemId>/<contentHash>/<relativePath>
// Serves multi-asset (code-split / Web Worker) DS bundles under one relative-URL
// base so worker and chunk imports resolve. `<contentHash>` acts as both
// unguessable capability (cross-origin module workers carry no session) and
// immutable cache key; open CORS + CORP are required for cross-origin canvas iframes.
const DS_ASSET_PREFIX = '/api/ds-assets/';

function dsAssetCorsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, OPTIONS',
    'access-control-allow-headers': '*',
    // Required for cross-origin module worker scripts and chunk imports.
    'cross-origin-resource-policy': 'cross-origin',
  };
}

http.route({
  pathPrefix: DS_ASSET_PREFIX,
  method: 'OPTIONS',
  handler: httpAction(
    async () =>
      secured(new Response(null, { status: 204, headers: dsAssetCorsHeaders() })),
  ),
});

http.route({
  pathPrefix: DS_ASSET_PREFIX,
  method: 'GET',
  handler: httpAction(async (ctx, req) => {
    const cors = dsAssetCorsHeaders();
    // Parse "<designSystemId>/<contentHash>/<relativePath>" (relativePath may contain slashes).
    const tail = new URL(req.url).pathname.slice(DS_ASSET_PREFIX.length);
    const slash1 = tail.indexOf('/');
    const slash2 = slash1 < 0 ? -1 : tail.indexOf('/', slash1 + 1);
    if (slash1 < 0 || slash2 < 0) {
      return secured(new Response('bad request', { status: 400, headers: cors }));
    }
    const designSystemId = tail.slice(0, slash1);
    const contentHash = tail.slice(slash1 + 1, slash2);
    const path = tail.slice(slash2 + 1);
    if (!designSystemId || !contentHash || !path) {
      return secured(new Response('bad request', { status: 400, headers: cors }));
    }
    // Manifest lookup matches exact paths only; malformed ids throw and map to 404.
    let asset: { storageId: Id<'_storage'>; contentType: string } | null;
    try {
      asset = await ctx.runQuery(internal.designSystems.lookupBundleAsset, {
        designSystemId: designSystemId as Id<'designSystems'>,
        contentHash,
        path,
      });
    } catch {
      asset = null;
    }
    if (!asset) {
      return secured(new Response('not found', { status: 404, headers: cors }));
    }
    const blob = await ctx.storage.get(asset.storageId);
    if (!blob) {
      return secured(new Response('gone', { status: 404, headers: cors }));
    }
    return secured(
      new Response(blob, {
        status: 200,
        headers: {
          'content-type': asset.contentType,
          'cache-control': 'public, max-age=31536000, immutable',
          ...cors,
        },
      }),
    );
  }),
});

export default http;
