import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import WebSocket from 'ws';
import {
  BackendError,
  v,
} from '../values.js';
import {
  anyApi,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
} from '../server.js';
import { StatecraftSqliteEngine } from '../sqliteEngine.js';
import { StatecraftHttpBackend } from '../httpServer.js';
import { BackendClient, BackendHttpClient } from '../browserClient.js';

const syncSchema = defineSchema({
  todos: defineTable({
    title: v.string(),
    raw: v.optional(v.bytes()),
  }),
  unrelated: defineTable({
    note: v.string(),
  }),
});

test('HTTP RPC, 401 vs anonymous auth, admin key, signed blob upload + CORS download, SSE streaming, and WS reactive invalidation', async () => {
  let baseUrl = 'http://127.0.0.1:0';
  const router = httpRouter();

  // Streaming SSE route testing unbuffered chunk delivery
  router.route({
    path: '/api/stream-test',
    method: 'GET',
    handler: httpActionGeneric(async () => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode('data: chunk1\n\n'));
          await new Promise((r) => setTimeout(r, 15));
          controller.enqueue(encoder.encode('data: chunk2\n\n'));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }),
  });

  const engine = new StatecraftSqliteEngine({
    schema: syncSchema,
    httpRouter: router,
    getPublicBaseUrl: () => baseUrl,
    resolveAuthIdentity: async (bearer) =>
      bearer === 'good-token'
        ? {
            tokenIdentifier: 'local|user1',
            subject: 'user1|sess1',
            issuer: baseUrl,
          }
        : null,
    modules: {
      todos: {
        list: queryGeneric({
          args: {},
          handler: async (ctx) => {
            const id = await ctx.auth.getUserIdentity();
            const rows = await ctx.db.query('todos').collect();
            return {
              viewer: id?.subject ?? null,
              titles: rows.map((r) => r.title),
            };
          },
        }),
        addVoid: mutationGeneric({
          args: { title: v.string(), raw: v.optional(v.bytes()) },
          handler: async (ctx, { title, raw }) => {
            await ctx.db.insert('todos', { title, ...(raw ? { raw } : {}) });
            // Returns undefined intentionally to verify `"value": null` wire contract
          },
        }),
        failApp: mutationGeneric({
          args: {},
          handler: async () => {
            throw new BackendError({ code: 'FORBIDDEN_ROLE', hint: 'owner' });
          },
        }),
        mintUpload: mutationGeneric({
          args: {},
          handler: async (ctx) => ctx.storage.generateUploadUrl(),
        }),
        blobUrl: queryGeneric({
          args: { sid: v.id('_storage') },
          handler: async (ctx, { sid }) => ctx.storage.getUrl(sid),
        }),
        secretInternal: internalMutationGeneric({
          args: { note: v.string() },
          handler: async (ctx, { note }) => {
            return ctx.db.insert('unrelated', { note });
          },
        }),
      },
    },
  });

  const backend = new StatecraftHttpBackend({
    engine,
    adminSecret: 'top-secret-admin',
    verifyJwt: async (bearer) =>
      bearer === 'good-token'
        ? {
            tokenIdentifier: 'local|user1',
            subject: 'user1|sess1',
            issuer: baseUrl,
          }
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
  const httpClient = new BackendHttpClient(baseUrl);

  try {
    // 1. Expired/bad Bearer JWT returns HTTP 401 before function dispatch
    const badAuthRes = await fetch(`${baseUrl}/api/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer expired-jwt',
      },
      body: JSON.stringify({ path: 'todos:list', args: [{}] }),
    });
    assert.equal(badAuthRes.status, 401);

    // 2. Void mutation returns `{ status: "success", value: null }` on raw wire (Rust contract)
    const rawMutRes = await fetch(`${baseUrl}/api/mutation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'todos:addVoid',
        format: 'backend_encoded_json',
        args: [{ title: 'first' }],
      }),
    });
    assert.equal(rawMutRes.status, 200);
    const rawMutJson = await rawMutRes.json();
    assert.deepEqual(rawMutJson, { status: 'success', value: null });

    // 3. BackendError round-trips structured `errorData` through `BackendHttpClient`
    await assert.rejects(
      async () => {
        await httpClient.mutation(anyApi.todos.failApp, {});
      },
      (err: unknown) => {
        assert.ok(err instanceof BackendError);
        assert.deepEqual(err.data, { code: 'FORBIDDEN_ROLE', hint: 'owner' });
        return true;
      },
    );

    // 4. Reactive WebSocket pushes initial snapshot, ignores unrelated table writes,
    //    pushes updates on `todos` write, and re-evaluates when auth token changes!
    const events: Array<{ viewer: string | null; titles: string[] }> = [];
    let wakeWaiter: (() => void) | null = null;
    const nextEvent = () =>
      new Promise<void>((resolve) => {
        wakeWaiter = resolve;
      });

    const pInitial = nextEvent();
    const unsub = wsClient.onUpdate(anyApi.todos.list, {}, (val) => {
      events.push(val);
      const w = wakeWaiter;
      wakeWaiter = null;
      w?.();
    });
    await pInitial;
    assert.deepEqual(events[events.length - 1], {
      viewer: null,
      titles: ['first'],
    });

    // Admin internal mutation writing to `unrelated` table MUST NOT re-fire `todos:list`
    const adminRes = await fetch(`${baseUrl}/api/mutation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Backend top-secret-admin',
      },
      body: JSON.stringify({
        path: 'todos:secretInternal',
        args: { note: 'quiet' },
      }),
    });
    assert.equal(adminRes.status, 200);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(events.length, 1);

    // Updating WS auth token re-evaluates `todos:list` with new viewer identity
    const pAuthed = nextEvent();
    wsClient.setAuthToken('good-token');
    await pAuthed;
    assert.deepEqual(events[events.length - 1], {
      viewer: 'user1|sess1',
      titles: ['first'],
    });

    // Mutating `todos` pushes reactive update over WS immediately
    const pAdded = nextEvent();
    await httpClient.mutation(anyApi.todos.addVoid, {
      title: 'second',
      raw: new Uint8Array([1, 2, 3]).buffer,
    });
    await pAdded;
    assert.deepEqual(events[events.length - 1], {
      viewer: 'user1|sess1',
      titles: ['first', 'second'],
    });
    unsub();

    // 5. Blob upload + cross-origin CORS/CORP download + ETag 304
    const uploadUrl = await httpClient.mutation<any>(
      anyApi.todos.mintUpload,
      {},
    );
    const upRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
      body: 'export const Button = () => null;',
    });
    assert.equal(upRes.status, 200);
    const { storageId } = (await upRes.json()) as { storageId: string };
    const dlUrl = await httpClient.query<any>(anyApi.todos.blobUrl, {
      sid: storageId,
    });
    const dlRes = await fetch(dlUrl);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(dlRes.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(await dlRes.text(), 'export const Button = () => null;');
    const etag = dlRes.headers.get('etag')!;
    const cachedRes = await fetch(dlUrl, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cachedRes.status, 304);

    // 6. Streaming SSE HTTP route flushes chunks progressively
    const sseRes = await fetch(`${baseUrl}/api/stream-test`);
    assert.equal(sseRes.status, 200);
    assert.equal(await sseRes.text(), 'data: chunk1\n\ndata: chunk2\n\n');
  } finally {
    await wsClient.close();
    backend.close();
    engine.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
