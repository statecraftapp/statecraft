import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BackendCredentials,
  Email,
  GitHub,
  Password,
  authTables,
  backendAuth,
  invalidateSessions,
  modifyAccountCredentials,
  retrieveAccount,
  verifyBearerJwt,
} from '../index.js';
import {
  actionGeneric,
  defineSchema,
  httpRouter,
  mutationGeneric,
  queryGeneric,
} from '../../runtime/server.js';
import { v } from '../../runtime/values.js';
import { StatecraftSqliteEngine } from '../../runtime/sqliteEngine.js';

test('auth engine covers password + OTP verify/reset, credentials, 3-part RS256 JWT exp, 10s refresh grace, and HTTP-200 {tokens:null} dead sessions', async () => {
  const sentCodes: Array<{ to: string; code: string; kind: string }> = [];

  const VerifyEmail = Email({
    id: 'email-verification',
    maxAge: 900,
    async sendVerificationRequest({ identifier, token }) {
      sentCodes.push({ to: identifier, code: token, kind: 'verify' });
    },
  });

  const ResetEmail = Email({
    id: 'password-reset',
    maxAge: 900,
    async sendVerificationRequest({ identifier, token }) {
      sentCodes.push({ to: identifier, code: token, kind: 'reset' });
    },
  });

  const LocalUser = BackendCredentials({
    id: 'local-user',
    authorize: async (creds, ctx) => {
      if (creds.secret !== 'local-secret-123') throw new Error('Bad secret');
      const uid = await ctx.runMutation('users:ensureLocal' as any, {});
      return { userId: uid };
    },
  });

  const authInstance = backendAuth({
    providers: [
      Password({
        profile: (params) => ({
          email: String(params.email),
          ...(typeof params.name === 'string' ? { name: params.name } : {}),
        }),
        verify: VerifyEmail,
        reset: ResetEmail,
      }),
      LocalUser,
      GitHub({ clientId: 'gh-client', clientSecret: 'gh-secret' }),
    ],
  });

  const router = httpRouter();
  authInstance.auth.addHttpRoutes(router);

  const engine = new StatecraftSqliteEngine({
    schema: defineSchema({ ...authTables }),
    httpRouter: router,
    resolveAuthIdentity: verifyBearerJwt,
    modules: {
      auth: {
        signIn: authInstance.signIn,
        signOut: authInstance.signOut,
        store: authInstance.store,
        isAuthenticated: authInstance.isAuthenticated,
      },
      users: {
        ensureLocal: mutationGeneric({
          args: {},
          handler: async (ctx) =>
            ctx.db.insert('users', { email: 'local@statecraft.local', name: 'Local' }),
        }),
        me: queryGeneric({
          args: {},
          handler: async (ctx) => {
            const uid = await authInstance.auth.getUserId(ctx);
            return uid ? ctx.db.get(uid) : null;
          },
        }),
        changePwd: actionGeneric({
          args: { email: v.string(), cur: v.string(), next: v.string() },
          handler: async (ctx, { email, cur, next }) => {
            const { user } = await retrieveAccount(ctx, {
              provider: 'password',
              account: { id: email, secret: cur },
            });
            await modifyAccountCredentials(ctx, {
              provider: 'password',
              account: { id: email, secret: next },
            });
            await invalidateSessions(ctx, { userId: user._id });
          },
        }),
      },
    },
  });

  try {
    // 1. Local-user credentials provider issues valid 3-part RS256 JWT with numeric `exp`
    const localRes = await engine.runAction<{
      tokens: { token: string; refreshToken: string };
    }>('auth:signIn', {
      provider: 'local-user',
      params: { secret: 'local-secret-123' },
    });
    assert.ok(localRes.tokens?.token);
    const jwtParts = localRes.tokens.token.split('.');
    assert.equal(jwtParts.length, 3);
    const payload = JSON.parse(
      Buffer.from(jwtParts[1]!, 'base64url').toString('utf8'),
    );
    assert.equal(typeof payload.exp, 'number');
    assert.ok(payload.sub.includes('|'));

    const me = await engine.runQuery<any>(
      'users:me',
      {},
      { bearerToken: localRes.tokens.token },
    );
    assert.equal(me?.email, 'local@statecraft.local');

    // 2. Refresh-token rotation + 10s sibling-race grace window + signOut -> { tokens: null }
    const r1 = await engine.runAction<{
      tokens: { token: string; refreshToken: string } | null;
    }>('auth:signIn', { refreshToken: localRes.tokens.refreshToken });
    assert.ok(r1.tokens?.refreshToken);
    assert.notEqual(r1.tokens.refreshToken, localRes.tokens.refreshToken);

    // Concurrent sibling replaying the just-rotated token within 10s gets the new pair instead of destroying session!
    const rGrace = await engine.runAction<{
      tokens: { token: string; refreshToken: string } | null;
    }>('auth:signIn', { refreshToken: localRes.tokens.refreshToken });
    assert.equal(rGrace.tokens?.refreshToken, r1.tokens.refreshToken);

    // A client that lost the reply can try again later. An older token still ends the session.
    const lost = await engine.runAction<any>('auth:signIn', {
      provider: 'local-user',
      params: { secret: 'local-secret-123' },
    });
    const refresh = (refreshToken: string) =>
      engine.runAction<any>('auth:signIn', { refreshToken });
    const next = await refresh(lost.tokens.refreshToken);
    const clock = Date.now;
    try {
      Date.now = () => clock() + 60 * 60 * 1000;
      const again = await refresh(lost.tokens.refreshToken);
      assert.equal(again.tokens?.refreshToken, next.tokens.refreshToken);
      const last = await refresh(next.tokens.refreshToken);
      assert.ok(last.tokens);
      assert.deepEqual(await refresh(lost.tokens.refreshToken), { tokens: null });
      assert.deepEqual(await refresh(last.tokens.refreshToken), { tokens: null });
    } finally {
      Date.now = clock;
    }

    // Sign out destroys session; next refresh returns HTTP-200 `{ tokens: null }` (Rust `SessionGone` contract!)
    await engine.runAction('auth:signOut', {}, { bearerToken: r1.tokens.token });
    const afterSignOut = await engine.runAction<{ tokens: unknown }>(
      'auth:signIn',
      { refreshToken: r1.tokens.refreshToken },
    );
    assert.deepEqual(afterSignOut, { tokens: null });

    // 3. Password sign-up with email verification deferred -> OTP verify -> reset -> changePwd
    const signUpDeferred = await engine.runAction<any>('auth:signIn', {
      provider: 'password',
      params: {
        flow: 'signUp',
        email: 'alice@example.com',
        password: 'password123',
        name: 'Alice',
      },
    });
    assert.equal(signUpDeferred.signingIn, false);
    assert.equal(signUpDeferred.tokens, null);
    assert.equal(sentCodes.length, 1);
    assert.equal(sentCodes[0]!.kind, 'verify');

    // Wrong password throws `InvalidSecret`; unknown email throws `InvalidAccountId`
    await assert.rejects(
      engine.runAction('auth:signIn', {
        provider: 'password',
        params: {
          flow: 'signIn',
          email: 'nobody@example.com',
          password: 'password123',
        },
      }),
      /InvalidAccountId/,
    );
    await assert.rejects(
      engine.runAction('auth:signIn', {
        provider: 'password',
        params: {
          flow: 'signIn',
          email: 'alice@example.com',
          password: 'wrong-password',
        },
      }),
      /InvalidSecret/,
    );

    // Redeem email verification OTP
    const verifiedSession = await engine.runAction<any>('auth:signIn', {
      provider: 'password',
      params: {
        flow: 'email-verification',
        email: 'alice@example.com',
        code: sentCodes[0]!.code,
      },
    });
    assert.ok(verifiedSession.tokens?.token);

    // Change password + invalidateSessions
    await engine.runAction('users:changePwd', {
      email: 'alice@example.com',
      cur: 'password123',
      next: 'newpassword456',
    });
    const oldSessionRefresh = await engine.runAction<any>('auth:signIn', {
      refreshToken: verifiedSession.tokens.refreshToken,
    });
    assert.deepEqual(oldSessionRefresh, { tokens: null });

    // Password reset OTP flow
    await engine.runAction('auth:signIn', {
      provider: 'password',
      params: { flow: 'reset', email: 'alice@example.com' },
    });
    const resetMsg = sentCodes.find((c) => c.kind === 'reset');
    assert.ok(resetMsg);
    const afterReset = await engine.runAction<any>('auth:signIn', {
      provider: 'password',
      params: {
        flow: 'reset-verification',
        email: 'alice@example.com',
        code: resetMsg.code,
        newPassword: 'resetpassword789',
      },
    });
    assert.ok(afterReset.tokens?.token);

    // 4. OAuth start + JWKS HTTP route
    const oauthStart = await engine.runAction<{ redirect: string; verifier: string }>(
      'auth:signIn',
      { provider: 'github', params: { redirectTo: '/auth/desktop?state=1' } },
    );
    assert.ok(oauthStart.redirect.startsWith('https://github.com/login/oauth/authorize?'));
    const jwksRes = await engine.runHttpAction(
      new Request('http://localhost/.well-known/jwks.json'),
    );
    assert.equal(jwksRes?.status, 200);
    const jwksBody = (await jwksRes!.json()) as { keys: unknown[] };
    assert.equal(jwksBody.keys.length, 1);
  } finally {
    engine.close();
  }
});
