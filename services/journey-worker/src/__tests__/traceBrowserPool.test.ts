import assert from 'node:assert/strict';
import test from 'node:test';
import {
  closeCaptureBrowser,
  createCaptureBrowserPool,
  type PoolBrowser,
  type PoolBrowserContext,
} from '../trace/capture';

interface MockContext extends PoolBrowserContext {
  readonly id: number;
  readonly browserId: number;
  closed: boolean;
}

interface MockBrowser extends PoolBrowser {
  readonly id: number;
  connected: boolean;
  closeCalls: number;
  contexts: MockContext[];
  failNextNewContextWithDisconnect: boolean;
  disconnect(): void;
}

function makeMockBrowserFactory() {
  let nextBrowserId = 1;
  let nextContextId = 1;
  const browsers: MockBrowser[] = [];

  const launch = async (_localMode: boolean): Promise<MockBrowser> => {
    const id = nextBrowserId++;
    const listeners: Array<() => void> = [];
    const mock: MockBrowser = {
      id,
      connected: true,
      closeCalls: 0,
      contexts: [],
      failNextNewContextWithDisconnect: false,
      isConnected() {
        return mock.connected;
      },
      async newContext() {
        if (mock.failNextNewContextWithDisconnect) {
          mock.failNextNewContextWithDisconnect = false;
          mock.connected = false;
          throw new Error('Target page, context or browser has been closed');
        }
        if (!mock.connected) {
          throw new Error('Browser disconnected');
        }
        const ctx: MockContext = {
          id: nextContextId++,
          browserId: id,
          closed: false,
          async addInitScript() {},
          async newPage() {
            return {};
          },
          async close() {
            ctx.closed = true;
          },
        };
        mock.contexts.push(ctx);
        return ctx;
      },
      async close() {
        mock.closeCalls++;
        if (mock.connected) {
          mock.connected = false;
          for (const fn of [...listeners]) fn();
        }
      },
      on(event, listener) {
        if (event === 'disconnected') listeners.push(listener);
      },
      disconnect() {
        mock.connected = false;
        for (const fn of [...listeners]) fn();
      },
    };
    browsers.push(mock);
    return mock;
  };

  return { launch, browsers };
}

test('pool reuses one warm browser across sequential and concurrent captures with isolated contexts', async () => {
  const { launch, browsers } = makeMockBrowserFactory();
  const pool = createCaptureBrowserPool({ launch, idleTimeoutMs: 60_000 });
  try {
    const seenContextIds: number[] = [];

    // Sequential captures reuse the same browser and close each context.
    await pool.withContext(false, {}, async (ctx) => {
      seenContextIds.push((ctx as MockContext).id);
    });
    await pool.withContext(false, {}, async (ctx) => {
      seenContextIds.push((ctx as MockContext).id);
    });

    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].contexts.length, 2);
    assert.notEqual(seenContextIds[0], seenContextIds[1]);
    assert.ok(browsers[0].contexts.every((c) => c.closed));

    // Concurrent captures share the warm browser and get distinct contexts.
    const concurrentIds = await Promise.all([
      pool.withContext(false, {}, async (ctx) => {
        await new Promise((r) => setTimeout(r, 10));
        return (ctx as MockContext).id;
      }),
      pool.withContext(false, {}, async (ctx) => {
        await new Promise((r) => setTimeout(r, 10));
        return (ctx as MockContext).id;
      }),
    ]);

    assert.equal(browsers.length, 1);
    assert.notEqual(concurrentIds[0], concurrentIds[1]);
    assert.ok(browsers[0].contexts.every((c) => c.closed));

    // Even if a capture throws, its context is closed and the browser stays warm.
    await assert.rejects(
      () =>
        pool.withContext(false, {}, async () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    assert.equal(browsers[0].contexts.length, 5);
    assert.equal(browsers[0].contexts[4].closed, true);
    assert.equal(browsers[0].connected, true);
  } finally {
    await pool.close();
  }
});

test('pool relaunches when browser disconnects or isConnected becomes false', async () => {
  const { launch, browsers } = makeMockBrowserFactory();
  const pool = createCaptureBrowserPool({ launch, idleTimeoutMs: 60_000 });
  try {
    await pool.withContext(false, {}, async () => {});
    assert.equal(browsers.length, 1);

    // Simulate Chromium crash via disconnected event.
    browsers[0].disconnect();
    await pool.withContext(false, {}, async (ctx) => {
      assert.equal((ctx as MockContext).browserId, 2);
    });
    assert.equal(browsers.length, 2);

    // Simulate isConnected() turning false without event firing.
    browsers[1].connected = false;
    await pool.withContext(false, {}, async (ctx) => {
      assert.equal((ctx as MockContext).browserId, 3);
    });
    assert.equal(browsers.length, 3);

    // Simulate browser dying right as newContext() is called (automatic retry once).
    browsers[2].failNextNewContextWithDisconnect = true;
    await pool.withContext(false, {}, async (ctx) => {
      assert.equal((ctx as MockContext).browserId, 4);
    });
    assert.equal(browsers.length, 4);
  } finally {
    await pool.close();
  }
});

test('pool closes idle browser after timeout and resets timer when reused', async () => {
  const { launch, browsers } = makeMockBrowserFactory();
  const pool = createCaptureBrowserPool({ launch, idleTimeoutMs: 40 });
  try {
    await pool.withContext(false, {}, async () => {});
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].connected, true);

    // Wait 20ms (< 40ms) and run another capture to reset the idle timer.
    await new Promise((r) => setTimeout(r, 20));
    await pool.withContext(false, {}, async () => {});
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].connected, true);

    // Now let it sit idle past 40ms; browser should auto-close.
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(browsers[0].connected, false);
    assert.equal(browsers[0].closeCalls, 1);

    // A subsequent capture lazily launches a fresh browser.
    await pool.withContext(false, {}, async (ctx) => {
      assert.equal((ctx as MockContext).browserId, 2);
    });
    assert.equal(browsers.length, 2);
  } finally {
    await pool.close();
  }
});

test('pool does not close browser while a capture is still active', async () => {
  const { launch, browsers } = makeMockBrowserFactory();
  const pool = createCaptureBrowserPool({ launch, idleTimeoutMs: 25 });
  try {
    await pool.withContext(false, {}, async () => {
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(browsers[0].connected, true);
      assert.equal(browsers[0].closeCalls, 0);
    });
    assert.equal(browsers[0].connected, true);
  } finally {
    await pool.close();
  }
});

test('closeCaptureBrowser is safe and idempotent when no browser is open', async () => {
  await closeCaptureBrowser();
  await closeCaptureBrowser();
});
