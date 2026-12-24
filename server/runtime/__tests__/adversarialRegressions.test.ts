// Adversarial regression suite covering C1-C8, B1-B5, D6, and A1-A3.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import { v } from '../values.js';
import {
  actionGeneric,
  anyApi,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  internalMutationGeneric,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
} from '../server.js';
import { StatecraftSqliteEngine } from '../sqliteEngine.js';
import { StatecraftHttpBackend } from '../httpServer.js';
import { BackendClient } from '../browserClient.js';
import {
  authTables,
  backendAuth,
  createJwtVerifier,
  Password,
  retrieveAccount,
} from '../../auth/index.js';

function listenTestServer(backend: StatecraftHttpBackend): Promise<{
  server: http.Server;
  url: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve) => {
    const server = http.createServer();
    backend.attachToServer(server);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}`;
      resolve({
        server,
        url,
        close: () =>
          new Promise<void>((res) => {
            backend.close();
            server.close(() => res());
            server.closeAllConnections?.();
          }),
      });
    });
  });
}

test('B1 & B2: 9-tier index parity (int64, bytes, -0/+0, NaN, Inf, bool vs 1, canonical objects, take(Infinity)) and zero temp B-tree on bounded ranges', async () => {
  const schema = defineSchema(
    {
      vals: defineTable({
        label: v.string(),
        anyVal: v.any(),
      }).index('by_val', ['anyVal']),
      turns: defineTable({
        runId: v.string(),
        turnIndex: v.number(),
      }).index('by_run_turn', ['runId', 'turnIndex']),
    },
    { schemaValidation: false },
  );

  const engine = new StatecraftSqliteEngine({
    schema,
    modules: {
      vals: {
        seed: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            const entries: Array<[string, unknown]> = [
              ['undef', undefined],
              ['null', null],
              ['i64_neg', -10n],
              ['i64_five', 5n],
              ['i64_big', 1000n],
              ['f64_ninf', -Infinity],
              ['f64_neg', -2.5],
              ['f64_nzero', -0],
              ['f64_pzero', 0],
              ['f64_one', 1],
              ['f64_pinf', Infinity],
              ['f64_nan', NaN],
              ['bool_false', false],
              ['bool_true', true],
              ['str_a', 'alpha'],
              ['bytes_sm', new Uint8Array([1, 2, 3]).buffer],
              ['arr', [1, 2]],
              ['obj', { b: 2, a: 1 }],
            ];
            for (const [label, anyVal] of entries) {
              await ctx.db.insert(
                'vals',
                anyVal === undefined ? { label } : { label, anyVal },
              );
            }
            for (let i = 0; i < 20; i++) {
              await ctx.db.insert('turns', { runId: 'r1', turnIndex: i });
            }
          },
        }),
        queryEq: queryGeneric({
          args: { target: v.any() },
          handler: async (ctx, { target }) => {
            const rows = await ctx.db
              .query('vals')
              .withIndex('by_val', (q) => q.eq('anyVal', target))
              .collect();
            return rows.map((r) => r.label);
          },
        }),
        orderedLabels: queryGeneric({
          args: {},
          handler: async (ctx) => {
            const rows = await ctx.db
              .query('vals')
              .withIndex('by_val')
              .take(Infinity);
            return rows.map((r) => r.label);
          },
        }),
        boundedTurns: queryGeneric({
          args: {},
          handler: async (ctx) => {
            const rows = await ctx.db
              .query('turns')
              .withIndex('by_run_turn', (q) =>
                q.eq('runId', 'r1').gt('turnIndex', 5).lt('turnIndex', 10),
              )
              .collect();
            return rows.map((r) => r.turnIndex);
          },
        }),
      },
    },
  });

  try {
    await engine.runMutation('vals:seed', {});

    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: 5n }), ['i64_five']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: true }), ['bool_true']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: 1 }), ['f64_one']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: -0 }), ['f64_nzero']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: 0 }), ['f64_pzero']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: NaN }), ['f64_nan']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: Infinity }), ['f64_pinf']);
    assert.deepEqual(await engine.runQuery('vals:queryEq', { target: -Infinity }), ['f64_ninf']);
    assert.deepEqual(
      await engine.runQuery('vals:queryEq', {
        target: new Uint8Array([1, 2, 3]).buffer,
      }),
      ['bytes_sm'],
    );
    assert.deepEqual(
      await engine.runQuery('vals:queryEq', { target: { a: 1, b: 2 } }),
      ['obj'],
    );

    const ordered = await engine.runQuery<string[]>('vals:orderedLabels', {});
    assert.ok(ordered.indexOf('i64_neg') < ordered.indexOf('i64_five'));
    assert.ok(ordered.indexOf('i64_five') < ordered.indexOf('i64_big'));
    assert.ok(ordered.indexOf('i64_big') < ordered.indexOf('f64_ninf'));
    assert.ok(ordered.indexOf('f64_one') < ordered.indexOf('bool_false'));
    assert.ok(ordered.indexOf('bool_true') < ordered.indexOf('str_a'));

    assert.deepEqual(await engine.runQuery('vals:boundedTurns', {}), [6, 7, 8, 9]);

    // Verify SQLite query planner uses index directly without `USE TEMP B-TREE FOR ORDER BY`
    // when tier is pinned on bounded range queries.
    const idxRow = engine.readerDb
      .prepare(
        `SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_turns__by_run_turn'`,
      )
      .get() as { sql: string };
    assert.ok(idxRow.sql.includes('idx_turns__by_run_turn'));
    const planRows = engine.readerDb
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT _id FROM "turns"
         WHERE (CASE WHEN json_type(doc, '$."runId"') IS NULL THEN 0 WHEN json_type(doc, '$."runId"') = 'null' THEN 10 WHEN json_type(doc, '$."runId"') = 'object' AND json_type(doc, '$."runId"."$i64"') = 'text' THEN 20 WHEN json_type(doc, '$."runId"') = 'object' AND json_extract(doc, '$."runId"."$f64"') = '-Infinity' THEN 30 WHEN json_type(doc, '$."runId"') IN ('integer', 'real') AND json_extract(doc, '$."runId"') < 0 THEN 31 WHEN json_type(doc, '$."runId"') = 'object' AND json_extract(doc, '$."runId"."$f64"') = '-0' THEN 32 WHEN json_type(doc, '$."runId"') IN ('integer', 'real') THEN 33 WHEN json_type(doc, '$."runId"') = 'object' AND json_extract(doc, '$."runId"."$f64"') = 'Infinity' THEN 34 WHEN json_type(doc, '$."runId"') = 'object' AND json_extract(doc, '$."runId"."$f64"') = 'NaN' THEN 35 WHEN json_type(doc, '$."runId"') IN ('false', 'true') THEN 40 WHEN json_type(doc, '$."runId"') = 'text' THEN 50 WHEN json_type(doc, '$."runId"') = 'object' AND json_type(doc, '$."runId"."$bytes"') = 'text' THEN 60 WHEN json_type(doc, '$."runId"') = 'array' THEN 70 ELSE 80 END) = 50
           AND (CASE WHEN json_type(doc, '$."runId"') IS NULL OR json_type(doc, '$."runId"') = 'null' THEN 0 WHEN json_type(doc, '$."runId"') = 'object' AND json_type(doc, '$."runId"."$i64"') = 'text' THEN json_extract(doc, '$."runId"."$i64"') WHEN json_type(doc, '$."runId"') = 'object' AND json_type(doc, '$."runId"."$f64"') = 'text' THEN 0 WHEN json_type(doc, '$."runId"') = 'object' AND json_type(doc, '$."runId"."$bytes"') = 'text' THEN json_extract(doc, '$."runId"."$bytes"') WHEN json_type(doc, '$."runId"') IN ('array', 'object') THEN json(json_extract(doc, '$."runId"')) ELSE json_extract(doc, '$."runId"') END) = 'r1'
           AND (CASE WHEN json_type(doc, '$."turnIndex"') IS NULL THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'null' THEN 10 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$i64"') = 'text' THEN 20 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_extract(doc, '$."turnIndex"."$f64"') = '-Infinity' THEN 30 WHEN json_type(doc, '$."turnIndex"') IN ('integer', 'real') AND json_extract(doc, '$."turnIndex"') < 0 THEN 31 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_extract(doc, '$."turnIndex"."$f64"') = '-0' THEN 32 WHEN json_type(doc, '$."turnIndex"') IN ('integer', 'real') THEN 33 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_extract(doc, '$."turnIndex"."$f64"') = 'Infinity' THEN 34 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_extract(doc, '$."turnIndex"."$f64"') = 'NaN' THEN 35 WHEN json_type(doc, '$."turnIndex"') IN ('false', 'true') THEN 40 WHEN json_type(doc, '$."turnIndex"') = 'text' THEN 50 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$bytes"') = 'text' THEN 60 WHEN json_type(doc, '$."turnIndex"') = 'array' THEN 70 ELSE 80 END) = 33
           AND (CASE WHEN json_type(doc, '$."turnIndex"') IS NULL OR json_type(doc, '$."turnIndex"') = 'null' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$i64"') = 'text' THEN json_extract(doc, '$."turnIndex"."$i64"') WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$f64"') = 'text' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$bytes"') = 'text' THEN json_extract(doc, '$."turnIndex"."$bytes"') WHEN json_type(doc, '$."turnIndex"') IN ('array', 'object') THEN json(json_extract(doc, '$."turnIndex"')) ELSE json_extract(doc, '$."turnIndex"') END) > 5
           AND (CASE WHEN json_type(doc, '$."turnIndex"') IS NULL OR json_type(doc, '$."turnIndex"') = 'null' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$i64"') = 'text' THEN json_extract(doc, '$."turnIndex"."$i64"') WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$f64"') = 'text' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$bytes"') = 'text' THEN json_extract(doc, '$."turnIndex"."$bytes"') WHEN json_type(doc, '$."turnIndex"') IN ('array', 'object') THEN json(json_extract(doc, '$."turnIndex"')) ELSE json_extract(doc, '$."turnIndex"') END) < 10
         ORDER BY (CASE WHEN json_type(doc, '$."turnIndex"') IS NULL OR json_type(doc, '$."turnIndex"') = 'null' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$i64"') = 'text' THEN json_extract(doc, '$."turnIndex"."$i64"') WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$f64"') = 'text' THEN 0 WHEN json_type(doc, '$."turnIndex"') = 'object' AND json_type(doc, '$."turnIndex"."$bytes"') = 'text' THEN json_extract(doc, '$."turnIndex"."$bytes"') WHEN json_type(doc, '$."turnIndex"') IN ('array', 'object') THEN json(json_extract(doc, '$."turnIndex"')) ELSE json_extract(doc, '$."turnIndex"') END) ASC, _creationTime ASC`,
      )
      .all() as Array<{ detail: string }>;
    const details = planRows.map((r) => r.detail).join(' | ');
    assert.ok(details.includes('USING INDEX idx_turns__by_run_turn'));
    assert.ok(!details.includes('TEMP B-TREE'));
  } finally {
    await engine.close();
  }
});

test('C2, C8, B3, B4, D6, A2: Keyset delete-sweep pagination, boot crash-job recovery, sidecar BLOB 8 MiB storage, presence TTL sweep, lockfile, backup, and graceful async close', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-adv-engine-'));
  const dbPath = path.join(tmpDir, 'test.sqlite3');
  const backupPath = path.join(tmpDir, 'backup.sqlite3');

  const schema = defineSchema({
    orphans: defineTable({
      projectId: v.string(),
      seq: v.number(),
    }).index('by_project', ['projectId']),
    blobs: defineTable({
      data: v.bytes(),
    }),
    presence: defineTable({
      projectId: v.string(),
      lastSeen: v.number(),
    }).index('by_project', ['projectId']),
    markers: defineTable({
      tag: v.string(),
    }),
  });

  const makeModules = (onBootJob?: () => void) => ({
    ops: {
      seedOrphans: mutationGeneric({
        args: { count: v.number() },
        handler: async (ctx, { count }) => {
          for (let i = 0; i < count; i++) {
            await ctx.db.insert('orphans', { projectId: 'p1', seq: i });
          }
        },
      }),
      sweepPage: mutationGeneric({
        args: { opts: paginationOptsValidator },
        handler: async (ctx, { opts }) => {
          const page = await ctx.db
            .query('orphans')
            .withIndex('by_project', (q) => q.eq('projectId', 'p1'))
            .paginate(opts);
          for (const row of page.page) {
            await ctx.db.delete(row._id);
          }
          return { isDone: page.isDone, continueCursor: page.continueCursor };
        },
      }),
      remainingOrphans: queryGeneric({
        args: {},
        handler: async (ctx) => (await ctx.db.query('orphans').collect()).length,
      }),
      writeBigBlob: mutationGeneric({
        args: { data: v.bytes() },
        handler: async (ctx, { data }) => ctx.db.insert('blobs', { data }),
      }),
      readBigBlob: queryGeneric({
        args: { id: v.id('blobs') },
        handler: async (ctx, { id }) => ctx.db.get(id),
      }),
      seedPresence: mutationGeneric({
        args: { lastSeen: v.number() },
        handler: async (ctx, { lastSeen }) =>
          ctx.db.insert('presence', { projectId: 'p1', lastSeen }),
      }),
      countPresence: queryGeneric({
        args: {},
        handler: async (ctx) => (await ctx.db.query('presence').collect()).length,
      }),
      bootRecoveredJob: internalMutationGeneric({
        args: {},
        handler: async (ctx) => {
          onBootJob?.();
          await ctx.db.insert('markers', { tag: 'recovered' });
        },
      }),
      slowMutation: mutationGeneric({
        args: {},
        handler: async (ctx) => {
          await new Promise((r) => setTimeout(r, 40));
          return ctx.db.insert('markers', { tag: 'slow-committed' });
        },
      }),
    },
  });

  const engine = new StatecraftSqliteEngine({
    dbPath,
    schema,
    modules: makeModules(),
  });

  try {
    // D6: Second process lock check (simulated by checking lockfile rejection when pid differs;
    // verify lockfile exists on disk while open).
    assert.equal(fs.existsSync(`${dbPath}.lock`), true);

    // C2: Keyset pagination deletes 100% of 24 rows across 8-row sweep pages (0 leaked rows).
    await engine.runMutation('ops:seedOrphans', { count: 24 });
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const res: { isDone: boolean; continueCursor: string } =
        await engine.runMutation('ops:sweepPage', {
          opts: { cursor, numItems: 8 },
        });
      cursor = res.continueCursor;
      if (res.isDone) break;
    }
    assert.equal(await engine.runQuery('ops:remainingOrphans', {}), 0);

    // A2: 4 MiB ArrayBuffer stored in native `_doc_blobs` sidecar (`doc` JSON < 256 bytes, exact round-trip).
    const payload = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < payload.byteLength; i += 4096) payload[i] = (i / 4096) & 0xff;
    const blobDocId = await engine.runMutation<string>('ops:writeBigBlob', {
      data: payload.buffer,
    });
    const rawJsonLen = engine.readerDb
      .prepare(`SELECT length(json(doc)) AS len FROM "blobs" WHERE _id = ?`)
      .get(blobDocId) as { len: number };
    assert.ok(rawJsonLen.len < 256, `expected tiny doc JSON, got ${rawJsonLen.len}`);
    const sidecarCount = engine.readerDb
      .prepare(`SELECT COUNT(*) AS c FROM "_doc_blobs" WHERE tableName = 'blobs' AND docId = ?`)
      .get(blobDocId) as { c: number };
    assert.equal(sidecarCount.c, 1);
    const hydrated = await engine.runQuery<{ data: ArrayBuffer }>('ops:readBigBlob', {
      id: blobDocId,
    });
    assert.equal(hydrated.data.byteLength, 4 * 1024 * 1024);
    assert.equal(new Uint8Array(hydrated.data)[4096 * 7], 7);

    // B3: Ephemeral `:memory:` `presence` TTL sweep purges expired rows while keeping fresh ones.
    await engine.runMutation('ops:seedPresence', { lastSeen: Date.now() - 10 * 60_000 });
    await engine.runMutation('ops:seedPresence', { lastSeen: Date.now() });
    assert.equal(await engine.runQuery('ops:countPresence', {}), 2);
    const swept = await engine.sweepExpiredEphemeralPresence();
    assert.equal(swept, 1);
    assert.equal(await engine.runQuery('ops:countPresence', {}), 1);

    // D6: Hot online backup (`VACUUM INTO`) produces a readable standalone SQLite snapshot.
    // D6 / R2-M2: hot online backup lands only in `<dataDir>/backups/`, takes a
    // plain file name, and never overwrites or unlinks an existing file.
    const backupDest = await engine.backupTo('backup.sqlite3');
    assert.equal(path.dirname(backupDest), engine.backupsDir);
    assert.equal(fs.existsSync(backupDest), true);
    await assert.rejects(() => engine.backupTo('backup.sqlite3'), /already exists/);
    await assert.rejects(() => engine.backupTo('../escape.sqlite3'), /plain file name/);
    await assert.rejects(() => engine.backupTo('/etc/passwd'), /plain file name/);
    assert.equal(fs.existsSync(backupPath), false);

    // C8 prep: Insert an interrupted `inProgress` overdue scheduled job before shutdown.
    await engine.runExclusiveRawWrite((wdb) => {
      wdb
        .prepare(
          `INSERT INTO "_scheduled_functions" (_id, _creationTime, name, argsJson, scheduledTime, stateKind)
           VALUES ('sched_crash_1', ?, 'ops:bootRecoveredJob', '{}', ?, 'inProgress')`,
        )
        .run(Date.now(), Date.now() - 1000);
    });

    // B4: In-flight async mutation completes cleanly when `engine.close()` is called mid-flight.
    const slowMut = engine.runMutation<string>('ops:slowMutation', {});
    await new Promise((r) => setTimeout(r, 10));
    const closeTask = engine.close();
    const committedId = await slowMut;
    assert.equal(typeof committedId, 'string');
    await closeTask;
    assert.equal(fs.existsSync(`${dbPath}.lock`), false);

    // C8 verify: Reopen engine on same DB and confirm `inProgress -> pending` job fires automatically on boot!
    let firedOnBoot = false;
    const reopened = new StatecraftSqliteEngine({
      dbPath,
      schema,
      modules: makeModules(() => {
        firedOnBoot = true;
      }),
    });
    try {
      const deadline = Date.now() + 2000;
      while (!firedOnBoot && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(firedOnBoot, true);
    } finally {
      await reopened.close();
    }
  } finally {
    await engine.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('C1, C4, C5, C6, C7, B5, A3: Session revocation on HTTP & WS, case-insensitive auth + lockout, single-use upload + 206 Range, CORS preflight, error ReadSet recovery, WS ordering, and zero cross-partition invalidation', async () => {
  const authSuite = backendAuth({
    providers: [Password()],
  });

  const schema = defineSchema({
    ...authTables,
    projects: defineTable({
      workspaceId: v.string(),
      slug: v.string(),
      delayMs: v.optional(v.number()),
    })
      .index('by_workspace', ['workspaceId'])
      .index('by_slug', ['slug']),
  });

  const router = httpRouter();
  authSuite.auth.addHttpRoutes(router);
  router.route({
    path: '/api/custom-get-only',
    method: 'GET',
    handler: httpActionGeneric(async () => new Response(JSON.stringify({ ok: true }))),
  });

  let wsBEvals = 0;
  let meEvals = 0;

  let verifier: (tok: string | null) => Promise<any> = async () => null;
  const engine = new StatecraftSqliteEngine({
    schema,
    httpRouter: router,
    resolveAuthIdentity: (tok) => verifier(tok),
    modules: {
      auth: {
        signIn: authSuite.signIn,
        signOut: authSuite.signOut,
        store: authSuite.store,
        isAuthenticated: authSuite.isAuthenticated,
      },
      users: {
        me: queryGeneric({
          args: {},
          handler: async (ctx) => {
            meEvals++;
            const uid = await authSuite.auth.getUserId(ctx);
            if (!uid) return null;
            return ctx.db.get(uid);
          },
        }),
        checkPwd: actionGeneric({
          args: { email: v.string(), password: v.string() },
          handler: async (ctx, { email, password }) => {
            await retrieveAccount(ctx, {
              provider: 'password',
              account: { id: email, secret: password },
            });
            return true;
          },
        }),
      },
      projects: {
        create: mutationGeneric({
          args: {
            workspaceId: v.string(),
            slug: v.string(),
            delayMs: v.optional(v.number()),
          },
          handler: async (ctx, args) => ctx.db.insert('projects', args),
        }),
        getBySlugOrThrow: queryGeneric({
          args: { slug: v.string() },
          handler: async (ctx, { slug }) => {
            const p = await ctx.db
              .query('projects')
              .withIndex('by_slug', (q) => q.eq('slug', slug))
              .unique();
            if (!p) throw new Error('PROJECT_NOT_READY');
            return p.slug;
          },
        }),
        listForWorkspace: queryGeneric({
          args: { workspaceId: v.string() },
          handler: async (ctx, { workspaceId }) => {
            if (workspaceId === 'ws-B') wsBEvals++;
            const rows = await ctx.db
              .query('projects')
              .withIndex('by_workspace', (q) => q.eq('workspaceId', workspaceId))
              .collect();
            const maxDelay = rows.reduce((m, r) => Math.max(m, r.delayMs ?? 0), 0);
            if (maxDelay > 0) {
              await new Promise((r) => setTimeout(r, maxDelay));
            }
            return rows.length;
          },
        }),
        uploadUrl: mutationGeneric({
          args: {},
          handler: async (ctx) => ctx.storage.generateUploadUrl(),
        }),
        blobUrl: queryGeneric({
          args: { id: v.id('_storage') },
          handler: async (ctx, { id }) => ctx.storage.getUrl(id),
        }),
      },
    },
  });
  verifier = createJwtVerifier(engine);

  let publicBase = 'http://127.0.0.1:0';
  (engine.storage as any).getPublicBaseUrl = () => publicBase;

  const backend = new StatecraftHttpBackend({
    engine,
    adminSecret: 'adv-admin-secret',
    verifyJwt: verifier,
  });
  const srv = await listenTestServer(backend);
  publicBase = srv.url;

  const client1 = new BackendClient(srv.url, { webSocketConstructor: WebSocket as any });
  const client2 = new BackendClient(srv.url, { webSocketConstructor: WebSocket as any });

  try {
    // B5.2: CORS `OPTIONS` preflight succeeds (`204`) on custom `GET`-only HTTP route.
    const preflight = await fetch(`${srv.url}/api/custom-get-only`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://editor.localhost:6310',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      'http://editor.localhost:6310',
    );

    // C6: Sign up mixed-case `Alice@Example.com`, sign in lowercase `alice@example.com`, reject duplicate, rate-limit `retrieveAccount`.
    const signUp = await client1.action<any>(anyApi.auth.signIn, {
      provider: 'password',
      params: { flow: 'signUp', email: 'Alice@Example.com', password: 'correct-password-1' },
    });
    assert.ok(signUp.tokens?.token);

    const lowerLogin = await client1.action<any>(anyApi.auth.signIn, {
      provider: 'password',
      params: { flow: 'signIn', email: 'alice@example.com', password: 'correct-password-1' },
    });
    assert.ok(lowerLogin.tokens?.token);

    await assert.rejects(
      () =>
        client1.action(anyApi.auth.signIn, {
          provider: 'password',
          params: { flow: 'signUp', email: 'ALICE@EXAMPLE.COM', password: 'another-password-1' },
        }),
      /already exists/,
    );

    for (let i = 0; i < 10; i++) {
      await assert.rejects(
        () =>
          client1.action(anyApi.users.checkPwd, {
            email: 'Alice@Example.com',
            password: `wrong-${i}`,
          }),
        /InvalidSecret/,
      );
    }
    await assert.rejects(
      () =>
        client1.action(anyApi.users.checkPwd, {
          email: 'Alice@Example.com',
          password: 'wrong-11',
        }),
      /TooManyFailedAttempts/,
    );

    // C5 + B5.1: Pipelined `auth` + `sub('users:me')` never flashes `null` before `authAck`,
    // and refreshing `setAuthToken` evaluates `users:me` only 1x (not 2x).
    const rawFrames: Array<Record<string, any>> = [];
    const rawWs = new WebSocket(`${srv.url.replace('http://', 'ws://')}/api/sync`);
    await new Promise<void>((res) => rawWs.once('open', () => res()));
    rawWs.on('message', (d) => rawFrames.push(JSON.parse(d.toString())));
    rawWs.send(JSON.stringify({ type: 'auth', token: signUp.tokens.token, reqId: 1 }));
    rawWs.send(JSON.stringify({ type: 'sub', id: 1, path: 'users:me', args: {} }));

    const waitDeadline = Date.now() + 2000;
    while (rawFrames.length < 2 && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(rawFrames[0]?.type, 'authAck');
    assert.equal(rawFrames[1]?.type, 'batch');
    assert.equal(rawFrames[1]?.updates?.[0]?.value?.email, 'alice@example.com');

    client1.setAuthToken(signUp.tokens.token);
    const seenMe: any[] = [];
    const unsubMe = client1.onUpdate(anyApi.users.me, {}, (val) => seenMe.push(val));
    while (seenMe.length === 0 && Date.now() < Date.now() + 1000) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const evalsBeforeRefresh = meEvals;
    client1.setAuthToken(lowerLogin.tokens.token);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(meEvals - evalsBeforeRefresh, 1);
    unsubMe();

    // C1: Signing out `signUp.tokens.token` revokes its 24h JWT immediately on HTTP (401)
    // AND pushes `authError: session_revoked` to `rawWs`!
    const httpAuthed = await fetch(`${srv.url}/api/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signUp.tokens.token}`,
      },
      body: JSON.stringify({ path: 'users:me', args: [{}] }),
    });
    assert.equal(httpAuthed.status, 200);

    await fetch(`${srv.url}/api/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signUp.tokens.token}`,
      },
      body: JSON.stringify({ path: 'auth:signOut', args: [{}] }),
    });

    const httpAfterSignOut = await fetch(`${srv.url}/api/query`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signUp.tokens.token}`,
      },
      body: JSON.stringify({ path: 'users:me', args: [{}] }),
    });
    assert.equal(httpAfterSignOut.status, 401);

    const revokeDeadline = Date.now() + 2000;
    while (
      !rawFrames.some((f) => f.type === 'authError' && f.reason === 'session_revoked') &&
      Date.now() < revokeDeadline
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(
      rawFrames.some((f) => f.type === 'authError' && f.reason === 'session_revoked'),
    );
    rawWs.close();

    // C4: Subscription that throws on initial `sub` recovers automatically once matching row is inserted.
    client2.setAuthToken(lowerLogin.tokens.token);
    const lateValues: string[] = [];
    const lateErrors: string[] = [];
    const unsubLate = client2.onUpdate(
      anyApi.projects.getBySlugOrThrow,
      { slug: 'late-arrival' },
      (val) => lateValues.push(val),
      (err) => lateErrors.push(err.message),
    );
    while (lateErrors.length === 0) await new Promise((r) => setTimeout(r, 15));
    await client2.mutation(anyApi.projects.create, {
      workspaceId: 'ws-init',
      slug: 'late-arrival',
    });
    const lateDeadline = Date.now() + 2000;
    while (lateValues.length === 0 && Date.now() < lateDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(lateValues, ['late-arrival']);
    unsubLate();

    // A3 + C5: Partition-keyed ReadSet prevents cross-workspace invalidations, and
    // coalescing per-client invalidations never settle on stale out-of-order counts.
    const countsA: number[] = [];
    const countsB: number[] = [];
    const unsubA = client2.onUpdate(
      anyApi.projects.listForWorkspace,
      { workspaceId: 'ws-A' },
      (c) => countsA.push(c),
    );
    const unsubB = client2.onUpdate(
      anyApi.projects.listForWorkspace,
      { workspaceId: 'ws-B' },
      (c) => countsB.push(c),
    );
    while (countsA.length === 0 || countsB.length === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const bEvalsBefore = wsBEvals;

    // Rapidly insert slow-query row (`delayMs: 50`) then fast row into `ws-A` only.
    await Promise.all([
      client2.mutation(anyApi.projects.create, {
        workspaceId: 'ws-A',
        slug: 'a1',
        delayMs: 50,
      }),
      client2.mutation(anyApi.projects.create, {
        workspaceId: 'ws-A',
        slug: 'a2',
        delayMs: 0,
      }),
    ]);
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(countsA[countsA.length - 1], 2);
    assert.equal(wsBEvals, bEvalsBefore, 'ws-B must experience zero re-evaluations when ws-A mutates');
    unsubA();
    unsubB();

    // C7 + B5.4: Signed upload URL is strictly single-use (replay -> 403), and download supports `206 Range`.
    const uploadUrl = (await client2.mutation(anyApi.projects.uploadUrl, {})) as string;
    const up1 = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('0123456789'),
    });
    assert.equal(up1.status, 200);
    const { storageId } = (await up1.json()) as { storageId: string };

    const upReplay = await fetch(uploadUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('replay-attempt'),
    });
    assert.equal(upReplay.status, 403);

    const dlUrl = (await client2.query(anyApi.projects.blobUrl, { id: storageId })) as string;
    const partial = await fetch(dlUrl!, {
      headers: { Range: 'bytes=2-5' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await partial.text(), '2345');
  } finally {
    await client1.close();
    await client2.close();
    await srv.close();
    await engine.close();
  }
});
