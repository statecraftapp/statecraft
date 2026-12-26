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

const http = httpRouter();

auth.addHttpRoutes(http);

// Headers applied to every response out of our own routes. `auth.addHttpRoutes`
// is third-party and sets its own; we only touch responses we construct.
//   - `X-Content-Type-Options: nosniff` stops the browser from MIME-sniffing
//     a JSON/HTML response into JavaScript.
//   - `Referrer-Policy: strict-origin-when-cross-origin` stops tokens in the
//     URL (the `/api/unsubscribe?token=…` path) from leaking via `Referer`
//     when the unsubscribe confirmation page links out.
//   - `X-Frame-Options: DENY` blocks clickjacking of the unsubscribe page, so
//     an attacker can't wrap our response in an invisible iframe to trick a
//     user into unsubscribing via UI redress. Harmless on JSON/status
//     responses where no UI can be redressed.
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
        // A lock-down CSP for this static page. No scripts, no images and no
        // frames, just the inline styles we emit. If the message string
        // ever ends up containing user data (it doesn't today; all strings
        // are hard-coded), this ensures an injected `<script>` can't run.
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

// Public, unauthenticated. The daemon fetches this on startup so prompt
// iterations reach running tray apps without a binary release. Short CDN
// cache (60s) cuts round-trips without noticeably delaying the propagation
// of prompt edits during normal iteration.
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

// PR-review HTTP surface for CI Actions (bearer-authed with a `pr-review:run`
// workspace API token `sck_...`):
//   POST /api/pr-reviews/run       — enqueue a PR review run (202 { runId, reused })
//   GET  /api/pr-reviews/run?runId — poll status + previewLinks (wraps `pollStatusByToken`)
//   DELETE /api/pr-reviews/run     — cancel an in-flight run (202 / 200 if already terminal)

function jsonResponse(status: number, body: unknown): Response {
  return secured(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }),
  );
}

// Maps a `prReviewRuns` error code to its HTTP status. The throws in
// `backend/prReviewRuns.ts` embed the code as a `[code]` prefix on the Error
// message (see the `ERROR_CODES` block there); this switch derives the
// status from the code rather than regex-matching the message text. Editing
// a code here without editing the throw site (or vice versa) is a build-
// time TypeScript error, which keeps the two surfaces aligned.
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
  // STALE_ATTEMPT, TOKEN_NOT_FOUND, RUN_NOT_FOUND fall through. The HTTP
  // route only invokes paths where those don't occur in practice, but if
  // one ever leaks here we want a clear 500 rather than a swallowed 400.
  return { status: 500, error: cleanMessage };
}

// Max body size for the GET-poll `scope` query parameter. Defense in depth,
// using the same cap the `_createFromHttp` mutation enforces.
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
      // PR-review v2 runner-side build mode.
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
    // Absent defaults to `github` for backwards compatibility with existing Action payloads.
    if (body.provider !== undefined && body.provider !== 'github' && body.provider !== 'gitlab') {
      return jsonResponse(400, { error: "provider, if provided, must be 'github' or 'gitlab'" });
    }
    if (body.host !== undefined && typeof body.host !== 'string') {
      return jsonResponse(400, { error: 'host, if provided, must be a string' });
    }
    // v2 validation. `buildMode` is the protocol-version marker the action
    // sets; everything else is gated on it being 'runner'.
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

    // Resolve the token via the internal helper that runs in a mutation
    // context (the function patches `lastUsedAt` on success, the same
    // pattern as `statecraft publish`).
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

// POST /api/pr-reviews/mint-ephemeral-publish-token (Authorization: Bearer sck_...)
// PR-review v2 runner-build step: mints a 45-min `bundle:publish` token bound via
// `boundDesignSystemId` to a fresh ephemeral `designSystems` row so `statecraft publish`
// can populate only that row (never the canonical DS), then the runner POSTs
// `/api/pr-reviews/run` with `ephemeralDesignSystemId`.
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

// POST /api/folder-relay/verify
// Called by the folder-import relay to verify one side of a rendezvous before
// bridging sockets: `{ runId, role: 'serve', secret }` (daemon) or
// `{ runId, role: 'worker', serviceToken, attemptId }` (worker).
// Returns 200 `{ ok: true, workspaceId }` or 200 `{ ok: false, reason }`; 4xx/5xx
// is reserved for malformed requests.
http.route({
  path: '/api/folder-relay/verify',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    // Gate the route to our own relay. The relay presents a shared bearer; when
    // FOLDER_RELAY_VERIFY_SECRET is configured we require it, so an anonymous
    // internet caller can't hit this route directly to enumerate run state
    // (which runIds are live folder runs, whether a token/attempt is valid) or
    // amplify traffic into Backend. When unset we allow (dev / not-yet-wired),
    // but the relay logs a warning in that mode.
    const expectedRelaySecret = process.env.FOLDER_RELAY_VERIFY_SECRET;
    if (expectedRelaySecret) {
      const presented = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (presented !== expectedRelaySecret) {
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

// DELETE /api/pr-reviews/run?runId=<id> (Authorization: Bearer sck_...)
// Cancels an in-flight PR-review run (called by the Action's SIGTERM/SIGINT
// trap on workflow cancel so the worker stops and skips posting a comment).
// Returns 202 when honoured, 200 `{ skipped: true }` if already terminal.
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

// GET /api/pr-reviews/run?runId=<id> (Authorization: Bearer sck_...)
// Thin wrapper over `prReviewRuns.pollStatusByToken` returning run status and
// previewLinks so the Action uses a single base URL.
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

// GitHub App webhook (`/api/github/webhook`, HMAC-SHA256 verified via
// `GITHUB_APP_WEBHOOK_SECRET`; handles `installation` and
// `installation_repositories`, returns 202 for others) and manage-repos
// user-to-server OAuth callback (`/api/github/oauth-callback`, returns the
// short-lived token to the SPA in the URL fragment so it is never server-logged).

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

// Tight allowlist for the post-OAuth redirect target. Anything not on this
// list is rejected before we kick off the OAuth dance, so the GitHub App's
// callback URL can never be used as an open-redirect into an attacker's site.
function isAllowedEditorOrigin(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // This deployment's own editor (APP_URL, which the launcher sets).
  const appUrl = process.env.APP_URL;
  if (appUrl) {
    try {
      if (new URL(appUrl).origin === parsed.origin) return true;
    } catch {
      // A malformed APP_URL allows nothing extra.
    }
  }
  if (parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') return true;
  if (parsed.protocol === 'http:' && parsed.hostname === 'localhost') return true;
  // Dev editor runs on the `editor.localhost` subdomain (see vite.config.ts
  // `allowedHosts`). `*.localhost` is RFC 6761 loopback-only, so it cannot be
  // an open-redirect or exfil target, and is safe to allow alongside bare
  // localhost.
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
      // User denied or GitHub returned an error. We don't have a redirectTo
      // until we look up state, so render a minimal page.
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
    // GitHub App user tokens expire in 8h by default when "Expire user
    // authorization tokens" is enabled (recommended). We don't refresh them,
    // because re-prompting is fine for the manage-repos use case.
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

// Figma OAuth callback (Import-from-Figma). Mirrors the GitHub oauth-callback
// above but exchanges at Figma's token endpoint and persists the tokens
// server-side encrypted (via figma.completeFigmaConnect), so nothing is handed
// to the SPA in a fragment. On success we redirect back to the in-app path the
// connect flow came from; the redirect target is re-validated against the same
// editor-origin allowlist as GitHub's.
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
      // completeFigmaConnect consumes the state, exchanges the code, and
      // persists the encrypted connection. Returns the redirect target, or
      // null if the state was invalid/expired.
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

// GET /api/gitlab/oauth-callback?code=...&state=...
// Exchanges the GitLab OAuth code and stores the encrypted tokens server-side
// in `gitConnections` (never returned in the redirect URL).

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
    // Single-use, and provider-matched: a nonce minted for the GitHub
    // manage-repos dance must not be redeemable here, because this route
    // persists a credential and that one doesn't.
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
    // No token in the URL. Unlike the GitHub route, the credential never
    // touches the browser.
    return secured(
      new Response(null, { status: 302, headers: { Location: consumed.redirectTo } }),
    );
  }),
});

// POST /api/editor-agent/stream (Authorization: Bearer <backend-auth-jwt>)
// Streaming Anthropic proxy for the in-browser chat loop (`backend/editorAgent.ts`,
// `src/agent/*`). Verifies workspace editor membership, resolves the BYO or
// deployment Anthropic key server-side, and forwards the Anthropic SSE stream.
// Statuses: 200 SSE, 400 bad body, 401 unauth, 402 no key, 403 forbidden, 502 upstream.

// Accepted client model-echo pattern so multi-turn tool loops stay locked to
// the exact model ID turn 1 resolved (signed `thinking` blocks are model-bound).
const CLIENT_CLAUDE_MODEL_RE = /^claude-[a-z0-9.-]{1,64}$/;
// Thinking shares this budget with the response text (see the `thinking` param
// below), so it is no longer a pure output-length cap. Raised from 16k when
// the default model moved to Opus 5. The request streams, so the larger
// ceiling costs nothing in HTTP-timeout risk.
const EDITOR_CHAT_MAX_TOKENS = 32_000;
// Generous ceiling, because a multi-turn extract can accumulate a large
// history.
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

// When the editor calls this route cross-origin, reflect the request Origin if
// it is on the allowed editor origin list and allow bearer + JSON headers.
// Disallowed origins receive no CORS headers and are blocked by the browser.
function editorChatCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin');
  if (origin && isAllowedEditorOrigin(origin)) {
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-methods': 'POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-expose-headers': 'x-statecraft-model',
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
    // Auth comes from the bearer JWT the Backend client attaches; surface a
    // clean 401 before parsing anything.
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

    // Gate: auth + membership. Throws AppErrors we map.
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

    // Resolve the key (BYO decrypt or platform). Never leaves this scope.
    const { apiKey } = await ctx.runAction(
      internal.editorAgent._resolveEditorKey,
      { userId },
    );
    if (!apiKey) {
      return jsonResponse(402, {
        error: 'No Anthropic key available — add your own key to use chat',
        action: 'add-byo-key',
      });
    }

    const operatorEnv = { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL };
    const model =
      configuredAnthropicModelFrom(operatorEnv) ??
      requestedModel ??
      (await resolveAnthropicModel({ apiKey, env: operatorEnv }));

    let upstream: Response;
    try {
      upstream = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model,
          max_tokens: EDITOR_CHAT_MAX_TOKENS,
          // Set explicitly rather than inherited. On Opus 4.8 omitting
          // `thinking` meant "no thinking"; on Opus 5 the default flipped to
          // adaptive-on with a display default of `omitted`, so leaving this
          // unset would silently spend part of `max_tokens` on thinking and
          // stream empty thinking blocks to the chat UI. `summarized` matches
          // every worker loop, and
          // `editorAgentClient.ts` already reconstructs thinking blocks
          // (signature included) for the multi-turn echo.
          thinking: { type: 'adaptive', display: 'summarized' },
          // `medium` across every agent (workers set it too). Unset would mean
          // `high`, the API default, so this has to be explicit here.
          output_config: { effort: 'medium' },
          system: [
            {
              type: 'text',
              text: body.system,
              cache_control: { type: 'ephemeral', ttl: '5m' },
            },
          ],
          tools: body.tools,
          messages: body.messages,
          stream: true,
        }),
      });
    } catch (err) {
      return jsonResponse(502, {
        error: `Upstream request failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      return jsonResponse(upstream.status === 401 ? 502 : upstream.status, {
        error: `Anthropic error (${upstream.status})`,
        detail: text.slice(0, 500),
      });
    }

    return secured(
      new Response(upstream.body, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-statecraft-model': model,
        },
      }),
    );
    };
    const out = await respond();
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
    // Module worker scripts + their imports are cross-origin subresources; CORP
    // must allow cross-origin reads or the browser blocks them.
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
    // tail = "<designSystemId>/<contentHash>/<relativePath>"; the relative path
    // keeps its own internal slashes (e.g. "assets/shiki.worker-<hash>.js").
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
    // The asset must be listed in this row's manifest with a matching hash.
    // There's no filesystem here, so a forged path (incl. "..") matches no
    // entry and 404s. A malformed id throws inside the query → 404.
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
