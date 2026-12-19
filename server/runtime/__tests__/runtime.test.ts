import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConvexError,
  convexToJson,
  jsonToConvex,
  mintDocumentId,
  normalizeIdForTable,
  v,
} from '../values.js';
import {
  actionGeneric,
  anyApi,
  defineSchema,
  defineTable,
  getFunctionName,
  httpActionGeneric,
  httpRouter,
  internalMutationGeneric,
  mutationGeneric,
  paginationOptsValidator,
  queryGeneric,
} from '../server.js';
import { StatecraftSqliteEngine } from '../sqliteEngine.js';
import { HOUR, RateLimiter } from '../rateLimiter.js';

const testSchema = defineSchema({
  items: defineTable({
    name: v.string(),
    tag: v.optional(v.string()),
    nullableNote: v.optional(v.union(v.string(), v.null())),
    active: v.optional(v.boolean()),
    payload: v.optional(v.bytes()),
    nested: v.optional(
      v.object({
        dsId: v.string(),
        compName: v.string(),
        err: v.optional(v.string()),
      }),
    ),
  })
    .index('by_tag', ['tag'])
    .index('by_nullable', ['nullableNote'])
    .index('by_active', ['active'])
    .index('by_nested', ['nested.dsId', 'nested.compName']),
  auditLog: defineTable({
    event: v.string(),
  }),
});

test('validators, IDs, and wire codec enforce exact contracts', () => {
  const projId = mintDocumentId('projects');
  assert.match(projId, /^[a-z0-9]{26}$/);
  assert.equal(normalizeIdForTable('projects', projId), projId);
  assert.equal(normalizeIdForTable('designSystems', projId), null);
  assert.equal(normalizeIdForTable('designSystems', 'shadcn'), null);

  // ArrayBuffer <-> {"$bytes": "..."} round-trip
  const bytes = new Uint8Array([1, 2, 3, 254, 255]).buffer;
  const wire = convexToJson({ bytes, count: 5 }) as Record<string, unknown>;
  assert.deepEqual(wire, { bytes: { $bytes: 'AQID/v8=' }, count: 5 });
  const decoded = jsonToConvex(wire) as { bytes: ArrayBuffer; count: number };
  assert.ok(decoded.bytes instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(decoded.bytes)], [1, 2, 3, 254, 255]);

  // Reject $-prefixed user keys
  assert.throws(() => convexToJson({ $bad: 1 }), /starts with "\$"/);

  // Exact Rust CLI version-skew substring on extra fields
  const objVal = v.object({ known: v.string() });
  assert.throws(
    () => objVal.validate({ known: 'ok', legacyExtra: 123 }),
    /ArgumentValidationError: Object contains extra field `legacyExtra`/,
  );

  // ConvexError carries data
  const err = new ConvexError({ code: 'NOT_FOUND', resource: 'project' });
  assert.ok(err instanceof ConvexError);
  assert.deepEqual(err.data, { code: 'NOT_FOUND', resource: 'project' });

  // Proxy function references
  assert.equal(getFunctionName(anyApi.projects.listForWorkspace), 'projects:listForWorkspace');
  assert.equal(
    getFunctionName(anyApi.builtin.gallery.arcoDesign.meta),
    'builtin/gallery/arcoDesign:meta',
  );
});

test('dual-handle WAL MVCC prevents dirty reads and avoids single-thread self-deadlock', async () => {
  let releasePause!: () => void;
  let reachedMidTx!: () => void;
  const midTxPromise = new Promise<void>((r) => {
    reachedMidTx = r;
  });
  const pausePromise = new Promise<void>((r) => {
    releasePause = r;
  });

  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    modules: {
      items: {
        list: queryGeneric({
          args: {},
          handler: async (ctx) => ctx.db.query('items').collect(),
        }),
        slowInsertThenAbort: mutationGeneric({
          args: { shouldFail: v.boolean() },
          handler: async (ctx, { shouldFail }) => {
            await ctx.db.insert('items', { name: 'in-flight' });
            reachedMidTx();
            await pausePromise;
            if (shouldFail) throw new Error('abort-tx');
          },
        }),
      },
    },
  });

  try {
    // 1. Start slow mutation that pauses mid-transaction, then rolls back
    const mutTask = engine.runMutation('items:slowInsertThenAbort', {
      shouldFail: true,
    });
    await midTxPromise;

    // Concurrent query on readerDb MUST see 0 rows (no dirty read!) and MUST NOT deadlock
    const duringTx = await engine.runQuery<unknown[]>('items:list', {});
    assert.equal(duringTx.length, 0);

    releasePause();
    await assert.rejects(mutTask, /abort-tx/);

    const afterRollback = await engine.runQuery<unknown[]>('items:list', {});
    assert.equal(afterRollback.length, 0);
  } finally {
    engine.close();
  }
});

test('nested runMutation uses SAVEPOINT so caught child errors roll back cleanly', async () => {
  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    modules: {
      items: {
        childFail: internalMutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.db.insert('auditLog', { event: 'should-rollback' });
            throw new Error('child-boom');
          },
        }),
        parentCatch: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.db.insert('items', { name: 'kept' });
            try {
              await ctx.runMutation(anyApi.items.childFail, {});
            } catch {
              // Caught by parent!
            }
            await ctx.db.insert('auditLog', { event: 'parent-kept' });
          },
        }),
        readAll: queryGeneric({
          args: {},
          handler: async (ctx) => ({
            items: await ctx.db.query('items').collect(),
            logs: await ctx.db.query('auditLog').collect(),
          }),
        }),
      },
    },
  });

  try {
    await engine.runMutation('items:parentCatch', {});
    const res = await engine.runQuery<{
      items: Array<{ name: string }>;
      logs: Array<{ event: string }>;
    }>('items:readAll', {});
    assert.deepEqual(
      res.items.map((i) => i.name),
      ['kept'],
    );
    assert.deepEqual(
      res.logs.map((l) => l.event),
      ['parent-kept'],
    );
  } finally {
    engine.close();
  }
});

test('undefined vs null indexes, nested dot-paths, bytes storage, patch undefined deletion, monotonic _creationTime, for-await, and pagination', async () => {
  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    modules: {
      items: {
        seed: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            const b = new Uint8Array([9, 8, 7]).buffer;
            const id1 = await ctx.db.insert('items', {
              name: 'missing-fields',
              payload: b,
            });
            const id2 = await ctx.db.insert('items', {
              name: 'explicit-null',
              tag: 'alpha',
              nullableNote: null,
              active: false,
              nested: { dsId: 'ds1', compName: 'Button', err: 'bad' },
            });
            const id3 = await ctx.db.insert('items', {
              name: 'populated',
              tag: 'alpha',
              nullableNote: 'hello',
              active: true,
              nested: { dsId: 'ds1', compName: 'Card' },
            });
            return { id1, id2, id3 };
          },
        }),
        clearFields: mutationGeneric({
          args: { id: v.id('items') },
          handler: async (ctx, { id }) => {
            const doc = await ctx.db.get(id);
            assert.ok(doc);
            await ctx.db.patch(id, {
              tag: undefined,
              nested: doc.nested
                ? { ...doc.nested, err: undefined }
                : undefined,
            });
          },
        }),
        mutateDuringForAwait: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            let count = 0;
            for await (const row of ctx.db.query('items')) {
              await ctx.db.patch(row._id, { active: true });
              count++;
            }
            return count;
          },
        }),
        checks: queryGeneric({
          args: { id1: v.id('items'), id2: v.id('items') },
          handler: async (ctx, { id1, id2 }) => {
            const d1 = await ctx.db.get(id1);
            const d2 = await ctx.db.get(id2);

            // Undefined vs explicit null discrimination
            const missingNote = await ctx.db
              .query('items')
              .withIndex('by_nullable', (q) => q.eq('nullableNote', undefined))
              .collect();
            const nullNote = await ctx.db
              .query('items')
              .withIndex('by_nullable', (q) => q.eq('nullableNote', null))
              .collect();

            // Nested dot-path index lookup
            const button = await ctx.db
              .query('items')
              .withIndex('by_nested', (q) =>
                q.eq('nested.dsId', 'ds1').eq('nested.compName', 'Button'),
              )
              .unique();

            // Exclusive `_creationTime` watermark
            const afterFirst = await ctx.db
              .query('items')
              .withIndex('by_creation_time', (q) =>
                q.gt('_creationTime', d1!._creationTime),
              )
              .collect();

            return {
              d1Bytes: d1?.payload ? [...new Uint8Array(d1.payload)] : null,
              d2HasTag: 'tag' in (d2 ?? {}),
              d2NestedHasErr: 'err' in ((d2?.nested as Record<string, unknown>) ?? {}),
              missingNoteNames: missingNote.map((r) => r.name),
              nullNoteNames: nullNote.map((r) => r.name),
              buttonName: button?.name ?? null,
              afterFirstCount: afterFirst.length,
              strictlyIncreasing:
                d1!._creationTime < d2!._creationTime,
            };
          },
        }),
        testUniqueThrows: queryGeneric({
          args: {},
          handler: async (ctx) =>
            ctx.db
              .query('items')
              .withIndex('by_active', (q) => q.eq('active', true))
              .unique(),
        }),
        page: queryGeneric({
          args: { opts: paginationOptsValidator },
          handler: async (ctx, { opts }) =>
            ctx.db.query('items').order('asc').paginate(opts),
        }),
      },
    },
  });

  try {
    const { id1, id2 } = await engine.runMutation<{
      id1: any;
      id2: any;
      id3: any;
    }>('items:seed', {});

    await engine.runMutation('items:clearFields', { id: id2 });

    const res = await engine.runQuery<any>('items:checks', { id1, id2 });
    assert.deepEqual(res.d1Bytes, [9, 8, 7]);
    assert.equal(res.d2HasTag, false);
    assert.equal(res.d2NestedHasErr, false);
    assert.deepEqual(res.missingNoteNames, ['missing-fields']);
    assert.deepEqual(res.nullNoteNames, ['explicit-null']);
    assert.equal(res.buttonName, 'explicit-null');
    assert.equal(res.afterFirstCount, 2);
    assert.equal(res.strictlyIncreasing, true);

    const updatedCount = await engine.runMutation<number>(
      'items:mutateDuringForAwait',
      {},
    );
    assert.equal(updatedCount, 3);

    await assert.rejects(
      engine.runQuery('items:testUniqueThrows', {}),
      /expected at most 1 document/,
    );

    const p1 = await engine.runQuery<any>('items:page', {
      opts: { numItems: 2, cursor: null },
    });
    assert.equal(p1.page.length, 2);
    assert.equal(p1.isDone, false);
    const p2 = await engine.runQuery<any>('items:page', {
      opts: { numItems: 2, cursor: p1.continueCursor },
    });
    assert.equal(p2.page.length, 1);
    assert.equal(p2.isDone, true);
  } finally {
    engine.close();
  }
});

test('transactional scheduler, storage delete rollback, rate limiter, and HTTP auth propagation', async () => {
  const limiter = new RateLimiter();
  const router = httpRouter();
  router.route({
    pathPrefix: '/api/echo/',
    method: 'GET',
    handler: httpActionGeneric(async (ctx, req) => {
      const who = await ctx.runQuery(anyApi.jobs.whoami, {});
      return new Response(
        JSON.stringify({ who, tail: new URL(req.url).pathname }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }),
  });

  let jobSignalResolve!: () => void;
  const jobRanPromise = new Promise<void>((r) => {
    jobSignalResolve = r;
  });

  const engine = new StatecraftSqliteEngine({
    schema: testSchema,
    httpRouter: router,
    resolveAuthIdentity: async (bearer) =>
      bearer === 'valid-jwt'
        ? {
            tokenIdentifier: 'local|u1',
            subject: 'u1|s1',
            issuer: 'http://localhost',
          }
        : null,
    modules: {
      jobs: {
        whoami: queryGeneric({
          args: {},
          handler: async (ctx) => {
            const id = await ctx.auth.getUserIdentity();
            return id?.subject ?? null;
          },
        }),
        recordJob: internalMutationGeneric({
          args: { label: v.string() },
          handler: async (ctx, { label }) => {
            await ctx.db.insert('auditLog', { event: label });
            if (label === 'committed-job') jobSignalResolve();
          },
        }),
        scheduleAndThrow: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.scheduler.runAfter(0, anyApi.jobs.recordJob, {
              label: 'rolled-back-job',
            });
            throw new Error('tx-failed');
          },
        }),
        scheduleAndCommit: mutationGeneric({
          args: {},
          handler: async (ctx) => {
            await ctx.scheduler.runAfter(0, anyApi.jobs.recordJob, {
              label: 'committed-job',
            });
          },
        }),
        deleteBlobAndThrow: mutationGeneric({
          args: { sid: v.id('_storage') },
          handler: async (ctx, { sid }) => {
            await ctx.storage.delete(sid);
            throw new Error('keep-blob');
          },
        }),
        checkRateLimit: mutationGeneric({
          args: { key: v.string() },
          handler: async (ctx, { key }) =>
            limiter.limit(ctx, 'uploads', {
              key,
              config: {
                kind: 'token bucket',
                rate: 2,
                period: HOUR,
                capacity: 2,
              },
            }),
        }),
        listLogsAndStorage: queryGeneric({
          args: {},
          handler: async (ctx) => ({
            logs: await ctx.db.query('auditLog').collect(),
            blobs: await ctx.db.system
              .query('_storage')
              .withIndex('by_creation_time', (q) => q.gte('_creationTime', 0))
              .collect(),
          }),
        }),
        storeBlobAction: actionGeneric({
          args: { text: v.string() },
          handler: async (ctx, { text }) => {
            const sid = await ctx.storage.store(
              new Blob([text], { type: 'text/plain' }),
            );
            const blob = await ctx.storage.get(sid);
            return { sid, readBack: blob ? await blob.text() : null };
          },
        }),
      },
    },
  });

  try {
    // 1. Rolled-back mutation MUST NOT fire scheduled job
    await assert.rejects(
      engine.runMutation('jobs:scheduleAndThrow', {}),
      /tx-failed/,
    );
    await engine.runMutation('jobs:scheduleAndCommit', {});
    await jobRanPromise;

    // 2. Rolled-back mutation MUST NOT delete storage blob from DB or disk
    const { sid, readBack } = await engine.runAction<{
      sid: any;
      readBack: string | null;
    }>('jobs:storeBlobAction', { text: 'hello-storage' });
    assert.equal(readBack, 'hello-storage');

    await assert.rejects(
      engine.runMutation('jobs:deleteBlobAndThrow', { sid }),
      /keep-blob/,
    );

    const state = await engine.runQuery<{
      logs: Array<{ event: string }>;
      blobs: Array<{ _id: string }>;
    }>('jobs:listLogsAndStorage', {});
    assert.deepEqual(
      state.logs.map((l) => l.event),
      ['committed-job'],
    );
    assert.deepEqual(
      state.blobs.map((b) => b._id),
      [sid],
    );

    // 3. Rate limiter allows 2 then blocks 3rd
    assert.equal(
      (await engine.runMutation<any>('jobs:checkRateLimit', { key: 'u1' })).ok,
      true,
    );
    assert.equal(
      (await engine.runMutation<any>('jobs:checkRateLimit', { key: 'u1' })).ok,
      true,
    );
    assert.equal(
      (await engine.runMutation<any>('jobs:checkRateLimit', { key: 'u1' })).ok,
      false,
    );

    // 4. HTTP action prefix match + Bearer JWT propagation into child runQuery
    const httpRes = await engine.runHttpAction(
      new Request('http://localhost/api/echo/bundle.js', {
        method: 'GET',
        headers: { Authorization: 'Bearer valid-jwt' },
      }),
    );
    assert.ok(httpRes);
    assert.deepEqual(await httpRes.json(), {
      who: 'u1|s1',
      tail: '/api/echo/bundle.js',
    });
  } finally {
    engine.close();
  }
});

test('Ephemeral presence table operates purely in RAM without SQLite disk DDL while emitting commits and rolling back atomically', async () => {
  const schema = defineSchema({
    projects: defineTable({ name: v.string() }),
    presence: defineTable({
      projectId: v.id('projects'),
      sessionId: v.string(),
      x: v.number(),
    }).index('by_project_and_session', ['projectId', 'sessionId']),
  });

  const engine = new StatecraftSqliteEngine({
    schema,
    modules: {
      presence: {
        seedProject: mutationGeneric({
          args: { name: v.string() },
          handler: async (ctx, { name }) => ctx.db.insert('projects', { name }),
        }),
        heartbeat: mutationGeneric({
          args: {
            projectId: v.id('projects'),
            sessionId: v.string(),
            x: v.number(),
            shouldThrow: v.optional(v.boolean()),
          },
          handler: async (ctx, { projectId, sessionId, x, shouldThrow }) => {
            const existing = await ctx.db
              .query('presence')
              .withIndex('by_project_and_session', (q) =>
                q.eq('projectId', projectId).eq('sessionId', sessionId),
              )
              .unique();
            const id = existing
              ? (await ctx.db.patch(existing._id, { x }), existing._id)
              : await ctx.db.insert('presence', { projectId, sessionId, x });
            if (shouldThrow) {
              throw new Error('simulated rollback');
            }
            return id;
          },
        }),
        forProject: queryGeneric({
          args: { projectId: v.id('projects') },
          handler: async (ctx, { projectId }) =>
            ctx.db
              .query('presence')
              .withIndex('by_project_and_session', (q) =>
                q.eq('projectId', projectId),
              )
              .collect(),
        }),
      },
    },
  });

  try {
    // Confirm `presence` does not exist on the disk SQLite handle (`writerDb`), only in `ephemeralDb`.
    const diskPresenceTable = engine.writerDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'presence'`)
      .get();
    assert.equal(diskPresenceTable, undefined);

    const memPresenceTable = engine.ephemeralDb
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'presence'`)
      .get() as { name: string } | undefined;
    assert.equal(memPresenceTable?.name, 'presence');

    const committedTables: string[] = [];
    engine.onCommit((ws) => {
      for (const t of ws.tables) committedTables.push(t);
    });

    const projectId = await engine.runMutation<any>('presence:seedProject', {
      name: 'Canvas',
    });

    await engine.runMutation('presence:heartbeat', {
      projectId,
      sessionId: 'sess-1',
      x: 42,
    });
    assert.ok(committedTables.includes('presence'));

    // Failed mutation rolls back ephemeral state atomically.
    await assert.rejects(
      () =>
        engine.runMutation('presence:heartbeat', {
          projectId,
          sessionId: 'sess-1',
          x: 999,
          shouldThrow: true,
        }),
      /simulated rollback/,
    );

    const rows = await engine.runQuery<any[]>('presence:forProject', {
      projectId,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].x, 42);
  } finally {
    engine.close();
  }
});
