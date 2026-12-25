import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getFunctionName } from '../../../server/runtime/server';
import type { ActionCtx, QueryCtx } from '../../_generated/server';
import type { Id } from '../../_generated/dataModel';
import { findServerInstallationForOwner, resolveRepoCredential } from '../gitCredential';
import { checkGitHostTokenTransport } from '../ssrfGuard';
import { buildCloneUrl, canonicalCloneUrl } from '../repoCredential';

const ME = 'users:me' as Id<'users'>;
const ADMIN = 'users:admin' as Id<'users'>;

function install(userId: Id<'users'>, accountLogin: string, installationId: number, suspendedAt?: number) {
  return { _id: `inst:${installationId}`, userId, accountLogin, installationId, suspendedAt };
}

/**
 * A stand-in for a Backend action context. `queries` answers each internal
 * query by name, and every `runAction` call is recorded.
 */
function fakeActionCtx(queries: Record<string, unknown>) {
  const actions: Array<{ name: string; args: Record<string, unknown> }> = [];
  const ctx = {
    runQuery: async (ref: unknown) => queries[getFunctionName(ref as never)] ?? null,
    runAction: async (ref: unknown, args: Record<string, unknown>) => {
      const name = getFunctionName(ref as never);
      actions.push({ name, args });
      if (name === 'githubApp:resolveInstallationRepoId') return 42;
      if (name === 'githubApp:getInstallationToken') return { ok: true, token: 'ghs_shared' };
      return assert.fail(`unexpected action ${name}`);
    },
    runMutation: async () => {
      return assert.fail('unexpected mutation');
    },
  };
  return { ctx: ctx as unknown as ActionCtx, actions };
}

const READ = { permissions: { contents: 'read', metadata: 'read' }, scopeToRepo: false };
const REF = { kind: 'github' as const, repo: 'acme/ui' };

test('with no credential of their own, a person uses the server installation, scoped to the one repository', async () => {
  const { ctx, actions } = fakeActionCtx({
    'journeyImports:_findServerInstallationForOwner': install(ADMIN, 'acme', 7),
  });
  const cred = await resolveRepoCredential(ctx, ME, REF, READ);
  assert.equal(cred?.accessToken, 'ghs_shared');
  assert.equal(cred?.scope, 'installation');
  const mint = actions.find((a) => a.name === 'githubApp:getInstallationToken');
  assert.deepEqual(mint?.args.repositoryIds, [42]);
  assert.equal(mint?.args.installationId, 7);
});

test("a person's own installation goes first", async () => {
  const { ctx, actions } = fakeActionCtx({
    'journeyImports:_findInstallationForOwner': install(ME, 'acme', 3),
    'journeyImports:_findServerInstallationForOwner': install(ADMIN, 'acme', 7),
  });
  const cred = await resolveRepoCredential(ctx, ME, REF, READ);
  assert.equal(cred?.accessToken, 'ghs_shared');
  const mint = actions.find((a) => a.name === 'githubApp:getInstallationToken');
  assert.equal(mint?.args.installationId, 3);
  // The import family mints install-wide for a person's own installation.
  assert.equal(mint?.args.repositoryIds, undefined);
});

test('with no installation anywhere, there is no credential', async () => {
  const { ctx } = fakeActionCtx({});
  assert.equal(await resolveRepoCredential(ctx, ME, REF, READ), null);
});

/** A stand-in for a Backend query context over the users and installations tables. */
function fakeQueryCtx(
  users: string[],
  installs: Array<ReturnType<typeof install> & { accountLoginLower?: string }>,
) {
  return {
    db: {
      get: async (id: string) => (users.includes(id) ? { _id: id } : null),
      query: (table: string) => {
        assert.equal(table, 'githubInstallations');
        return {
          withIndex: (
            indexName: string,
            cb: (q: { eq: (field: string, val: unknown) => unknown }) => unknown,
          ) => {
            assert.equal(indexName, 'by_account_login_lower');
            let target: unknown;
            cb({
              eq: (field: string, val: unknown) => {
                assert.equal(field, 'accountLoginLower');
                target = val;
                return {};
              },
            });
            return {
              collect: async () =>
                installs.filter((row) => row.accountLoginLower === target),
            };
          },
          collect: async () => installs,
        };
      },
    },
  } as unknown as QueryCtx;
}

test('a server installation is found for any member, but not for the installer or a stranger', async () => {
  // Covers both legacy rows (no accountLoginLower) and normalized rows.
  const installs = [
    install(ADMIN, 'Acme', 7),
    { ...install(ADMIN, 'OtherOrg', 8), accountLoginLower: 'otherorg' },
  ];
  const ctx = fakeQueryCtx([ME, ADMIN], installs);
  assert.equal((await findServerInstallationForOwner(ctx, ME, 'acme'))?.installationId, 7);
  assert.equal((await findServerInstallationForOwner(ctx, ME, 'OTHERORG'))?.installationId, 8);
  assert.equal(await findServerInstallationForOwner(ctx, ME, 'nobody'), null);
  assert.equal(await findServerInstallationForOwner(ctx, ADMIN, 'acme'), null);
  assert.equal(await findServerInstallationForOwner(ctx, 'users:gone' as Id<'users'>, 'acme'), null);
});

test('a suspended server installation is not used', async () => {
  const ctx = fakeQueryCtx([ME, ADMIN], [
    { ...install(ADMIN, 'acme', 7, Date.now()), accountLoginLower: 'acme' },
  ]);
  assert.equal(await findServerInstallationForOwner(ctx, ME, 'acme'), null);
});

test('a stored token is never handed out for an http host with a public address', async () => {
  const connection = {
    _id: 'conn:1',
    host: 'http://203.0.113.5',
    provider: 'generic',
    authScheme: 'basic',
    requiresReconnect: false,
  };
  const { ctx } = fakeActionCtx({ 'gitConnections:_findForUser': connection });
  const ref = { kind: 'git' as const, host: 'http://203.0.113.5', repoPath: 'acme/ui' };
  const cred = await resolveRepoCredential(ctx, ME, ref, READ);
  assert.equal(cred?.requiresReconnect, true);
  assert.equal(cred && 'reason' in cred ? cred.reason : null, 'insecure_http');
});

test('http hosts on private addresses may carry a token, public addresses may not', () => {
  const allowed = [
    'http://localhost:3000',
    'http://127.0.0.1',
    'http://10.0.0.5:8080',
    'http://[::1]:3000',
    'http://git.corp.internal',
    'https://git.example.com',
    'gitlab.com',
    // A name passes this string check. The worker resolves it and refuses it
    // unless every address is private.
    'http://gitea:3000',
    'http://git.corp:8080',
    'http://git.example.com',
  ];
  for (const host of allowed) assert.equal(checkGitHostTokenTransport(host).ok, true, host);
  for (const host of ['http://8.8.8.8', 'http://203.0.113.5:3000', 'http://[2606:4700::1111]']) {
    const check = checkGitHostTokenTransport(host);
    assert.equal(check.ok, false, host);
    assert.equal(check.reason, 'insecure_http');
    assert.match(check.message ?? '', /https/);
  }
});

test('a repository path typed with .git is cloned once with .git, not .git.git', () => {
  assert.equal(
    canonicalCloneUrl('http://127.0.0.1:18999', 'e2e/final-small.git'),
    'http://127.0.0.1:18999/e2e/final-small.git',
  );
  assert.equal(canonicalCloneUrl('gitlab.com', 'acme/ui'), 'https://gitlab.com/acme/ui.git');
  const credential = { accessToken: 't', scheme: 'oauth2' as const };
  assert.equal(
    buildCloneUrl({ host: 'gitlab.com', repoPath: 'acme/ui.git', credential }),
    buildCloneUrl({ host: 'gitlab.com', repoPath: 'acme/ui', credential }),
  );
});
