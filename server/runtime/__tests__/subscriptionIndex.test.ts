import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import WebSocket from 'ws';
import { v } from '../values.js';
import {
  anyApi,
  defineSchema,
  defineTable,
  mutationGeneric,
  queryGeneric,
} from '../server.js';
import { StatecraftSqliteEngine } from '../sqliteEngine.js';
import { StatecraftHttpBackend } from '../httpServer.js';
import { BackendClient, BackendHttpClient } from '../browserClient.js';

const testSchema = defineSchema({
  items: defineTable({
    category: v.string(),
    label: v.string(),
  }).index('by_category', ['category']),
  other: defineTable({
    note: v.string(),
  }),
  authSessions: defineTable({
    userId: v.string(),
    expirationTime: v.number(),
  }),
});

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 2000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = predicate();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

test('inverted subscription index: table, indexKey, doc, and wildcard invalidation accuracy', async () => {
  let baseUrl = 'http://127.0.0.1:0';
  let allowWildcardQuery = false;
  const evalCounts = {
    tableScan: 0,
    byCategoryA: 0,
    byCategoryB: 0,
    byDoc: 0,
    wildcard: 0,
  };

  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    getPublicBaseUrl: () => baseUrl,
    modules: {
      items: {
        listAll: queryGeneric({
          args: {},
          handler: async (ctx) => {
            evalCounts.tableScan += 1;
            const rows = await ctx.db.query('items').collect();
            return rows.map((r) => r.label);
          },
        }),
        listByCategory: queryGeneric({
          args: { category: v.string() },
          handler: async (ctx, { category }) => {
            if (category === 'a') evalCounts.byCategoryA += 1;
            if (category === 'b') evalCounts.byCategoryB += 1;
            const rows = await ctx.db
              .query('items')
              .withIndex('by_category', (q) => q.eq('category', category))
              .collect();
            return rows.map((r) => r.label);
          },
        }),
        getOne: queryGeneric({
          args: { id: v.id('items') },
          handler: async (ctx, { id }) => {
            evalCounts.byDoc += 1;
            const doc = await ctx.db.get(id);
            return doc?.label ?? null;
          },
        }),
        flakyWildcard: queryGeneric({
          args: {},
          handler: async (ctx) => {
            evalCounts.wildcard += 1;
            if (!allowWildcardQuery) {
              // Throws before reading any table -> marked wildcard '*'
              throw new Error('not ready yet');
            }
            const rows = await ctx.db.query('other').collect();
            return rows.length;
          },
        }),
        add: mutationGeneric({
          args: { category: v.string(), label: v.string() },
          handler: async (ctx, { category, label }) => {
            return ctx.db.insert('items', { category, label });
          },
        }),
        patchLabel: mutationGeneric({
          args: { id: v.id('items'), label: v.string() },
          handler: async (ctx, { id, label }) => {
            await ctx.db.patch(id, { label });
          },
        }),
        addOther: mutationGeneric({
          args: { note: v.string() },
          handler: async (ctx, { note }) => {
            return ctx.db.insert('other', { note });
          },
        }),
      },
    },
  });

  const backend = new StatecraftHttpBackend({
    engine,
    verifyJwt: async () => null,
  });

  const server = http.createServer();
  backend.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const httpClient = new BackendHttpClient(baseUrl);
  const wsClient = new BackendClient(baseUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });

  try {
    const id1 = (await httpClient.mutation<any>(anyApi.items.add, {
      category: 'a',
      label: 'a1',
    })) as string;
    const id2 = (await httpClient.mutation<any>(anyApi.items.add, {
      category: 'b',
      label: 'b1',
    })) as string;

    let lastAll: string[] | undefined;
    let lastA: string[] | undefined;
    let lastB: string[] | undefined;
    let lastDoc: string | null | undefined;
    let lastWildcard: number | undefined;
    let wildcardErrors = 0;

    const uAll = wsClient.onUpdate(anyApi.items.listAll, {}, (v) => {
      lastAll = v;
    });
    const uA = wsClient.onUpdate(
      anyApi.items.listByCategory,
      { category: 'a' },
      (v) => {
        lastA = v;
      },
    );
    const uB = wsClient.onUpdate(
      anyApi.items.listByCategory,
      { category: 'b' },
      (v) => {
        lastB = v;
      },
    );
    const uDoc = wsClient.onUpdate(anyApi.items.getOne, { id: id1 }, (v) => {
      lastDoc = v;
    });
    const uWild = wsClient.onUpdate(
      anyApi.items.flakyWildcard,
      {},
      (v) => {
        lastWildcard = v;
      },
      () => {
        wildcardErrors += 1;
      },
    );

    await waitFor(
      () =>
        lastAll !== undefined &&
        lastA !== undefined &&
        lastB !== undefined &&
        lastDoc !== undefined &&
        wildcardErrors >= 1,
    );

    assert.deepEqual(lastAll, ['a1', 'b1']);
    assert.deepEqual(lastA, ['a1']);
    assert.deepEqual(lastB, ['b1']);
    assert.equal(lastDoc, 'a1');

    const beforeStats = backend.getSubscriptionIndexStats();
    assert.equal(beforeStats.tables, 1); // items (from listAll)
    assert.equal(beforeStats.indexKeys, 2); // category=a, category=b
    assert.equal(beforeStats.docs, 1); // items:<id1>
    assert.equal(beforeStats.wildcards, 1); // flakyWildcard

    // 1. Insert into category 'b': should re-evaluate tableScan, byCategoryB, and wildcard,
    //    but NOT byCategoryA or byDoc (which watches id1).
    const snap1 = { ...evalCounts };
    await httpClient.mutation(anyApi.items.add, { category: 'b', label: 'b2' });
    await waitFor(() => lastB?.length === 2);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(evalCounts.tableScan, snap1.tableScan + 1);
    assert.equal(evalCounts.byCategoryB, snap1.byCategoryB + 1);
    assert.equal(evalCounts.wildcard, snap1.wildcard + 1);
    assert.equal(evalCounts.byCategoryA, snap1.byCategoryA);
    assert.equal(evalCounts.byDoc, snap1.byDoc);

    // 2. Patch id2 (in category 'b'): should NOT re-evaluate byDoc (watching id1) or byCategoryA.
    const snap2 = { ...evalCounts };
    await httpClient.mutation(anyApi.items.patchLabel, {
      id: id2,
      label: 'b1-edited',
    });
    await waitFor(() => lastB?.includes('b1-edited'));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(evalCounts.byDoc, snap2.byDoc);
    assert.equal(evalCounts.byCategoryA, snap2.byCategoryA);
    assert.equal(evalCounts.byCategoryB, snap2.byCategoryB + 1);

    // 3. Patch id1: should re-evaluate byDoc and byCategoryA, NOT byCategoryB.
    const snap3 = { ...evalCounts };
    await httpClient.mutation(anyApi.items.patchLabel, {
      id: id1,
      label: 'a1-edited',
    });
    await waitFor(() => lastDoc === 'a1-edited');
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(evalCounts.byDoc, snap3.byDoc + 1);
    assert.equal(evalCounts.byCategoryA, snap3.byCategoryA + 1);
    assert.equal(evalCounts.byCategoryB, snap3.byCategoryB);

    // 4. Wildcard recovery: once flakyWildcard succeeds and reads `other`, it must leave
    //    `wildcardSubs` and move to `subsByTable('other')`.
    allowWildcardQuery = true;
    await httpClient.mutation(anyApi.items.addOther, { note: 'hello' });
    await waitFor(() => lastWildcard === 1);

    const recoveredStats = backend.getSubscriptionIndexStats();
    assert.equal(recoveredStats.wildcards, 0);
    assert.equal(recoveredStats.tables, 2); // items + other

    // Subsequent write to `items` must NOT re-evaluate recovered flakyWildcard.
    const wildCountAfterRecovery = evalCounts.wildcard;
    await httpClient.mutation(anyApi.items.add, { category: 'a', label: 'a2' });
    await waitFor(() => lastA?.includes('a2'));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(evalCounts.wildcard, wildCountAfterRecovery);

    // 5. Unsub cleans up all index entries cleanly.
    uAll();
    uA();
    uB();
    uDoc();
    uWild();
    await waitFor(() => {
      const s = backend.getSubscriptionIndexStats();
      return (
        s.tables === 0 &&
        s.indexKeys === 0 &&
        s.docs === 0 &&
        s.wildcards === 0
      );
    });
  } finally {
    await wsClient.close();
    backend.close();
    engine.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('inverted subscription index: disconnect and close() leak no index or session entries', async () => {
  let baseUrl = 'http://127.0.0.1:0';
  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    getPublicBaseUrl: () => baseUrl,
    modules: {
      items: {
        listAll: queryGeneric({
          args: {},
          handler: async (ctx) => ctx.db.query('items').collect(),
        }),
      },
    },
  });

  const backend = new StatecraftHttpBackend({
    engine,
    verifyJwt: async (bearer) =>
      bearer === 'tok-1'
        ? { tokenIdentifier: 'local|u1', subject: 'u1|sess-1', issuer: baseUrl }
        : null,
  });

  const server = http.createServer();
  backend.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const wsClient = new BackendClient(baseUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });

  try {
    let gotInitial = false;
    wsClient.setAuthToken('tok-1');
    wsClient.onUpdate(anyApi.items.listAll, {}, () => {
      gotInitial = true;
    });
    await waitFor(() => gotInitial);

    const active = backend.getSubscriptionIndexStats();
    assert.equal(active.tables, 1);
    assert.equal(active.sessions, 1);

    // Closing the client WS must remove both subscription and session index entries.
    await wsClient.close();
    await waitFor(() => {
      const s = backend.getSubscriptionIndexStats();
      return s.tables === 0 && s.sessions === 0;
    });
  } finally {
    backend.close();
    engine.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('authSessions targeted revocation wakes only the revoked session clients, not unrelated sessions', async () => {
  let baseUrl = 'http://127.0.0.1:0';
  const sessionChecks: string[] = [];
  let clientBQueryRuns = 0;

  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    getPublicBaseUrl: () => baseUrl,
    modules: {
      auth: {
        createSession: mutationGeneric({
          args: { userId: v.string() },
          handler: async (ctx, { userId }) => {
            return ctx.db.insert('authSessions', {
              userId,
              expirationTime: Date.now() + 60_000,
            });
          },
        }),
        deleteSession: mutationGeneric({
          args: { id: v.id('authSessions') },
          handler: async (ctx, { id }) => {
            await ctx.db.delete(id);
          },
        }),
        whoami: queryGeneric({
          args: { tag: v.string() },
          handler: async (ctx, { tag }) => {
            if (tag === 'B') clientBQueryRuns += 1;
            const id = await ctx.auth.getUserIdentity();
            return id?.subject ?? null;
          },
        }),
      },
    },
  });

  const origIsAuthSessionLive = engine.isAuthSessionLive.bind(engine);
  engine.isAuthSessionLive = (sid: string) => {
    sessionChecks.push(sid);
    return origIsAuthSessionLive(sid);
  };

  let sessA = '';
  let sessB = '';

  const backend = new StatecraftHttpBackend({
    engine,
    verifyJwt: async (bearer) => {
      if (bearer === 'tok-a') {
        return {
          tokenIdentifier: 'local|userA',
          subject: `userA|${sessA}`,
          issuer: baseUrl,
        };
      }
      if (bearer === 'tok-b') {
        return {
          tokenIdentifier: 'local|userB',
          subject: `userB|${sessB}`,
          issuer: baseUrl,
        };
      }
      return null;
    },
  });

  const server = http.createServer();
  backend.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const httpClient = new BackendHttpClient(baseUrl);
  const clientA1 = new BackendClient(baseUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  const clientA2 = new BackendClient(baseUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  const clientB = new BackendClient(baseUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });

  try {
    sessA = (await httpClient.mutation<any>(anyApi.auth.createSession, {
      userId: 'userA',
    })) as string;
    sessB = (await httpClient.mutation<any>(anyApi.auth.createSession, {
      userId: 'userB',
    })) as string;

    let whoA1: string | null | undefined;
    let whoA2: string | null | undefined;
    let whoB: string | null | undefined;

    clientA1.setAuthToken('tok-a');
    clientA2.setAuthToken('tok-a');
    clientB.setAuthToken('tok-b');

    clientA1.onUpdate(anyApi.auth.whoami, { tag: 'A1' }, (v) => {
      whoA1 = v;
    });
    clientA2.onUpdate(anyApi.auth.whoami, { tag: 'A2' }, (v) => {
      whoA2 = v;
    });
    clientB.onUpdate(anyApi.auth.whoami, { tag: 'B' }, (v) => {
      whoB = v;
    });

    await waitFor(
      () =>
        whoA1 === `userA|${sessA}` &&
        whoA2 === `userA|${sessA}` &&
        whoB === `userB|${sessB}`,
    );

    assert.equal(backend.getSubscriptionIndexStats().sessions, 2);

    // Creating a third unrelated session must NOT wake clientA1, clientA2, or clientB!
    const checksBeforeCreate = sessionChecks.length;
    const bRunsBeforeCreate = clientBQueryRuns;
    await httpClient.mutation<any>(anyApi.auth.createSession, {
      userId: 'userC',
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sessionChecks.length, checksBeforeCreate);
    assert.equal(clientBQueryRuns, bRunsBeforeCreate);

    // Deleting sessA must revoke BOTH clientA1 and clientA2, and must NOT check or wake clientB!
    sessionChecks.length = 0;
    const bRunsBeforeRevoke = clientBQueryRuns;
    await httpClient.mutation(anyApi.auth.deleteSession, { id: sessA });

    await waitFor(() => whoA1 === null && whoA2 === null);
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(whoB, `userB|${sessB}`);
    assert.equal(clientBQueryRuns, bRunsBeforeRevoke);
    assert.ok(sessionChecks.every((sid) => sid === sessA));
    assert.equal(sessionChecks.length, 2); // clientA1 + clientA2
    assert.equal(backend.getSubscriptionIndexStats().sessions, 1); // only sessB remains
  } finally {
    await Promise.all([clientA1.close(), clientA2.close(), clientB.close()]);
    backend.close();
    engine.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('ws auth refresh: same subject+session skips re-eval/re-emit, while identity switch or clear re-evaluates', async () => {
  let baseUrl = 'http://127.0.0.1:0';
  let whoamiEvals = 0;

  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    getPublicBaseUrl: () => baseUrl,
    modules: {
      auth: {
        whoami: queryGeneric({
          args: {},
          handler: async (ctx) => {
            whoamiEvals += 1;
            const id = await ctx.auth.getUserIdentity();
            return id?.subject ?? null;
          },
        }),
      },
    },
  });

  const backend = new StatecraftHttpBackend({
    engine,
    verifyJwt: async (bearer) => {
      if (bearer === 'tok-a-1' || bearer === 'tok-a-2') {
        return {
          tokenIdentifier: 'local|userA',
          subject: 'userA|sess-1',
          issuer: baseUrl,
        };
      }
      if (bearer === 'tok-a-other-session') {
        return {
          tokenIdentifier: 'local|userA',
          subject: 'userA|sess-2',
          issuer: baseUrl,
        };
      }
      if (bearer === 'tok-b') {
        return {
          tokenIdentifier: 'local|userB',
          subject: 'userB|sess-9',
          issuer: baseUrl,
        };
      }
      return null;
    },
  });

  const server = http.createServer();
  backend.attachToServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;

  const wsUrl = `ws://127.0.0.1:${addr.port}/api/sync`;
  const ws = new WebSocket(wsUrl);
  const received: Record<string, unknown>[] = [];
  ws.on('message', (raw) => {
    received.push(JSON.parse(raw.toString('utf8')));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // 1. Initial auth + subscribe
    ws.send(JSON.stringify({ type: 'auth', token: 'tok-a-1', reqId: 1 }));
    await waitFor(() => received.some((m) => m.type === 'authAck' && m.reqId === 1));

    ws.send(JSON.stringify({ type: 'sub', id: 1, path: 'auth:whoami', args: {} }));
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === 'batch' &&
          Array.isArray(m.updates) &&
          m.updates.some((u: any) => u.id === 1 && u.value === 'userA|sess-1'),
      ),
    );
    assert.equal(whoamiEvals, 1);

    // 2. Same-identity + same-session JWT refresh: must ack, must NOT re-eval or re-emit batch!
    const batchesBeforeRefresh = received.filter((m) => m.type === 'batch').length;
    ws.send(JSON.stringify({ type: 'auth', token: 'tok-a-2', reqId: 2 }));
    await waitFor(() => received.some((m) => m.type === 'authAck' && m.reqId === 2));
    await new Promise((r) => setTimeout(r, 40));

    assert.equal(whoamiEvals, 1);
    assert.equal(received.filter((m) => m.type === 'batch').length, batchesBeforeRefresh);

    // 3. Immediate ping/pong
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitFor(() => received.some((m) => m.type === 'pong'));

    // 4. Switching session (same user, different sessionId) MUST re-evaluate and emit!
    ws.send(JSON.stringify({ type: 'auth', token: 'tok-a-other-session', reqId: 3 }));
    await waitFor(() => received.some((m) => m.type === 'authAck' && m.reqId === 3));
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === 'batch' &&
          Array.isArray(m.updates) &&
          m.updates.some((u: any) => u.id === 1 && u.value === 'userA|sess-2'),
      ),
    );
    assert.equal(whoamiEvals, 2);

    // 5. Switching user identity MUST re-evaluate and emit!
    ws.send(JSON.stringify({ type: 'auth', token: 'tok-b', reqId: 4 }));
    await waitFor(() => received.some((m) => m.type === 'authAck' && m.reqId === 4));
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === 'batch' &&
          Array.isArray(m.updates) &&
          m.updates.some((u: any) => u.id === 1 && u.value === 'userB|sess-9'),
      ),
    );
    assert.equal(whoamiEvals, 3);

    // 6. Clearing auth (token: null) MUST re-evaluate and emit null!
    ws.send(JSON.stringify({ type: 'auth', token: null, reqId: 5 }));
    await waitFor(() => received.some((m) => m.type === 'authAck' && m.reqId === 5));
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === 'batch' &&
          Array.isArray(m.updates) &&
          m.updates.some((u: any) => u.id === 1 && u.value === null),
      ),
    );
    assert.equal(whoamiEvals, 4);
  } finally {
    ws.close();
    backend.close();
    engine.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

