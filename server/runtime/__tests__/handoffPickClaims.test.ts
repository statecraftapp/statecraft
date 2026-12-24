// Journeys picked from a survey that a coding agent carries out share 1 agent
// session, which builds them 1 at a time. So do the render runs of a PR review
// that a coding agent carries out. The worker claims the next of these only
// when the one before it has ended, so a waiting run holds no worker slot.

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

interface Backend {
  user: BackendHttpClient;
  worker: BackendHttpClient;
  workspaceId: any;
  designSystemId: any;
  workerToken: string;
  /** Claims the next run with a worker token that takes journeys and PR reviews. */
  claim: () => Promise<any>;
  /** The run `claim` would claim next. */
  next: () => Promise<any>;
}

// Starts a local backend with a signed-in user, a workspace, a design system
// with slug `test-ds` and a worker token, and runs `body` against it.
async function withBackend(body: (b: Backend) => Promise<void>): Promise<void> {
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
    backendOrigin: `http://127.0.0.1:${port}`,
    version: 'test-1.0.0',
  });
  try {
    const user = new BackendHttpClient(`http://127.0.0.1:${port}`);
    const worker = new BackendHttpClient(`http://127.0.0.1:${port}`);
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
      scopes: ['journey:run', 'prreview:run'],
    });
    await body({
      user,
      worker,
      workspaceId,
      designSystemId,
      workerToken,
      claim: () => worker.mutation<any>(anyApi.workerClaims.claimAny, { serviceToken: workerToken }),
      next: () => worker.query<any>(anyApi.workerClaims.nextClaimable, { serviceToken: workerToken }),
    });
  } finally {
    await backend.close();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('picked journeys on 1 coding agent are claimed 1 at a time', async (t) => {
  await withBackend(async ({ user, worker, workspaceId, designSystemId, workerToken, claim, next }) => {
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
  });
});

test('PR review renders on 1 coding agent are claimed 1 at a time', async (t) => {
  await withBackend(async ({ user, worker, workspaceId, workerToken, claim, next }) => {
    const sha = 'a'.repeat(40);
    const review = (repo: string, codingAgent?: string) =>
      user.mutation<any>(anyApi.prReviewRuns.createLocal, {
        workspaceId,
        repo,
        prNumber: 7,
        baseRef: 'main',
        baseSha: sha,
        headSha: sha,
        checkoutPath: `/tmp/${repo}`,
        designSystemSlug: 'test-ds',
        ...(codingAgent ? { codingAgent } : {}),
      });
    // 1 review handed to a coding agent, and 1 that Statecraft's own key runs.
    const { runId: agentReviewId } = await review('acme/app', 'Claude Code');
    const { runId: keyReviewId } = await review('acme/other');
    const agentReview = await claim();
    assert.equal(agentReview.run._id, agentReviewId);
    const keyReview = await claim();
    assert.equal(keyReview.run._id, keyReviewId);

    const spawn = async (parent: any, count: number) => {
      const ids: string[] = [];
      for (let i = 1; i <= count; i++) {
        const { childRunId } = await worker.mutation<any>(anyApi.prReviewRuns.spawnJourneyImportChild, {
          serviceToken: parent.runToken,
          runId: parent.run._id,
          expectedAttemptId: parent.run.attemptId,
          journeyName: `PR #7: Journey ${i}`,
          journeySummary: `Journey ${i}`,
        });
        ids.push(childRunId);
      }
      return ids;
    };
    const agentRenders = await spawn(agentReview, 3);
    const keyRenders = await spawn(keyReview, 2);

    const first = await claim();
    await t.test('the oldest render is claimed first', () => {
      assert.equal(first.run._id, agentRenders[0]);
    });

    await t.test('the next render waits while the first runs, and renders with a key are claimed as before', async () => {
      assert.equal(await next(), keyRenders[0]);
      assert.equal((await claim()).run._id, keyRenders[0]);
      assert.equal((await claim()).run._id, keyRenders[1]);
      assert.equal(await claim(), null);
      assert.equal(await next(), null);
    });

    let second: any;
    await t.test('a render whose run failed or timed out does not hold up the next', async () => {
      await worker.mutation(anyApi.workerSession.failRun, {
        serviceToken: workerToken,
        runId: agentRenders[0],
        reason: 'This run did not finish within 60 minutes.',
        phase: 'timed_out',
      });
      assert.equal(await next(), agentRenders[1]);
      second = await claim();
      assert.equal(second.run._id, agentRenders[1]);
      assert.equal(await claim(), null);
    });

    await t.test('a render that has finished frees the next once its run token is released', async () => {
      await worker.mutation(anyApi.journeyImports.update, {
        serviceToken: second.runToken,
        runId: agentRenders[1],
        patch: { status: 'idle' },
      });
      await worker.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: second.runToken });
      const third = await claim();
      assert.equal(third.run._id, agentRenders[2]);
    });
  });
});
