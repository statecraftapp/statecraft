// MIT-licensed authentication engine for Statecraft.
// Drop-in replacement for `server/auth`, providers, and `@auth/core` OAuth providers,
// using built-in `node:crypto` (RS256 JWTs + scrypt password hashing + PKCE) and preserving
// exact `authTables` indexes and `auth:signIn` / `auth:signOut` wire contracts.

import crypto from 'node:crypto';
import {
  anyApi,
  defineTable,
  internalMutationGeneric,
  actionGeneric,
  httpActionGeneric,
  queryGeneric,
  type GenericActionCtx,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type HttpRouter,
  type UserIdentity,
} from '../runtime/server.js';
import {
  normalizeIdForTable,
  v,
  type GenericId,
} from '../runtime/values.js';

// ---------------------------------------------------------------------------
// Schema (`authTables`) — preserves exact table & index names queried by
// `users.ts`, `githubApp.ts`, `passwordAccounts.ts`, and `serverPeople.ts`.
// ---------------------------------------------------------------------------

export const authTables = {
  users: defineTable({
    name: v.optional(v.string()),
    image: v.optional(v.string()),
    email: v.optional(v.string()),
    emailVerificationTime: v.optional(v.number()),
    phone: v.optional(v.string()),
    phoneVerificationTime: v.optional(v.number()),
    isAnonymous: v.optional(v.boolean()),
  })
    .index('email', ['email'])
    .index('phone', ['phone']),

  authSessions: defineTable({
    userId: v.id('users'),
    expirationTime: v.number(),
    lastActiveTime: v.optional(v.number()),
  }).index('userId', ['userId']),

  authAccounts: defineTable({
    userId: v.id('users'),
    provider: v.string(),
    providerAccountId: v.string(),
    secret: v.optional(v.string()),
    emailVerified: v.optional(v.string()),
    phoneVerified: v.optional(v.string()),
  })
    .index('userIdAndProvider', ['userId', 'provider'])
    .index('providerAndAccountId', ['provider', 'providerAccountId']),

  authRefreshTokens: defineTable({
    sessionId: v.id('authSessions'),
    expirationTime: v.number(),
    firstUsedTime: v.optional(v.number()),
    parentRefreshTokenId: v.optional(v.id('authRefreshTokens')),
    // Stores SHA-256 of the secret portion; token format is `${refreshTokenRowId}|${secret}`.
    tokenHash: v.optional(v.string()),
    replacementToken: v.optional(v.string()),
  }).index('sessionId', ['sessionId']),

  authVerificationCodes: defineTable({
    accountId: v.id('authAccounts'),
    provider: v.string(),
    code: v.string(),
    expirationTime: v.number(),
    emailVerified: v.optional(v.string()),
    phoneVerified: v.optional(v.string()),
  })
    .index('accountId', ['accountId'])
    .index('code', ['code']),

  authVerifiers: defineTable({
    sessionId: v.optional(v.id('authSessions')),
    signature: v.optional(v.string()),
    // Extended OAuth / one-time exchange fields
    provider: v.optional(v.string()),
    codeVerifier: v.optional(v.string()),
    redirectTo: v.optional(v.string()),
    expirationTime: v.optional(v.number()),
  })
    .index('signature', ['signature'])
    .index('sessionId', ['sessionId']),

  authRateLimits: defineTable({
    identifier: v.string(),
    lastAttemptTime: v.number(),
    attemptsLeft: v.number(),
  }).index('identifier', ['identifier']),
};

// ---------------------------------------------------------------------------
// Cryptography: RS256 JWT (via `node:crypto`) & Scrypt Password Hashing
// ---------------------------------------------------------------------------

const DEFAULT_JWT_DURATION_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_TOTAL_MS = 365 * 24 * 60 * 60 * 1000;
const DEFAULT_SESSION_INACTIVE_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_REUSE_GRACE_MS = 10_000;
const PASSWORD_RATE_LIMIT_MAX = 10;
const PASSWORD_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

let cachedKeySource = '';
let cachedPrivateKey: crypto.KeyObject | null = null;
let cachedPublicKeys: crypto.KeyObject[] = [];
let cachedJwksJson = '';

function restorePemNewlines(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('\n')) return trimmed;
  const m = /^(-----BEGIN [A-Z0-9 ]+-----)\s+([\s\S]+?)\s+(-----END [A-Z0-9 ]+-----)$/.exec(
    trimmed,
  );
  if (!m) return trimmed;
  return `${m[1]}\n${m[2]!.replace(/\s+/g, '\n')}\n${m[3]}\n`;
}

function ensureJwtKeys(): {
  privateKey: crypto.KeyObject;
  publicKeys: crypto.KeyObject[];
  jwksJson: string;
} {
  const envPriv = process.env.JWT_PRIVATE_KEY ?? '';
  const envJwks = process.env.JWKS ?? '';
  const sourceKey = `${envPriv}::${envJwks}`;

  if (cachedPrivateKey && cachedPublicKeys.length > 0 && cachedKeySource === sourceKey) {
    return {
      privateKey: cachedPrivateKey,
      publicKeys: cachedPublicKeys,
      jwksJson: cachedJwksJson,
    };
  }

  if (envPriv && envJwks) {
    const priv = crypto.createPrivateKey(restorePemNewlines(envPriv));
    const parsedJwks = JSON.parse(envJwks) as {
      keys: Array<crypto.JsonWebKeyInput['key']>;
    };
    const pubs = (parsedJwks.keys ?? []).map((jwk) =>
      crypto.createPublicKey({ key: jwk, format: 'jwk' }),
    );
    cachedKeySource = sourceKey;
    cachedPrivateKey = priv;
    cachedPublicKeys = pubs;
    cachedJwksJson = envJwks;
    return { privateKey: priv, publicKeys: pubs, jwksJson: envJwks };
  }

  // Fallback ephemeral keypair for isolated unit tests when env is unset.
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
  });
  const jwk = publicKey.export({ format: 'jwk' });
  const jwks = JSON.stringify({ keys: [{ use: 'sig', alg: 'RS256', ...jwk }] });
  cachedKeySource = sourceKey;
  cachedPrivateKey = privateKey;
  cachedPublicKeys = [publicKey];
  cachedJwksJson = jwks;
  return { privateKey, publicKeys: [publicKey], jwksJson: jwks };
}

function resolveIssuer(): string {
  return (
    process.env.BACKEND_SITE_URL ||
    process.env.SITE_URL ||
    process.env.APP_URL ||
    'http://127.0.0.1:6310'
  ).replace(/\/+$/, '');
}

export function signSessionJwt(
  userId: string,
  sessionId: string,
  durationMs = DEFAULT_JWT_DURATION_MS,
): string {
  const { privateKey } = ensureJwtKeys();
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = Math.floor((Date.now() + durationMs) / 1000);
  const iss = resolveIssuer();
  const sub = `${userId}|${sessionId}`;

  const headerB64 = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
  ).toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      iss,
      sub,
      aud: 'backend',
      iat: nowSec,
      exp: expSec,
    }),
  ).toString('base64url');

  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = crypto
    .sign('RSA-SHA256', Buffer.from(signingInput), privateKey)
    .toString('base64url');
  return `${signingInput}.${sigB64}`;
}

export interface AuthSessionLivenessChecker {
  isAuthSessionLive: (sessionId: string, expectedUserId?: string) => boolean;
}

export function createJwtVerifier(
  checker: AuthSessionLivenessChecker,
): (bearerToken: string | null) => Promise<UserIdentity | null> {
  return (bearerToken) => verifyBearerJwt(bearerToken, checker);
}

export async function verifyBearerJwt(
  bearerToken: string | null,
  sessionChecker?: AuthSessionLivenessChecker,
): Promise<UserIdentity | null> {
  if (!bearerToken) return null;
  const parts = bearerToken.split('.');
  if (parts.length !== 3) return null;
  const [hB64, pB64, sB64] = parts as [string, string, string];

  let header: { alg?: string };
  let payload: { iss?: string; sub?: string; exp?: number };
  try {
    header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;
  if (typeof payload.sub !== 'string' || !payload.sub) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return null;
  }

  const { publicKeys } = ensureJwtKeys();
  const signedBytes = Buffer.from(`${hB64}.${pB64}`);
  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(sB64, 'base64url');
  } catch {
    return null;
  }

  const verified = publicKeys.some((pub) => {
    try {
      return crypto.verify('RSA-SHA256', signedBytes, pub, sigBytes);
    } catch {
      return false;
    }
  });
  if (!verified) return null;

  if (sessionChecker) {
    const [rawUid, rawSid] = payload.sub.split('|');
    if (!rawUid || !rawSid || !sessionChecker.isAuthSessionLive(rawSid, rawUid)) {
      return null;
    }
  }

  const issuer = payload.iss ?? resolveIssuer();
  return {
    tokenIdentifier: `${issuer}|${payload.sub}`,
    subject: payload.sub,
    issuer,
  };
}

const SCRYPT_PARAMS: crypto.ScryptOptions = { N: 16384, r: 8, p: 1 };
const SCRYPT_KEYLEN = 64;
const DUMMY_SCRYPT_HASH = `scrypt$${Buffer.alloc(16, 7).toString('base64url')}$${Buffer.alloc(SCRYPT_KEYLEN, 13).toString('base64url')}`;

function normalizeAccountIdentifier(provider: string, id: string): string {
  const trimmed = String(id ?? '').trim();
  return provider === 'password' ? trimmed.toLowerCase() : trimmed;
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, SCRYPT_KEYLEN, SCRYPT_PARAMS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `scrypt$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

async function verifyPasswordHash(password: string, stored: string | undefined): Promise<boolean> {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const parts = stored.split('$');
  if (parts.length !== 3) return false;
  const salt = Buffer.from(parts[1]!, 'base64url');
  const expected = Buffer.from(parts[2]!, 'base64url');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password.normalize('NFKC'), salt, expected.length, SCRYPT_PARAMS, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function sha256Base64Url(input: string): string {
  return crypto.createHash('sha256').update(input).digest('base64url');
}

function constantTimeStrEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// Provider Types & Factories (`Email`, `Password`, `BackendCredentials`, `GitHub`, `Google`)
// ---------------------------------------------------------------------------

export interface EmailProviderConfig {
  readonly kind: 'email';
  readonly id: string;
  readonly maxAge: number;
  readonly generateVerificationToken: () => Promise<string>;
  readonly sendVerificationRequest: (
    params: { identifier: string; token: string },
    ctx?: unknown,
  ) => Promise<void>;
}

export function Email(opts: {
  id: string;
  maxAge?: number;
  generateVerificationToken?: () => Promise<string>;
  sendVerificationRequest: (
    params: { identifier: string; token: string },
    ctx?: unknown,
  ) => Promise<void>;
}): EmailProviderConfig {
  return {
    kind: 'email',
    id: opts.id,
    maxAge: opts.maxAge ?? 15 * 60,
    generateVerificationToken:
      opts.generateVerificationToken ??
      (async () => {
        let code = '';
        for (let i = 0; i < 8; i++) {
          code += crypto.randomInt(0, 10).toString();
        }
        return code;
      }),
    sendVerificationRequest: opts.sendVerificationRequest,
  };
}

export interface PasswordProviderConfig {
  readonly kind: 'password';
  readonly id: string;
  readonly profile: (params: Record<string, unknown>) => {
    email: string;
    [key: string]: unknown;
  };
  readonly reset?: EmailProviderConfig;
  readonly verify?: EmailProviderConfig;
}

export function Password(opts?: {
  id?: string;
  profile?: (params: Record<string, unknown>) => {
    email: string;
    [key: string]: unknown;
  };
  reset?: EmailProviderConfig;
  verify?: EmailProviderConfig;
}): PasswordProviderConfig {
  return {
    kind: 'password',
    id: opts?.id ?? 'password',
    profile:
      opts?.profile ??
      ((params) => ({
        email: String(params.email ?? '').trim().toLowerCase(),
      })),
    reset: opts?.reset,
    verify: opts?.verify,
  };
}

export interface CredentialsProviderConfig {
  readonly kind: 'credentials';
  readonly id: string;
  readonly authorize: (
    credentials: Record<string, unknown>,
    ctx: GenericActionCtx<any>,
  ) => Promise<{ userId: GenericId<'users'> } | null>;
}

export function BackendCredentials(opts: {
  id: string;
  authorize: (
    credentials: Record<string, unknown>,
    ctx: GenericActionCtx<any>,
  ) => Promise<{ userId: GenericId<'users'> } | null>;
}): CredentialsProviderConfig {
  return {
    kind: 'credentials',
    id: opts.id,
    authorize: opts.authorize,
  };
}

export interface OAuthProviderConfig {
  readonly kind: 'oauth';
  readonly id: 'github' | 'google';
  readonly scope: string;
  readonly getClientCredentials: () => { clientId: string; clientSecret: string };
}

export function GitHub(opts?: {
  clientId?: string;
  clientSecret?: string;
  authorization?: { params?: { scope?: string } };
}): OAuthProviderConfig {
  return {
    kind: 'oauth',
    id: 'github',
    scope: opts?.authorization?.params?.scope ?? 'read:user user:email',
    getClientCredentials: () => ({
      clientId: opts?.clientId ?? process.env.AUTH_GITHUB_ID ?? '',
      clientSecret: opts?.clientSecret ?? process.env.AUTH_GITHUB_SECRET ?? '',
    }),
  };
}

export function Google(opts?: {
  clientId?: string;
  clientSecret?: string;
  authorization?: { params?: { scope?: string } };
}): OAuthProviderConfig {
  return {
    kind: 'oauth',
    id: 'google',
    scope: opts?.authorization?.params?.scope ?? 'openid email profile',
    getClientCredentials: () => ({
      clientId: opts?.clientId ?? process.env.AUTH_GOOGLE_ID ?? '',
      clientSecret: opts?.clientSecret ?? process.env.AUTH_GOOGLE_SECRET ?? '',
    }),
  };
}

export type AnyAuthProvider =
  | PasswordProviderConfig
  | CredentialsProviderConfig
  | OAuthProviderConfig
  | ((opts?: any) => OAuthProviderConfig);

// ---------------------------------------------------------------------------
// Account & Session Management Helpers (`retrieveAccount`, `modifyAccountCredentials`, `invalidateSessions`)
// ---------------------------------------------------------------------------

export async function retrieveAccount(
  ctx: GenericActionCtx<any>,
  args: {
    provider: string;
    account: { id: string; secret?: string };
  },
): Promise<{ account: Record<string, any>; user: Record<string, any> }> {
  const providerAccountId = normalizeAccountIdentifier(
    args.provider,
    args.account.id,
  );
  const checkSecret = args.account.secret !== undefined;
  const res = (await ctx.runMutation(anyApi.auth.store, {
    args: {
      type: 'retrieveAccount',
      provider: args.provider,
      providerAccountId,
      consumeRateLimit: checkSecret,
    },
  })) as {
    account: Record<string, any> | null;
    user: Record<string, any> | null;
    rlKey?: string;
  };
  if (!res.account || !res.user) {
    if (checkSecret) {
      await verifyPasswordHash(String(args.account.secret), DUMMY_SCRYPT_HASH);
    }
    throw new Error('InvalidAccountId');
  }
  if (checkSecret) {
    const ok = await verifyPasswordHash(
      String(args.account.secret),
      typeof res.account.secret === 'string' ? res.account.secret : undefined,
    );
    if (!ok) throw new Error('InvalidSecret');
    if (res.rlKey) {
      await ctx.runMutation(anyApi.auth.store, {
        args: { type: 'clearRateLimit', rlKey: res.rlKey },
      });
    }
  }
  return { account: res.account, user: res.user };
}

export async function modifyAccountCredentials(
  ctx: GenericActionCtx<any>,
  args: {
    provider: string;
    account: { id: string; secret: string };
  },
): Promise<void> {
  const providerAccountId = normalizeAccountIdentifier(
    args.provider,
    args.account.id,
  );
  const hashed = await hashPassword(args.account.secret);
  await ctx.runMutation(anyApi.auth.store, {
    args: {
      type: 'modifyAccountCredentials',
      provider: args.provider,
      providerAccountId,
      hashedSecret: hashed,
    },
  });
}

export async function invalidateSessions(
  ctx: GenericActionCtx<any>,
  args: {
    userId: GenericId<'users'>;
    except?: GenericId<'authSessions'>[];
  },
): Promise<void> {
  await ctx.runMutation(anyApi.auth.store, {
    args: {
      type: 'invalidateSessions',
      userId: args.userId,
      except: args.except ?? [],
    },
  });
}

// ---------------------------------------------------------------------------
// Main `backendAuth` Factory
// ---------------------------------------------------------------------------

export interface BackendAuthConfig {
  providers: AnyAuthProvider[];
  jwt?: { durationMs?: number };
  session?: { totalDurationMs?: number; inactiveDurationMs?: number };
  callbacks?: {
    createOrUpdateUser?: (
      ctx: GenericMutationCtx<any>,
      args: {
        existingUserId: GenericId<'users'> | null;
        type: 'oauth' | 'credentials' | 'email' | 'phone' | 'verification';
        provider: { id: string };
        profile: Record<string, unknown>;
        shouldLink?: boolean;
      },
    ) => Promise<GenericId<'users'>>;
  };
}

function sanitizeRedirectTarget(rawRedirectTo: string | undefined): string {
  const base = (
    process.env.SITE_URL ||
    process.env.APP_URL ||
    process.env.BACKEND_SITE_URL ||
    'http://127.0.0.1:6310'
  ).replace(/\/+$/, '');
  if (!rawRedirectTo) return `${base}/`;
  if (rawRedirectTo.startsWith('/')) return `${base}${rawRedirectTo}`;
  try {
    const parsed = new URL(rawRedirectTo);
    const baseOrigin = new URL(base).origin;
    if (parsed.origin === baseOrigin) return parsed.toString();
  } catch {
    // Fallback to base
  }
  return `${base}/`;
}

export function backendAuth(config: BackendAuthConfig) {
  const jwtDurationMs = config.jwt?.durationMs ?? DEFAULT_JWT_DURATION_MS;
  const sessionTotalMs = config.session?.totalDurationMs ?? DEFAULT_SESSION_TOTAL_MS;
  const sessionInactiveMs =
    config.session?.inactiveDurationMs ?? DEFAULT_SESSION_INACTIVE_MS;

  const providerMap = new Map<string, Exclude<AnyAuthProvider, (...args: any[]) => any>>();
  for (const rawP of config.providers) {
    const p = typeof rawP === 'function' ? rawP() : rawP;
    providerMap.set(p.id, p);
  }

  async function resolveUserAndSession(
    ctx: Pick<GenericQueryCtx<any>, 'auth'> & { db?: GenericQueryCtx<any>['db'] },
  ): Promise<{
    userId: GenericId<'users'>;
    sessionId: GenericId<'authSessions'>;
  } | null> {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity?.subject) return null;
    const [rawUid, rawSid] = identity.subject.split('|');
    if (!rawUid) return null;
    // Enforce live `authSessions` existence whenever `rawSid` is a real session document ID
    // (synthetic unit-test subjects such as `"userAna|session"` continue to work for handler unit tests).
    if (rawSid && ctx.db) {
      const normSid = normalizeIdForTable('authSessions', rawSid);
      if (normSid) {
        const sess = (await ctx.db.get(normSid)) as {
          userId?: string;
          expirationTime?: number;
        } | null;
        if (
          !sess ||
          (sess.userId && sess.userId !== rawUid) ||
          (typeof sess.expirationTime === 'number' &&
            sess.expirationTime <= Date.now())
        ) {
          return null;
        }
      }
    }
    return {
      userId: rawUid as GenericId<'users'>,
      sessionId: (rawSid ?? '') as GenericId<'authSessions'>,
    };
  }

  const auth = {
    async getUserId(
      ctx: Pick<GenericQueryCtx<any>, 'auth'>,
    ): Promise<GenericId<'users'> | null> {
      const pair = await resolveUserAndSession(ctx);
      return pair ? pair.userId : null;
    },

    async getSessionId(
      ctx: Pick<GenericQueryCtx<any>, 'auth'>,
    ): Promise<GenericId<'authSessions'> | null> {
      const pair = await resolveUserAndSession(ctx);
      return pair ? pair.sessionId : null;
    },

    addHttpRoutes(http: HttpRouter): void {
      http.route({
        path: '/.well-known/openid-configuration',
        method: 'GET',
        handler: httpActionGeneric(async () => {
          const iss = resolveIssuer();
          return new Response(
            JSON.stringify({
              issuer: iss,
              jwks_uri: `${iss}/.well-known/jwks.json`,
              id_token_signing_alg_values_supported: ['RS256'],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            },
          );
        }),
      });

      http.route({
        path: '/.well-known/jwks.json',
        method: 'GET',
        handler: httpActionGeneric(async () => {
          const { jwksJson } = ensureJwtKeys();
          return new Response(jwksJson, {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }),
      });

      http.route({
        pathPrefix: '/api/auth/callback/',
        method: 'GET',
        handler: httpActionGeneric(async (ctx, req) => {
          const url = new URL(req.url);
          const providerId = url.pathname
            .slice('/api/auth/callback/'.length)
            .replace(/\/+$/, '');
          const provider = providerMap.get(providerId);
          if (!provider || provider.kind !== 'oauth') {
            return new Response('Unknown OAuth provider', { status: 404 });
          }

          const code = url.searchParams.get('code');
          const state = url.searchParams.get('state');
          if (!code || !state) {
            return new Response('Missing OAuth code or state', { status: 400 });
          }

          const verifier = (await ctx.runMutation(anyApi.auth.store, {
            args: { type: 'consumeOAuthState', state, provider: providerId },
          })) as { codeVerifier: string; redirectTo?: string } | null;

          if (!verifier) {
            return new Response('Invalid or expired OAuth state', { status: 400 });
          }

          const { clientId, clientSecret } = provider.getClientCredentials();
          const callbackUri = `${resolveIssuer()}/api/auth/callback/${providerId}`;

          let providerAccountId: string;
          let profile: Record<string, unknown>;

          if (provider.id === 'github') {
            const tokenRes = await fetch(
              'https://github.com/login/oauth/access_token',
              {
                method: 'POST',
                headers: {
                  Accept: 'application/json',
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                  client_id: clientId,
                  client_secret: clientSecret,
                  code,
                  redirect_uri: callbackUri,
                  code_verifier: verifier.codeVerifier,
                }),
              },
            );
            const tokenJson = (await tokenRes.json()) as {
              access_token?: string;
              error?: string;
            };
            if (!tokenJson.access_token) {
              return new Response('GitHub OAuth token exchange failed', {
                status: 400,
              });
            }
            const ghHeaders = {
              Authorization: `Bearer ${tokenJson.access_token}`,
              Accept: 'application/vnd.github+json',
              'User-Agent': 'Statecraft',
            };
            const userRes = await fetch('https://api.github.com/user', {
              headers: ghHeaders,
            });
            if (!userRes.ok) {
              return new Response('Failed to fetch GitHub user profile', {
                status: 502,
              });
            }
            const ghUser = (await userRes.json()) as {
              id: number;
              login?: string;
              name?: string | null;
              email?: string | null;
              avatar_url?: string | null;
            };
            let email = ghUser.email ?? undefined;
            if (!email) {
              const emailsRes = await fetch(
                'https://api.github.com/user/emails',
                { headers: ghHeaders },
              );
              if (emailsRes.ok) {
                const emails = (await emailsRes.json()) as Array<{
                  email: string;
                  primary: boolean;
                  verified: boolean;
                }>;
                const primaryVerified =
                  emails.find((e) => e.primary && e.verified) ??
                  emails.find((e) => e.verified);
                if (primaryVerified) email = primaryVerified.email;
              }
            }
            // Numeric GitHub ID string required by `backend/githubApp.ts:204` webhook lookup!
            providerAccountId = String(ghUser.id);
            profile = {
              ...(email ? { email, emailVerified: true } : {}),
              ...(ghUser.name || ghUser.login
                ? { name: ghUser.name ?? ghUser.login }
                : {}),
              ...(ghUser.avatar_url ? { image: ghUser.avatar_url } : {}),
            };
          } else {
            // Google OAuth 2.0
            const tokenRes = await fetch(
              'https://oauth2.googleapis.com/token',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: new URLSearchParams({
                  client_id: clientId,
                  client_secret: clientSecret,
                  code,
                  grant_type: 'authorization_code',
                  redirect_uri: callbackUri,
                  code_verifier: verifier.codeVerifier,
                }),
              },
            );
            const tokenJson = (await tokenRes.json()) as {
              access_token?: string;
            };
            if (!tokenJson.access_token) {
              return new Response('Google OAuth token exchange failed', {
                status: 400,
              });
            }
            const userRes = await fetch(
              'https://openidconnect.googleapis.com/v1/userinfo',
              {
                headers: { Authorization: `Bearer ${tokenJson.access_token}` },
              },
            );
            if (!userRes.ok) {
              return new Response('Failed to fetch Google user profile', {
                status: 502,
              });
            }
            const gUser = (await userRes.json()) as {
              sub: string;
              email?: string;
              email_verified?: boolean;
              name?: string;
              picture?: string;
            };
            providerAccountId = String(gUser.sub);
            profile = {
              ...(gUser.email ? { email: gUser.email } : {}),
              emailVerified: gUser.email_verified === true,
              ...(gUser.name ? { name: gUser.name } : {}),
              ...(gUser.picture ? { image: gUser.picture } : {}),
            };
          }

          const exchangeCode = (await ctx.runMutation(anyApi.auth.store, {
            args: {
              type: 'completeOAuthCallback',
              provider: providerId,
              providerAccountId,
              profile,
            },
          })) as string;

          const target = new URL(sanitizeRedirectTarget(verifier.redirectTo));
          target.searchParams.set('code', exchangeCode);
          return new Response(null, {
            status: 302,
            headers: { Location: target.toString() },
          });
        }),
      });
    },
  };

  // Helper to create or update user via configured callback or default fallback.
  async function invokeCreateOrUpdateUser(
    ctx: GenericMutationCtx<any>,
    params: {
      existingUserId: GenericId<'users'> | null;
      type: 'oauth' | 'credentials' | 'email';
      providerId: string;
      profile: Record<string, unknown>;
    },
  ): Promise<GenericId<'users'>> {
    if (config.callbacks?.createOrUpdateUser) {
      return config.callbacks.createOrUpdateUser(ctx, {
        existingUserId: params.existingUserId,
        type: params.type,
        provider: { id: params.providerId },
        profile: params.profile,
      });
    }
    if (params.existingUserId) return params.existingUserId;
    return ctx.db.insert('users', {
      ...(typeof params.profile.email === 'string'
        ? { email: params.profile.email }
        : {}),
      ...(typeof params.profile.name === 'string'
        ? { name: params.profile.name }
        : {}),
      ...(typeof params.profile.image === 'string'
        ? { image: params.profile.image }
        : {}),
      ...(params.profile.emailVerified === true
        ? { emailVerificationTime: Date.now() }
        : {}),
    });
  }

  async function mintSessionAndTokens(
    ctx: GenericMutationCtx<any>,
    userId: GenericId<'users'>,
  ): Promise<{ token: string; refreshToken: string; sessionId: GenericId<'authSessions'> }> {
    const now = Date.now();
    const sessionId = await ctx.db.insert('authSessions', {
      userId,
      expirationTime: now + sessionTotalMs,
      lastActiveTime: now,
    });
    const rawSecret = crypto.randomBytes(32).toString('base64url');
    const rtId = await ctx.db.insert('authRefreshTokens', {
      sessionId,
      expirationTime: now + sessionInactiveMs,
      tokenHash: sha256Hex(rawSecret),
    });
    const refreshToken = `${rtId}|${rawSecret}`;
    const token = signSessionJwt(userId, sessionId, jwtDurationMs);
    return { token, refreshToken, sessionId };
  }

  async function deleteSessionCascade(
    ctx: GenericMutationCtx<any>,
    sessionId: GenericId<'authSessions'>,
  ): Promise<void> {
    const rts = await ctx.db
      .query('authRefreshTokens')
      .withIndex('sessionId', (q) => q.eq('sessionId', sessionId))
      .collect();
    for (const rt of rts) await ctx.db.delete(rt._id);
    const sess = await ctx.db.get(sessionId);
    if (sess) await ctx.db.delete(sessionId);
  }

  async function checkAndConsumePasswordRateLimit(
    ctx: GenericMutationCtx<any>,
    identifier: string,
  ): Promise<void> {
    const now = Date.now();
    const row = await ctx.db
      .query('authRateLimits')
      .withIndex('identifier', (q) => q.eq('identifier', identifier))
      .unique();
    if (!row) {
      await ctx.db.insert('authRateLimits', {
        identifier,
        lastAttemptTime: now,
        attemptsLeft: PASSWORD_RATE_LIMIT_MAX - 1,
      });
      return;
    }
    const elapsed = Math.max(0, now - row.lastAttemptTime);
    const regained = Math.floor(
      (elapsed / PASSWORD_RATE_LIMIT_WINDOW_MS) * PASSWORD_RATE_LIMIT_MAX,
    );
    const available = Math.min(
      PASSWORD_RATE_LIMIT_MAX,
      row.attemptsLeft + regained,
    );
    if (available <= 0) {
      throw new Error('TooManyFailedAttempts');
    }
    await ctx.db.patch(row._id, {
      lastAttemptTime: now,
      attemptsLeft: available - 1,
    });
  }

  async function clearPasswordRateLimit(
    ctx: GenericMutationCtx<any>,
    identifier: string,
  ): Promise<void> {
    const row = await ctx.db
      .query('authRateLimits')
      .withIndex('identifier', (q) => q.eq('identifier', identifier))
      .unique();
    if (row) await ctx.db.delete(row._id);
  }

  // Internal state store mutation handling all transactional auth operations.
  const store = internalMutationGeneric({
    args: { args: v.any() },
    handler: async (ctx, { args }): Promise<any> => {
      const op = args as Record<string, any>;
      switch (op.type) {
        case 'createSessionForUser': {
          const { token, refreshToken } = await mintSessionAndTokens(
            ctx,
            op.userId,
          );
          return { tokens: { token, refreshToken } };
        }

        case 'refreshSession': {
          const rawRt = String(op.refreshToken ?? '');
          const pipeIdx = rawRt.indexOf('|');
          if (pipeIdx <= 0) return { tokens: null };
          const rawRtId = rawRt.slice(0, pipeIdx);
          const rawSecret = rawRt.slice(pipeIdx + 1);
          const rtId = normalizeIdForTable('authRefreshTokens', rawRtId);
          if (!rtId || !rawSecret) return { tokens: null };

          const rtRow = await ctx.db.get(rtId);
          if (!rtRow) return { tokens: null };

          const session = await ctx.db.get(rtRow.sessionId);
          if (!session) {
            await ctx.db.delete(rtRow._id);
            return { tokens: null };
          }

          const now = Date.now();
          if (
            !rtRow.tokenHash ||
            !constantTimeStrEq(rtRow.tokenHash, sha256Hex(rawSecret)) ||
            now >= session.expirationTime ||
            now >= rtRow.expirationTime
          ) {
            await deleteSessionCascade(ctx, session._id);
            return { tokens: null };
          }

          // Already rotated. Send the same replacement to a caller that raced
          // another one, or that lost the reply: then nobody has used the
          // replacement yet. Any other replay ends the session, because the
          // token may have been stolen.
          if (rtRow.firstUsedTime !== undefined) {
            const replacementId = normalizeIdForTable(
              'authRefreshTokens',
              String(rtRow.replacementToken ?? '').split('|')[0],
            );
            const replacement = replacementId && (await ctx.db.get(replacementId));
            if (
              typeof rtRow.replacementToken === 'string' &&
              (now - rtRow.firstUsedTime <= REFRESH_REUSE_GRACE_MS ||
                (replacement && replacement.firstUsedTime === undefined))
            ) {
              const token = signSessionJwt(
                session.userId,
                session._id,
                jwtDurationMs,
              );
              return {
                tokens: { token, refreshToken: rtRow.replacementToken },
              };
            }
            await deleteSessionCascade(ctx, session._id);
            return { tokens: null };
          }

          const newSecret = crypto.randomBytes(32).toString('base64url');
          const newRtId = await ctx.db.insert('authRefreshTokens', {
            sessionId: session._id,
            expirationTime: Math.min(
              session.expirationTime,
              now + sessionInactiveMs,
            ),
            parentRefreshTokenId: rtRow._id,
            tokenHash: sha256Hex(newSecret),
          });
          const replacementToken = `${newRtId}|${newSecret}`;

          await ctx.db.patch(rtRow._id, {
            firstUsedTime: now,
            replacementToken,
          });
          // Intentionally omit patching `authSessions.lastActiveTime` here:
          // `lastActiveTime` is never read, and patching `authSessions` adds
          // `authSessions:<sid>` to `writeSet.docs`, invalidating every active
          // WebSocket subscription for this user on every token refresh.

          const token = signSessionJwt(
            session.userId,
            session._id,
            jwtDurationMs,
          );
          return { tokens: { token, refreshToken: replacementToken } };
        }

        case 'signOutSession': {
          const sid = normalizeIdForTable(
            'authSessions',
            String(op.sessionId ?? ''),
          );
          if (sid) await deleteSessionCascade(ctx, sid);
          return null;
        }

        case 'passwordSignUp': {
          const email = String(op.email ?? '').trim().toLowerCase();
          if (!email) throw new Error('Email is required');
          const existing = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q.eq('provider', op.providerId).eq('providerAccountId', email),
            )
            .unique();
          if (existing) {
            throw new Error(`Account ${email} already exists`);
          }
          const userId = await invokeCreateOrUpdateUser(ctx, {
            existingUserId: null,
            type: 'credentials',
            providerId: op.providerId,
            profile: { ...(op.profile ?? {}), email },
          });
          const accountId = await ctx.db.insert('authAccounts', {
            userId,
            provider: op.providerId,
            providerAccountId: email,
            secret: op.hashedSecret,
          });
          if (op.requireVerify) {
            await ctx.db.insert('authVerificationCodes', {
              accountId,
              provider: op.verifyProviderId,
              code: sha256Hex(op.verifyCode),
              expirationTime: Date.now() + op.verifyMaxAgeSec * 1000,
              emailVerified: email,
            });
            return { verificationRequired: true, tokens: null };
          }
          const { token, refreshToken } = await mintSessionAndTokens(ctx, userId);
          return { verificationRequired: false, tokens: { token, refreshToken } };
        }

        case 'passwordSignInLookup': {
          const email = String(op.email ?? '').trim().toLowerCase();
          const rlKey = `pwd:${email}`;
          await checkAndConsumePasswordRateLimit(ctx, rlKey);
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q.eq('provider', op.providerId).eq('providerAccountId', email),
            )
            .unique();
          return { account: account ?? null, rlKey };
        }

        case 'passwordSignInComplete': {
          const email = String(op.email ?? '').trim().toLowerCase();
          await clearPasswordRateLimit(ctx, op.rlKey);
          const account = await ctx.db.get(
            op.accountId as GenericId<'authAccounts'>,
          );
          if (!account) throw new Error('InvalidAccountId');
          if (
            op.requireVerify &&
            String(account.emailVerified ?? '').toLowerCase() !== email
          ) {
            // Replace previous verification codes for this account
            const old = await ctx.db
              .query('authVerificationCodes')
              .withIndex('accountId', (q) => q.eq('accountId', account._id))
              .collect();
            for (const c of old) await ctx.db.delete(c._id);
            await ctx.db.insert('authVerificationCodes', {
              accountId: account._id,
              provider: op.verifyProviderId,
              code: sha256Hex(op.verifyCode),
              expirationTime: Date.now() + op.verifyMaxAgeSec * 1000,
              emailVerified: email,
            });
            return { verificationRequired: true, tokens: null };
          }
          const { token, refreshToken } = await mintSessionAndTokens(
            ctx,
            account.userId,
          );
          return { verificationRequired: false, tokens: { token, refreshToken } };
        }

        case 'passwordVerifyEmailCode': {
          const email = String(op.email ?? '').trim().toLowerCase();
          const rlKey = `verify:${email}`;
          await checkAndConsumePasswordRateLimit(ctx, rlKey);
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q.eq('provider', op.providerId).eq('providerAccountId', email),
            )
            .unique();
          if (!account) throw new Error('InvalidAccountId');

          const codes = await ctx.db
            .query('authVerificationCodes')
            .withIndex('accountId', (q) => q.eq('accountId', account._id))
            .collect();
          const codeHash = sha256Hex(String(op.code ?? '').trim());
          const now = Date.now();
          const matched = codes.find(
            (c) =>
              c.provider === op.verifyProviderId &&
              c.expirationTime > now &&
              constantTimeStrEq(c.code, codeHash),
          );
          if (!matched) {
            throw new Error('InvalidSecret');
          }
          for (const c of codes) await ctx.db.delete(c._id);
          await clearPasswordRateLimit(ctx, rlKey);
          await ctx.db.patch(account._id, { emailVerified: email });

          const userId = await invokeCreateOrUpdateUser(ctx, {
            existingUserId: account.userId,
            type: 'email',
            providerId: op.providerId,
            profile: { email, emailVerified: true },
          });
          if (userId !== account.userId) {
            // Re-point account if callback linked onto an existing verified user row
            await ctx.db.patch(account._id, { userId });
          }
          const { token, refreshToken } = await mintSessionAndTokens(ctx, userId);
          return { tokens: { token, refreshToken } };
        }

        case 'passwordIssueResetCode': {
          const email = String(op.email ?? '').trim().toLowerCase();
          const rlKey = `reset-req:${email}`;
          await checkAndConsumePasswordRateLimit(ctx, rlKey);
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q.eq('provider', op.providerId).eq('providerAccountId', email),
            )
            .unique();
          if (!account) throw new Error('InvalidAccountId');

          const old = await ctx.db
            .query('authVerificationCodes')
            .withIndex('accountId', (q) => q.eq('accountId', account._id))
            .collect();
          for (const c of old) {
            if (c.provider === op.resetProviderId) await ctx.db.delete(c._id);
          }
          await ctx.db.insert('authVerificationCodes', {
            accountId: account._id,
            provider: op.resetProviderId,
            code: sha256Hex(op.resetCode),
            expirationTime: Date.now() + op.resetMaxAgeSec * 1000,
            emailVerified: email,
          });
          return { ok: true };
        }

        case 'passwordRedeemResetCode': {
          const email = String(op.email ?? '').trim().toLowerCase();
          const rlKey = `reset-verify:${email}`;
          await checkAndConsumePasswordRateLimit(ctx, rlKey);
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q.eq('provider', op.providerId).eq('providerAccountId', email),
            )
            .unique();
          if (!account) throw new Error('InvalidAccountId');

          const codes = await ctx.db
            .query('authVerificationCodes')
            .withIndex('accountId', (q) => q.eq('accountId', account._id))
            .collect();
          const codeHash = sha256Hex(String(op.code ?? '').trim());
          const now = Date.now();
          const matched = codes.find(
            (c) =>
              c.provider === op.resetProviderId &&
              c.expirationTime > now &&
              constantTimeStrEq(c.code, codeHash),
          );
          if (!matched) throw new Error('InvalidSecret');

          for (const c of codes) await ctx.db.delete(c._id);
          await clearPasswordRateLimit(ctx, rlKey);

          await ctx.db.patch(account._id, {
            secret: op.hashedSecret,
            emailVerified: email,
          });

          // Invalidate prior sessions on password reset
          const sessions = await ctx.db
            .query('authSessions')
            .withIndex('userId', (q) => q.eq('userId', account.userId))
            .collect();
          for (const s of sessions) await deleteSessionCascade(ctx, s._id);

          const userId = await invokeCreateOrUpdateUser(ctx, {
            existingUserId: account.userId,
            type: 'email',
            providerId: op.providerId,
            profile: { email, emailVerified: true },
          });
          const { token, refreshToken } = await mintSessionAndTokens(ctx, userId);
          return { tokens: { token, refreshToken } };
        }

        case 'retrieveAccount': {
          const normalizedId = normalizeAccountIdentifier(
            String(op.provider ?? ''),
            String(op.providerAccountId ?? ''),
          );
          let rlKey: string | undefined;
          if (op.consumeRateLimit) {
            rlKey = `retrieve:${String(op.provider)}:${normalizedId}`;
            await checkAndConsumePasswordRateLimit(ctx, rlKey);
          }
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q
                .eq('provider', op.provider)
                .eq('providerAccountId', normalizedId),
            )
            .unique();
          if (!account) return { account: null, user: null, rlKey };
          const user = await ctx.db.get(account.userId);
          if (!user) return { account: null, user: null, rlKey };
          return { account, user, rlKey };
        }

        case 'clearRateLimit': {
          if (typeof op.rlKey === 'string' && op.rlKey) {
            await clearPasswordRateLimit(ctx, op.rlKey);
          }
          return null;
        }

        case 'modifyAccountCredentials': {
          const normalizedId = normalizeAccountIdentifier(
            String(op.provider ?? ''),
            String(op.providerAccountId ?? ''),
          );
          const account = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q
                .eq('provider', op.provider)
                .eq('providerAccountId', normalizedId),
            )
            .unique();
          if (!account) throw new Error('InvalidAccountId');
          await ctx.db.patch(account._id, { secret: op.hashedSecret });
          return null;
        }

        case 'invalidateSessions': {
          const exceptSet = new Set<string>(op.except ?? []);
          const sessions = await ctx.db
            .query('authSessions')
            .withIndex('userId', (q) => q.eq('userId', op.userId))
            .collect();
          for (const s of sessions) {
            if (exceptSet.has(s._id)) continue;
            await deleteSessionCascade(ctx, s._id);
          }
          return null;
        }

        case 'startOAuth': {
          await ctx.db.insert('authVerifiers', {
            signature: `oauth:${op.state}`,
            provider: op.provider,
            codeVerifier: op.codeVerifier,
            redirectTo: op.redirectTo,
            expirationTime: Date.now() + 10 * 60 * 1000,
          });
          return null;
        }

        case 'consumeOAuthState': {
          const row = await ctx.db
            .query('authVerifiers')
            .withIndex('signature', (q) => q.eq('signature', `oauth:${op.state}`))
            .unique();
          if (!row) return null;
          await ctx.db.delete(row._id);
          if (
            row.provider !== op.provider ||
            !row.codeVerifier ||
            (row.expirationTime !== undefined && row.expirationTime < Date.now())
          ) {
            return null;
          }
          return {
            codeVerifier: row.codeVerifier,
            redirectTo: row.redirectTo,
          };
        }

        case 'completeOAuthCallback': {
          const existingAccount = await ctx.db
            .query('authAccounts')
            .withIndex('providerAndAccountId', (q) =>
              q
                .eq('provider', op.provider)
                .eq('providerAccountId', op.providerAccountId),
            )
            .unique();

          const userId = await invokeCreateOrUpdateUser(ctx, {
            existingUserId: existingAccount ? existingAccount.userId : null,
            type: 'oauth',
            providerId: op.provider,
            profile: op.profile,
          });

          if (!existingAccount) {
            await ctx.db.insert('authAccounts', {
              userId,
              provider: op.provider,
              providerAccountId: op.providerAccountId,
              ...(typeof op.profile.email === 'string' &&
              op.profile.emailVerified === true
                ? { emailVerified: op.profile.email }
                : {}),
            });
          } else if (existingAccount.userId !== userId) {
            await ctx.db.patch(existingAccount._id, { userId });
          }

          const now = Date.now();
          const sessionId = await ctx.db.insert('authSessions', {
            userId,
            expirationTime: now + sessionTotalMs,
            lastActiveTime: now,
          });
          const exchangeCode = crypto.randomBytes(32).toString('base64url');
          await ctx.db.insert('authVerifiers', {
            sessionId,
            signature: `code:${sha256Hex(exchangeCode)}`,
            expirationTime: now + 5 * 60 * 1000,
          });
          return exchangeCode;
        }

        case 'redeemExchangeCode': {
          const sig = `code:${sha256Hex(String(op.code ?? ''))}`;
          const row = await ctx.db
            .query('authVerifiers')
            .withIndex('signature', (q) => q.eq('signature', sig))
            .unique();
          if (!row) throw new Error('Invalid code');
          await ctx.db.delete(row._id);
          if (
            !row.sessionId ||
            (row.expirationTime !== undefined && row.expirationTime < Date.now())
          ) {
            throw new Error('Invalid code');
          }
          const session = await ctx.db.get(row.sessionId);
          if (!session) throw new Error('Invalid code');

          const rawSecret = crypto.randomBytes(32).toString('base64url');
          const rtId = await ctx.db.insert('authRefreshTokens', {
            sessionId: session._id,
            expirationTime: Date.now() + sessionInactiveMs,
            tokenHash: sha256Hex(rawSecret),
          });
          const refreshToken = `${rtId}|${rawSecret}`;
          const token = signSessionJwt(
            session.userId,
            session._id,
            jwtDurationMs,
          );
          return { tokens: { token, refreshToken } };
        }

        default:
          throw new Error(`Unknown auth store operation: ${String(op.type)}`);
      }
    },
  });

  // Public `auth:signIn` action — wire-compatible with Rust CLI/daemon, extension, and React UI.
  const signIn = actionGeneric({
    args: {
      provider: v.optional(v.string()),
      params: v.optional(v.any()),
      refreshToken: v.optional(v.string()),
      verifier: v.optional(v.string()),
      calledBy: v.optional(v.string()),
    },
    handler: async (ctx, args): Promise<any> => {
      // 1. Refresh-token rotation
      if (typeof args.refreshToken === 'string') {
        return ctx.runMutation(anyApi.auth.store, {
          args: { type: 'refreshSession', refreshToken: args.refreshToken },
        });
      }

      const params = (args.params ?? {}) as Record<string, unknown>;

      // 2. OAuth redirect exchange (`?code=...`)
      if (!args.provider && typeof params.code === 'string') {
        return ctx.runMutation(anyApi.auth.store, {
          args: { type: 'redeemExchangeCode', code: params.code },
        });
      }

      const providerId = args.provider;
      if (!providerId) {
        throw new Error('Missing sign-in provider');
      }
      const provider = providerMap.get(providerId);
      if (!provider) {
        throw new Error(`Auth provider "${providerId}" is not configured`);
      }

      // 3. Custom credentials providers (`desktop-ticket`, `local-user`)
      if (provider.kind === 'credentials') {
        const authorized = await provider.authorize(params, ctx);
        if (!authorized?.userId) {
          throw new Error('InvalidSecret');
        }
        return ctx.runMutation(anyApi.auth.store, {
          args: { type: 'createSessionForUser', userId: authorized.userId },
        });
      }

      // 4. OAuth start (`github`, `google`)
      if (provider.kind === 'oauth') {
        const { clientId } = provider.getClientCredentials();
        if (!clientId) {
          throw new Error(`OAuth client ID not configured for "${provider.id}"`);
        }
        const state = crypto.randomBytes(24).toString('base64url');
        const codeVerifier = crypto.randomBytes(32).toString('base64url');
        const codeChallenge = sha256Base64Url(codeVerifier);
        const redirectTo =
          typeof params.redirectTo === 'string' ? params.redirectTo : undefined;

        await ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'startOAuth',
            provider: provider.id,
            state,
            codeVerifier,
            redirectTo,
          },
        });

        const callbackUri = `${resolveIssuer()}/api/auth/callback/${provider.id}`;
        const authUrl = new URL(
          provider.id === 'github'
            ? 'https://github.com/login/oauth/authorize'
            : 'https://accounts.google.com/o/oauth2/v2/auth',
        );
        authUrl.searchParams.set('client_id', clientId);
        authUrl.searchParams.set('redirect_uri', callbackUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', provider.scope);
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('code_challenge', codeChallenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        return { redirect: authUrl.toString(), verifier: state };
      }

      // 5. Password provider (`signIn`, `signUp`, `email-verification`, `reset`, `reset-verification`)
      const flow = typeof params.flow === 'string' ? params.flow : 'signIn';
      const rawProfile = provider.profile(params);
      const email = String(rawProfile.email ?? '').trim().toLowerCase();
      if (!email) throw new Error('Email is required');
      const profile = { ...rawProfile, email };

      if (flow === 'signUp') {
        const password = String(params.password ?? '');
        if (password.length < 8) {
          throw new Error('Password must be at least 8 characters');
        }
        const hashedSecret = await hashPassword(password);
        const verifyCfg = provider.verify;
        const verifyCode = verifyCfg
          ? await verifyCfg.generateVerificationToken()
          : undefined;

        const out = (await ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordSignUp',
            providerId: provider.id,
            email,
            profile,
            hashedSecret,
            requireVerify: Boolean(verifyCfg),
            verifyProviderId: verifyCfg?.id,
            verifyCode,
            verifyMaxAgeSec: verifyCfg?.maxAge,
          },
        })) as { verificationRequired: boolean; tokens: unknown };

        if (out.verificationRequired && verifyCfg && verifyCode) {
          await verifyCfg.sendVerificationRequest(
            { identifier: email, token: verifyCode },
            ctx,
          );
          return { signingIn: false, tokens: null };
        }
        return { tokens: out.tokens };
      }

      if (flow === 'signIn') {
        const password = String(params.password ?? '');
        const lookup = (await ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordSignInLookup',
            providerId: provider.id,
            email,
          },
        })) as {
          account: {
            _id: GenericId<'authAccounts'>;
            secret?: string;
            emailVerified?: string;
          } | null;
          rlKey: string;
        };

        if (!lookup.account) {
          // Run dummy async scrypt so missing-account responses match existing-account timing.
          await verifyPasswordHash(password, DUMMY_SCRYPT_HASH);
          throw new Error('InvalidAccountId');
        }

        const validPwd = await verifyPasswordHash(password, lookup.account.secret);
        if (!validPwd) {
          throw new Error('InvalidSecret');
        }

        const verifyCfg = provider.verify;
        const needsVerify =
          Boolean(verifyCfg) &&
          String(lookup.account.emailVerified ?? '').toLowerCase() !== email;
        const verifyCode =
          needsVerify && verifyCfg
            ? await verifyCfg.generateVerificationToken()
            : undefined;

        const out = (await ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordSignInComplete',
            accountId: lookup.account._id,
            rlKey: lookup.rlKey,
            email,
            requireVerify: needsVerify,
            verifyProviderId: verifyCfg?.id,
            verifyCode,
            verifyMaxAgeSec: verifyCfg?.maxAge,
          },
        })) as { verificationRequired: boolean; tokens: unknown };

        if (out.verificationRequired && verifyCfg && verifyCode) {
          await verifyCfg.sendVerificationRequest(
            { identifier: email, token: verifyCode },
            ctx,
          );
          return { signingIn: false, tokens: null };
        }
        return { tokens: out.tokens };
      }

      if (flow === 'email-verification') {
        if (!provider.verify) {
          throw new Error('Email verification is not enabled');
        }
        return ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordVerifyEmailCode',
            providerId: provider.id,
            verifyProviderId: provider.verify.id,
            email,
            code: String(params.code ?? ''),
          },
        });
      }

      if (flow === 'reset') {
        if (!provider.reset) {
          throw new Error('Password reset by email is not configured');
        }
        const resetCode = await provider.reset.generateVerificationToken();
        await ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordIssueResetCode',
            providerId: provider.id,
            resetProviderId: provider.reset.id,
            email,
            resetCode,
            resetMaxAgeSec: provider.reset.maxAge,
          },
        });
        await provider.reset.sendVerificationRequest(
          { identifier: email, token: resetCode },
          ctx,
        );
        return { signingIn: false, tokens: null };
      }

      if (flow === 'reset-verification') {
        if (!provider.reset) {
          throw new Error('Password reset by email is not configured');
        }
        const newPassword = String(params.newPassword ?? '');
        if (newPassword.length < 8) {
          throw new Error('Password must be at least 8 characters');
        }
        const hashedSecret = await hashPassword(newPassword);
        return ctx.runMutation(anyApi.auth.store, {
          args: {
            type: 'passwordRedeemResetCode',
            providerId: provider.id,
            resetProviderId: provider.reset.id,
            email,
            code: String(params.code ?? ''),
            hashedSecret,
          },
        });
      }

      throw new Error(`Unsupported password flow: "${flow}"`);
    },
  });

  const signOut = actionGeneric({
    args: {},
    handler: async (ctx): Promise<null> => {
      const sid = await auth.getSessionId(ctx);
      if (sid) {
        await ctx.runMutation(anyApi.auth.store, {
          args: { type: 'signOutSession', sessionId: sid },
        });
      }
      return null;
    },
  });

  const isAuthenticated = queryGeneric({
    args: {},
    handler: async (ctx): Promise<boolean> => {
      return (await auth.getUserId(ctx)) !== null;
    },
  });

  return {
    auth,
    signIn,
    signOut,
    store,
    isAuthenticated,
  };
}
