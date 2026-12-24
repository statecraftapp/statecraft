import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BackendHttpClient } from '../browserClient.js';
import { anyApi } from '../server.js';

// Journey runs handed to the user's coding agent, through the real backend:
// `statecraft journey import`, `survey`, `pick` and `refine` with no
// Anthropic key.

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number };
      srv.close(() => resolve(addr.port));
    });
  });
}

test('a journey survey handed to a coding agent keeps 1 agent session for its picked builds', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-journey-handoff-'));
  const apiPort = await freePort();
  const saved = {
    LOCAL_SINGLE_USER: process.env.LOCAL_SINGLE_USER,
    LOCAL_SIGNIN_SECRET: process.env.LOCAL_SIGNIN_SECRET,
    AGENT_KEY_ENC_SECRET: process.env.AGENT_KEY_ENC_SECRET,
  };
  process.env.LOCAL_SINGLE_USER = '1';
  process.env.LOCAL_SIGNIN_SECRET = 'journey-handoff-secret';
  process.env.AGENT_KEY_ENC_SECRET = 'journey-handoff-enc';

  const { startBackendServer } = await import('../../entry.js');
  const backend = await startBackendServer({
    dbPath: path.join(tmpDir, 'statecraft.sqlite3'),
    storageDir: path.join(tmpDir, 'storage'),
    port: apiPort,
    adminSecret: 'journey-handoff-admin',
    backendOrigin: `http://127.0.0.1:${apiPort}`,
    version: 'test-1.0.0',
  });

  try {
    const client = new BackendHttpClient(`http://127.0.0.1:${apiPort}`);
    const login = await client.action<any>(anyApi.auth.signIn, {
      provider: 'local-user',
      params: { secret: 'journey-handoff-secret' },
    });
    client.setAuth(login.tokens.token);
    const workspaceId = (await client.mutation<any>(anyApi.workspaces.ensurePersonal, {})) as string;
    const ds = await client.mutation<any>(anyApi.designSystems.create, {
      workspaceId,
      name: 'Acme UI',
      slug: 'acme-ui',
      yaml: 'name: Acme UI\nscope: {}\n',
    });
    const designSystemId = typeof ds === 'string' ? ds : (ds._id ?? ds.id ?? ds.designSystemId);
    const { token: serviceToken } = await backend.runMutation<{ token: string }>('serviceTokens:mint', {
      name: 'test worker',
      scopes: ['journey:run'],
    });
    const create = (extra: Record<string, unknown>) =>
      client.mutation<any>(anyApi.journeyImports.create, {
        workspaceId,
        designSystemId,
        framework: 'react',
        repoSource: { kind: 'github', repo: 'acme/app' },
        ...extra,
      }) as Promise<{ runId: string }>;
    // Each claimed run has its own token, as the worker gets from a claim.
    const runTokens = new Map<string, string>();
    const claimQueued = async () => {
      for (;;) {
        const claimed = await client.mutation<any>(anyApi.workerClaims.claimAny, { serviceToken });
        if (!claimed) return;
        runTokens.set(String(claimed.run._id), claimed.runToken);
      }
    };
    const tokenFor = (runId: string) => {
      const token = runTokens.get(runId);
      assert.ok(token, `run ${runId} was not claimed`);
      return token;
    };
    const workerUpdate = (runId: string, patch: Record<string, unknown>) =>
      client.mutation(anyApi.journeyImports.update, { serviceToken: tokenFor(runId), runId, patch });
    const publish = (runId: string, title: string) =>
      client.mutation<any>(anyApi.localAgentTasks.workerPublishTask, {
        serviceToken: tokenFor(runId),
        runId,
        title,
        instructions: 'Build the states.',
        message: title,
        tools: '[]',
      }) as Promise<string>;
    const poll = (runId: string, taskId: string) =>
      client.query<any>(anyApi.localAgentTasks.workerPoll, { serviceToken: tokenFor(runId), taskId });

    // `create` opens the handoff only when the CLI names a coding agent.
    const { runId: keyRun } = await create({});
    assert.equal(await client.query(anyApi.localAgentTasks.forRun, { runId: keyRun }), null);
    const { runId: surveyId } = await create({ codingAgent: 'Claude Code' });
    assert.deepEqual(await client.query(anyApi.localAgentTasks.forRun, { runId: surveyId }), {
      name: 'Claude Code',
      lastSeenAt: null,
    });
    await claimQueued();
    const userId = (await client.query<any>(anyApi.journeyImports.getById, { runId: surveyId })).userId;
    const agentTask = () =>
      backend.runMutation<any>('localAgentTasks:_agentTask', { userId, runId: surveyId });

    // The survey's agent is told to stop once the list of journeys is ready,
    // so `journey pick` starts a new agent for the builds.
    await workerUpdate(surveyId, { status: 'surveying' });
    await workerUpdate(surveyId, {
      status: 'awaiting_pick',
      journeys: ['Checkout', 'Sign in'].map((name, i) => ({
        id: `j${i + 1}`,
        name,
        summary: `${name} flow.`,
        keyFiles: [],
        estStateCount: 3,
        picked: false,
      })),
    });
    assert.equal((await agentTask()).state, 'stop');

    const { childRunIds } = (await client.mutation<any>(anyApi.journeyImports.markJourneysPicked, {
      parentRunId: surveyId,
      journeyIds: ['j1', 'j2'],
    })) as { childRunIds: string[] };
    assert.equal(childRunIds.length, 2);
    const [first, second] = childRunIds;
    // The agent builds picks 1 at a time, so the worker claims only the
    // oldest. The other waits unclaimed and holds no worker slot.
    await claimQueued();
    assert.ok(runTokens.has(first));
    assert.ok(!runTokens.has(second));

    // Each picked journey uses the survey's handoff, and the CLI starts the
    // agent on the survey's run.
    assert.deepEqual(
      await client.query(anyApi.localAgentTasks.workerHandoff, { serviceToken: tokenFor(first), runId: first }),
      await client.query(anyApi.localAgentTasks.workerHandoff, {
        serviceToken: tokenFor(surveyId),
        runId: surveyId,
      }),
    );
    for (const child of childRunIds) {
      assert.deepEqual(await client.query(anyApi.localAgentTasks.handoffRunFor, { runId: child }), {
        runId: surveyId,
        agentName: 'Claude Code',
      });
    }
    assert.equal(await client.query(anyApi.localAgentTasks.handoffRunFor, { runId: keyRun }), null);

    // The survey is `done`, but its agent has work while a pick builds.
    const firstTask = await publish(first, 'Build Checkout');
    const view = await agentTask();
    assert.equal(view.state, 'task');
    assert.equal(view.taskId, firstTask);
    assert.equal((await poll(first, firstTask)).queuedBehind, false);

    const newProject = async (name: string) => {
      const projectId = await client.mutation<any>(anyApi.projects.create, {
        workspaceId,
        name,
        goal: 'Pay',
        description: `${name} flow`,
        designSystemId,
        body: JSON.stringify({ states: [], transitions: [] }),
      });
      return typeof projectId === 'string' ? projectId : (projectId._id ?? projectId.projectId);
    };
    // The worker ends the task, leaves the run idle and releases its token.
    const finish = async (child: string, task: string) => {
      await client.mutation(anyApi.localAgentTasks.workerEndTask, {
        serviceToken: tokenFor(child),
        taskId: task,
        status: 'finished',
      });
      await workerUpdate(child, { status: 'building' });
      await workerUpdate(child, { status: 'idle' });
      await client.mutation(anyApi.serviceTokens.releaseRunToken, { serviceToken: tokenFor(child) });
      runTokens.delete(child);
    };
    await workerUpdate(first, { projectId: await newProject('Checkout') });
    await finish(first, firstTask);

    // The next pick is claimed once the first has built.
    await claimQueued();
    const secondTask = await publish(second, 'Build Sign in');
    const next = await agentTask();
    assert.equal(next.state, 'task');
    assert.equal(next.taskId, secondTask);

    // An agent that stops part way leaves its error for the worker.
    const stopped = await client.mutation<any>(anyApi.localAgentTasks.reportAgentStopped, {
      runId: surveyId,
      error: 'Stopped by the user.',
    });
    assert.equal(stopped.workOpen, true);
    assert.equal((await poll(second, secondTask)).agentError, 'Stopped by the user.');
    await workerUpdate(second, { projectId: await newProject('Sign in') });
    await finish(second, secondTask);

    // A refinement clears the last agent's error, so the worker waits for
    // the new agent instead of failing the run straight away.
    await client.mutation(anyApi.journeyImports.submitRefinement, { runId: first, text: 'Add an error state.' });
    await claimQueued();
    const refineTask = await publish(first, 'Refine Checkout');
    assert.equal((await poll(first, refineTask)).agentError, null);
    assert.equal((await agentTask()).taskId, refineTask);

    // While 1 pick is being refined, a refinement of the other waits unclaimed.
    await client.mutation(anyApi.journeyImports.submitRefinement, { runId: second, text: 'Add a help link.' });
    await claimQueued();
    assert.ok(!runTokens.has(second));

    // A run that fails with its task still open does not hold up the next
    // pick, or the task the agent reads next.
    await client.mutation(anyApi.workerSession.failRun, {
      serviceToken,
      runId: first,
      reason: 'Timed out.',
    });
    await claimQueued();
    const waitingTask = await publish(second, 'Refine Sign in');
    assert.equal((await poll(second, waitingTask)).queuedBehind, false);
    const afterFail = await agentTask();
    assert.notEqual(afterFail.taskId, refineTask);
    assert.equal(afterFail.taskId, waitingTask);

    // Once every pick has built, the agent is told to stop.
    await finish(second, waitingTask);
    assert.equal((await agentTask()).state, 'stop');
  } finally {
    await backend.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
