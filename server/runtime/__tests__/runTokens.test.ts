// A claimed run gets its own service token. These tests run the real backend
// and check that the token reaches that run and nothing else.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'run-token-test-secret',
  AGENT_KEY_ENC_SECRET: 'run-token-test-enc-secret',
  ANTHROPIC_API_KEY: 'sk-ant-shared-key-for-run-token-test',
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
  });
}

const refused = (hint: RegExp) => (err: unknown) => {
  const text = `${String(err)} ${JSON.stringify((err as { data?: unknown }).data ?? null)}`;
  assert.match(text, hint);
  return true;
};

test('a run token reaches its own run and nothing else', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-run-tokens-'));
  const before = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const port = await freePort();
  const { startBackendServer } = await import('../../entry.js');
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'run-token-admin-secret',
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  try {
    const user = new BackendHttpClient(`http://127.0.0.1:${port}`);
    // The worker signs in to nothing. Its service token is all it has.
    const worker = new BackendHttpClient(`http://127.0.0.1:${port}`);
    const login = await user.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: ENV.LOCAL_SIGNIN_SECRET },
    });
    user.setAuth(login.tokens.token);
    const claims = JSON.parse(Buffer.from(login.tokens.token.split('.')[1], 'base64url').toString());
    const userId = String(claims.sub).split('|')[0];
    const workspaceId = await user.mutation<any>(anyApi.workspaces.ensurePersonal, {});
    const ds = await user.mutation<any>(anyApi.designSystems.create, {
      workspaceId,
      name: 'Test DS',
      slug: 'test-ds',
      yaml: 'name: Test DS\nscope: {}\n',
    });
    const designSystemId = typeof ds === 'string' ? ds : (ds._id ?? ds.id ?? ds.designSystemId);

    for (const repo of ['acme/one', 'acme/two']) {
      await backend.runMutation('journeyImports:_devCreateRun', {
        workspaceId,
        userId,
        designSystemId,
        framework: 'react',
        repoSource: { kind: 'github', repo },
      });
    }
    const { token: workerToken } = await backend.runMutation<{ token: string }>('serviceTokens:mint', {
      name: 'test worker',
      scopes: ['journey:run', 'prreview:run'],
    });
    const claim = () => worker.mutation<any>(anyApi.workerClaims.claimAny, { serviceToken: workerToken });
    const first = await claim();
    const second = await claim();
    const status = (serviceToken: string, runId: string) =>
      worker.query<any>(anyApi.journeyImports.getRunStatus, { serviceToken, runId });
    const update = (serviceToken: string, runId: string, patch: object) =>
      worker.mutation<any>(anyApi.journeyImports.update, { serviceToken, runId, patch });

    await t.test('each claim returns a different token, which works on its own run', async () => {
      assert.match(first.runToken, /^sct_/);
      assert.notEqual(first.runToken, second.runToken);
      assert.equal((await status(first.runToken, first.run._id)).status, first.run.status);
      await update(first.runToken, first.run._id, { currentPhase: 'testing' });
    });

    await t.test('it is refused on another run, for reads and writes', async () => {
      await assert.rejects(status(first.runToken, second.run._id), refused(/wrong-run/));
      await assert.rejects(update(first.runToken, second.run._id, { currentPhase: 'x' }), refused(/wrong-run/));
      await assert.rejects(
        worker.action(anyApi.journeyImports.getRepoCredentialForRun, {
          serviceToken: first.runToken,
          runId: second.run._id,
        }),
        refused(/wrong-run/),
      );
      await assert.rejects(
        worker.action(anyApi.agentKeys.getAnthropicKeyForRun, {
          serviceToken: first.runToken,
          runId: second.run._id,
        }),
        refused(/wrong-run/),
      );
    });

    await t.test('it cannot claim work or read across workspaces', async () => {
      const token = { serviceToken: first.runToken };
      const no = refused(/not-a-worker-token/);
      await assert.rejects(worker.mutation(anyApi.workerClaims.claimAny, token), no);
      await assert.rejects(worker.query(anyApi.workerClaims.nextClaimable, token), no);
      await assert.rejects(worker.mutation(anyApi.workerSession.startSession, token), no);
      await assert.rejects(worker.mutation(anyApi.repoUpdates.claimRepoUpdate, token), no);
      await assert.rejects(
        worker.query(anyApi.designSystemHealth.listForHealthCheck, {
          ...token,
          paginationOpts: { numItems: 5, cursor: null },
        }),
        no,
      );
    });

    await t.test('the worker token is refused on a run', async () => {
      await assert.rejects(status(workerToken, first.run._id), refused(/wrong-run/));
      await assert.rejects(
        worker.action(anyApi.agentKeys.getAnthropicKeyForRun, { serviceToken: workerToken, runId: first.run._id }),
        refused(/wrong-run/),
      );
    });

    await t.test('a run cannot be pointed at a project in another workspace', async () => {
      const otherWorkspace = await user.mutation<any>(anyApi.workspaces.create, { name: 'Other' });
      const otherDs = await user.mutation<any>(anyApi.designSystems.create, {
        workspaceId: otherWorkspace._id ?? otherWorkspace.workspaceId ?? otherWorkspace,
        name: 'Other DS',
        slug: 'other-ds',
        yaml: 'name: Other DS\nscope: {}\n',
      });
      const project = await user.mutation<any>(anyApi.projects.create, {
        workspaceId: otherWorkspace._id ?? otherWorkspace.workspaceId ?? otherWorkspace,
        name: 'Private',
        goal: 'g',
        description: 'd',
        designSystemId: typeof otherDs === 'string' ? otherDs : (otherDs._id ?? otherDs.id ?? otherDs.designSystemId),
        body: JSON.stringify({ states: [], transitions: [] }),
      });
      const projectId = typeof project === 'string' ? project : (project._id ?? project.id ?? project.projectId);
      await assert.rejects(update(first.runToken, first.run._id, { projectId }), refused(/FORBIDDEN_MEMBERSHIP/));
    });

    await t.test('the key is the shared one until the run owner saves their own', async () => {
      const key = () =>
        worker.action<any>(anyApi.agentKeys.getAnthropicKeyForRun, {
          serviceToken: first.runToken,
          runId: first.run._id,
        });
      const shared = await key();
      assert.equal(shared.apiKey, ENV.ANTHROPIC_API_KEY);
      assert.equal(shared.byoKey, false);
      assert.equal(shared.provider, 'anthropic');
      assert.equal(shared.configured, true);

      await user.action(anyApi.agentKeys.setKey, { apiKey: 'sk-ant-my-own-key-0123456789' });
      const own = await key();
      assert.equal(own.apiKey, 'sk-ant-my-own-key-0123456789');
      assert.equal(own.byoKey, true);
      assert.equal(own.provider, 'anthropic');

      // Switching from a keyed provider to a keyless provider must erase the
      // previous API key so it can never leak to the new endpoint.
      await user.action(anyApi.agentKeys.setKey, {
        provider: 'custom',
        baseUrl: 'https://llm.example.com/v1',
        model: 'my-model',
      });
      const switched = await key();
      assert.equal(switched.provider, 'custom');
      assert.equal(switched.apiKey, null);
      assert.equal(switched.byoKey, true);
      assert.equal(switched.configured, true);
      assert.equal(switched.baseUrl, 'https://llm.example.com/v1');
      assert.equal(switched.model, 'my-model');
      assert.equal(switched.userSuppliedBaseUrl, true);
    });

    await t.test('a publish token reaches only the design system it was made for', async () => {
      const other = await user.mutation<any>(anyApi.designSystems.create, {
        workspaceId,
        name: 'Second DS',
        slug: 'second-ds',
        yaml: 'name: Second DS\nscope: {}\n',
      });
      const otherId = typeof other === 'string' ? other : (other._id ?? other.id ?? other.designSystemId);
      const repo = { url: 'https://github.com/acme/ui' };
      for (const manifestPath of ['../../home/worker/.gitconfig', '/etc/passwd', 'a/../../b.yaml']) {
        await assert.rejects(
          user.mutation(anyApi.designSystems.setRepoFromManifest, { designSystemId, repo, manifestPath }),
          refused(/manifest-path-outside-repo/),
        );
      }
      // Only a team server fetches repositories.
      delete process.env.LOCAL_SINGLE_USER;
      let token: string;
      try {
        await user.mutation(anyApi.designSystems.setRepoFromManifest, {
          designSystemId,
          repo,
          manifestPath: './packages/ui/statecraft.yaml',
        });
        const update = await worker.mutation<any>(anyApi.repoUpdates.claimRepoUpdate, { serviceToken: workerToken });
        assert.equal(update.manifestPath, 'packages/ui/statecraft.yaml');
        ({ token } = await worker.mutation<any>(anyApi.repoUpdates.mintPublishTokenForUpdate, {
          serviceToken: workerToken,
          designSystemId,
          attemptId: update.attemptId,
        }));
      } finally {
        process.env.LOCAL_SINGLE_USER = ENV.LOCAL_SINGLE_USER;
      }
      const no = refused(/wrong-design-system/);
      const ci = { token, designSystemId: otherId };
      await assert.rejects(worker.mutation(anyApi.componentEdits.clearAllViaToken, ci), no);
      await assert.rejects(worker.mutation(anyApi.designSystems.setRepoFromManifestViaToken, { ...ci, repo }), no);
      await assert.rejects(
        worker.mutation(anyApi.designSystems.updateManifestViaToken, { ...ci, yaml: 'x', manifestYaml: 'x', bundleExports: [] }),
        no,
      );
      await worker.mutation(anyApi.componentEdits.clearAllViaToken, { token, designSystemId });

      const review = await user.mutation<any>(anyApi.workspaceApiTokens.create, {
        workspaceId,
        name: 'reviews',
        scopes: ['pr-review:run'],
      });
      await assert.rejects(
        worker.mutation(anyApi.componentEdits.clearAllViaToken, { token: review.token, designSystemId }),
        refused(/missing-scope:bundle:publish/),
      );
    });

    await t.test('a run that has ended gets no key or repository access', async () => {
      const own = { serviceToken: second.runToken, runId: second.run._id };
      await worker.action(anyApi.agentKeys.getAnthropicKeyForRun, own);
      await worker.mutation(anyApi.workerSession.failRun, { serviceToken: workerToken, runId: second.run._id, reason: 'test' });
      await assert.rejects(worker.action(anyApi.agentKeys.getAnthropicKeyForRun, own), refused(/run-ended/));
      await assert.rejects(worker.action(anyApi.journeyImports.getRepoCredentialForRun, own), refused(/run-ended/));
    });

    await t.test('a token stops working when its run ends', async () => {
      await worker.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: first.runToken });
      await assert.rejects(status(first.runToken, first.run._id), refused(/unknown/));
      // The worker token is not a run token, so releasing it does nothing.
      await worker.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: workerToken });
      await worker.query(anyApi.workerClaims.nextClaimable, { serviceToken: workerToken });
    });

    await t.test('a worker restart ends every run token', async () => {
      await status(second.runToken, second.run._id);
      await worker.mutation(anyApi.workerSession.startSession, { serviceToken: workerToken });
      await assert.rejects(status(second.runToken, second.run._id), refused(/unknown/));
    });
  } finally {
    await backend.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
