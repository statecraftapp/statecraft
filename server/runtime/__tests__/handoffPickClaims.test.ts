// Journeys picked from a survey that a coding agent carries out share 1 agent
// session, which builds them 1 at a time. The worker claims the next pick only
// when the one before it has ended, so a waiting pick holds no worker slot.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ConvexHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';

const ENV = {
  LOCAL_SINGLE_USER: '1',
  LOCAL_SIGNIN_SECRET: 'handoff-pick-test-secret',
  AGENT_KEY_ENC_SECRET: 'handoff-pick-test-enc-secret',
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

test('picked journeys on 1 coding agent are claimed 1 at a time', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-handoff-picks-'));
  const before = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, ENV);
  const port = await freePort();
  const { startBackendServer } = await import('../../entry.js');
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port,
    adminSecret: 'handoff-pick-admin-secret',
    convexOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  try {
    const user = new ConvexHttpClient(`http://127.0.0.1:${port}`);
    const worker = new ConvexHttpClient(`http://127.0.0.1:${port}`);
    const login = await user.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: ENV.LOCAL_SIGNIN_SECRET },
    });
    user.setAuth(login.tokens.token);
    const workspaceId = await user.mutation<any>(anyApi.workspaces.ensurePersonal, {});
    const ds = await user.mutation<any>(anyApi.designSystems.create, {
      workspaceId,
      name: 'Test DS',
      slug: 'test-ds',
      yaml: 'name: Test DS\nscope: {}\n',
    });
    const designSystemId = typeof ds === 'string' ? ds : (ds._id ?? ds.id ?? ds.designSystemId);
    const { token: workerToken } = await backend.runMutation<{ token: string }>('serviceTokens:mint', {
      name: 'test worker',
      scopes: ['journey:run'],
    });
    const claim = () => worker.mutation<any>(anyApi.workerClaims.claimAny, { serviceToken: workerToken });
    const next = () => worker.query<any>(anyApi.workerClaims.nextClaimable, { serviceToken: workerToken });

    // A survey handed to a coding agent.
    const { runId: surveyId } = await user.mutation<any>(anyApi.journeyImports.create, {
      workspaceId,
      designSystemId,
      framework: 'react',
      repoSource: { kind: 'github', repo: 'acme/app' },
      codingAgent: 'Claude Code',
    });
    const survey = await claim();
    assert.equal(survey.run._id, surveyId);
    const journeys = ['one', 'two', 'three'].map((id) => ({
      id,
      name: `Journey ${id}`,
      summary: id,
      keyFiles: [],
      estStateCount: 2,
      picked: false,
    }));
    await worker.mutation(anyApi.journeyImports.update, {
      serviceToken: survey.runToken,
      runId: surveyId,
      patch: { status: 'awaiting_pick', journeys },
    });
    await worker.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: survey.runToken });
    const { childRunIds } = await user.mutation<any>(anyApi.journeyImports.markJourneysPicked, {
      parentRunId: surveyId,
      journeyIds: ['one', 'two', 'three'],
    });

    // A journey with no coding agent, queued after the picks.
    const { runId: otherId } = await user.mutation<any>(anyApi.journeyImports.create, {
      workspaceId,
      designSystemId,
      framework: 'react',
      repoSource: { kind: 'github', repo: 'acme/other' },
      targetedJourney: { name: 'Other', summary: 'other' },
    });

    const first = await claim();
    await t.test('the oldest pick is claimed first', () => {
      assert.equal(first.run._id, childRunIds[0]);
    });

    await t.test('the next pick waits while the first builds, and other work goes ahead', async () => {
      assert.equal(await next(), otherId);
      const other = await claim();
      assert.equal(other.run._id, otherId);
      assert.equal(await claim(), null);
      assert.equal(await next(), null);
    });

    let second: any;
    await t.test('a pick whose run failed or timed out does not hold up the next', async () => {
      // The worker fails a timed-out run. Its run token may still exist.
      await worker.mutation(anyApi.workerSession.failRun, {
        serviceToken: workerToken,
        runId: childRunIds[0],
        reason: 'This run did not finish within 60 minutes.',
        phase: 'timed_out',
      });
      assert.equal(await next(), childRunIds[1]);
      second = await claim();
      assert.equal(second.run._id, childRunIds[1]);
      assert.equal(await claim(), null);
    });

    await t.test('a pick that has built frees the next once its run token is released', async () => {
      await worker.mutation(anyApi.journeyImports.update, {
        serviceToken: second.runToken,
        runId: childRunIds[1],
        patch: { status: 'idle' },
      });
      await worker.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: second.runToken });
      const third = await claim();
      assert.equal(third.run._id, childRunIds[2]);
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
