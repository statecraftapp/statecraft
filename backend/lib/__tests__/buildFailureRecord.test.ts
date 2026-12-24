// The Backend functions that record a failed build and the queries that read
// it, run through their real handlers against an in-memory database.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  _cleanStoredBuildText,
  get,
  getMetaBySlug,
  listSlimForWorkspace,
  recordBuildState,
  updateStatus,
} from '../../designSystems';
import { uninstallGalleryEntry } from '../../designSystemGallery';
import { cascadeDeleteWorkspace } from '../../workspaces';

type Doc = Record<string, unknown> & { _id: string };

/** An in-memory `ctx.db` with the index lookups these handlers use. */
function fakeCtx(tables: Record<string, Doc[]>) {
  let caller: string | null = null;
  let nextId = 1;
  const scheduled: Array<{ args: unknown }> = [];
  const all = () => Object.values(tables).flat();
  const db = {
    get: async (id: string) => all().find((d) => d._id === id) ?? null,
    insert: async (table: string, fields: Record<string, unknown>) => {
      const doc: Doc = { _id: `${table}${nextId++}`, _creationTime: 1 };
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) doc[k] = structuredClone(v);
      (tables[table] ??= []).push(doc);
      return doc._id;
    },
    delete: async (id: string) => {
      for (const rows of Object.values(tables)) {
        const i = rows.findIndex((d) => d._id === id);
        if (i >= 0) rows.splice(i, 1);
      }
    },
    patch: async (id: string, fields: Record<string, unknown>) => {
      const doc = all().find((d) => d._id === id);
      if (!doc) assert.fail(`no ${id}`);
      for (const [k, v] of Object.entries(fields)) {
        if (v === undefined) delete doc[k];
        else doc[k] = structuredClone(v);
      }
    },
    query: (table: string) => {
      let rows = tables[table] ?? [];
      const chain = {
        withIndex: (_index: string, range?: (q: unknown) => unknown) => {
          const eqs: Array<[string, unknown]> = [];
          const q = {
            eq: (field: string, value: unknown) => {
              eqs.push([field, value]);
              return q;
            },
          };
          range?.(q);
          rows = rows.filter((r) => eqs.every(([f, v]) => r[f] === v));
          return chain;
        },
        collect: async () => rows,
        unique: async () => rows[0] ?? null,
        first: async () => rows[0] ?? null,
        // The cursor is the index of the next row.
        paginate: async ({ cursor, numItems }: { cursor: string | null; numItems: number }) => {
          const start = cursor ? Number(cursor) : 0;
          const end = start + numItems;
          return { page: rows.slice(start, end), isDone: end >= rows.length, continueCursor: String(end) };
        },
      };
      return chain;
    },
  };
  const ctx = {
    db,
    scheduler: {
      runAfter: async (_ms: number, _fn: unknown, args: unknown) => {
        scheduled.push({ args });
      },
    },
    auth: {
      getUserIdentity: async () => (caller ? { subject: `${caller}|session`, tokenIdentifier: caller } : null),
    },
  };
  return {
    ctx,
    scheduled,
    as(userId: string | null) {
      caller = userId;
      return ctx;
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (fn: unknown, ctx: unknown, args: unknown): Promise<any> =>
  (fn as { _handler: (c: unknown, a: unknown) => Promise<unknown> })._handler(ctx, args);

const WS = 'ws1';
const DS = 'ds1';
const ANA = 'userAna';
const BEN = 'userBen';

function setup(row: Partial<Doc> = {}) {
  const ds: Doc = {
    _id: DS,
    _creationTime: 1,
    workspaceId: WS,
    name: 'UI',
    slug: 'ui',
    updatedAt: 1,
    ...row,
  };
  const db = fakeCtx({
    designSystems: [ds],
    workspaceMembers: [
      { _id: 'm1', workspaceId: WS, userId: ANA, role: 'editor' },
      { _id: 'm2', workspaceId: WS, userId: BEN, role: 'editor' },
    ],
    personalDevServers: [],
    memberBuildFailures: [],
  });
  return { ds, ...db };
}

const refused = {
  title: '`statecraft.yaml` is not valid',
  detail:
    'manifest at /Users/ana/code/app/statecraft.yaml: `node.version` must be in quotes.\n' +
    'fetch https://x-access-token:ghs_abc123secret@github.com/acme/ui.git failed',
  suggestion: 'Check /Users/Ana Smith/code/app/statecraft.yaml',
  logPath: '/Users/ana/code/app/.statecraft-live-build/ui/build.log',
};

async function fail(ctx: unknown, completedAtMs: number) {
  await run(recordBuildState, ctx, {
    designSystemId: DS,
    update: { kind: 'starting', startedAtMs: completedAtMs - 10, phase: 'build', publisherKind: 'desktop' },
  });
  await run(recordBuildState, ctx, {
    designSystemId: DS,
    update: { kind: 'failed', completedAtMs, error: refused },
  });
}

async function slimFor(ctx: unknown) {
  const rows = await run(listSlimForWorkspace, ctx, { workspaceId: WS });
  return rows[0];
}

/** What every member could read about the row, as one string. */
async function everythingReadable(t: ReturnType<typeof setup>) {
  const ctx = t.as(BEN);
  return JSON.stringify([
    await run(get, ctx, { designSystemId: DS }),
    await run(getMetaBySlug, ctx, { workspaceId: WS, slug: 'ui' }),
    await run(listSlimForWorkspace, ctx, { workspaceId: WS }),
  ]);
}

test('a failure is stored without home folders or URL credentials, and every query returns it clean', async () => {
  const t = setup();
  await fail(t.as(ANA), 2_000);
  const stored = t.ds.lastBuild as { error: typeof refused; userId: string };
  assert.equal(stored.userId, ANA);
  assert.match(stored.error.detail, /~\/code\/app\/statecraft\.yaml/);
  assert.equal(stored.error.suggestion, 'Check ~/code/app/statecraft.yaml');
  assert.equal(stored.error.logPath, '~/code/app/.statecraft-live-build/ui/build.log');
  const readable = await everythingReadable(t);
  assert.doesNotMatch(readable, /\/Users\//);
  assert.doesNotMatch(readable, /ghs_abc123secret/);
  assert.match(readable, /https:\/\/\[removed\]@github\.com/);
});

test('the status is stored clean, including the setup command folder and the warnings', async () => {
  const t = setup();
  await run(updateStatus, t.as(ANA), {
    designSystemId: DS,
    status: {
      ok: false,
      phase: 'resolver',
      errors: [
        {
          path: 'source',
          message: '`statecraft.yaml` is not valid\nmanifest at /Users/ana/code/app/statecraft.yaml: bad',
          hintTitle: 'Packages in /home/ana/app are not installed',
          command: {
            command: 'pnpm install',
            cwd: 'C:\\Users\\ana\\code\\app',
            reason: 'The packages in this folder are not installed.',
            source: 'packageManager',
          },
        },
      ],
      warnings: [{ code: 'workspace_build_not_run', message: 'Statecraft did not run `pnpm build` in /Users/ana/code/app' }],
      checkedAt: 5,
      source: 'daemon-watcher',
    },
  });
  const readable = await everythingReadable(t);
  assert.doesNotMatch(readable, /\/Users\/|\/home\/ana|Users\\\\ana/);
  const status = t.ds.status as { errors: Array<{ command: { cwd: string } }>; warnings: Array<{ message: string }> };
  assert.equal(status.errors[0].command.cwd, '~\\code\\app');
  assert.equal(status.warnings[0].message, 'Statecraft did not run `pnpm build` in ~/code/app');
});

test('the pages show the failure only to the member whose computer ran the build', async () => {
  const t = setup({ publishedBundle: { publishedAt: 1_000, publisherKind: 'desktop' } });
  await fail(t.as(ANA), 2_000);
  const forAna = await slimFor(t.as(ANA));
  assert.equal(forAna.buildFailure?.title, '`statecraft.yaml` is not valid');
  assert.equal(forAna.buildFailure?.stage, 'build');
  assert.equal(forAna.lastBuild, undefined, 'the list does not carry the detail');
  assert.equal((await slimFor(t.as(BEN))).buildFailure, null);
});

test('a publish after the failure hides it, ordered by the server and not by the daemon clock', async () => {
  // Ana's clock is 40 seconds behind: her failure is stamped before the
  // publish it followed. It is still current.
  const t = setup({ publishedBundle: { publishedAt: 100_000, publisherKind: 'desktop' } });
  await fail(t.as(ANA), 60_000);
  assert.ok((await slimFor(t.as(ANA))).buildFailure);

  // Ben publishes. Ana's failure followed the earlier publish, so it is
  // no longer current, even though her clock runs ahead of his publish time.
  const t2 = setup({ publishedBundle: { publishedAt: 100_000, publisherKind: 'desktop' } });
  await fail(t2.as(ANA), 500_000);
  t2.ds.publishedBundle = { publishedAt: 200_000, publisherKind: 'desktop' };
  assert.equal((await slimFor(t2.as(ANA))).buildFailure, null);
});

test('a row published by CI does not show a member\u2019s failure', async () => {
  const t = setup({ publishedBundle: { publishedAt: 1_000, publisherKind: 'ci' }, manifestSource: 'ci' });
  await fail(t.as(ANA), 2_000);
  assert.equal((await slimFor(t.as(ANA))).buildFailure, null);
});

async function start(ctx: unknown) {
  await run(recordBuildState, ctx, {
    designSystemId: DS,
    update: { kind: 'starting', startedAtMs: 3_000, phase: 'build', publisherKind: 'desktop' },
  });
}

test('a rebuild after a failure keeps showing it, and a build that works clears it', async () => {
  const t = setup();
  const ctx = t.as(ANA);
  await fail(ctx, 2_000);
  await start(ctx);
  const during = (await slimFor(ctx)).buildFailure;
  assert.equal(during?.title, '`statecraft.yaml` is not valid');
  assert.equal(typeof during?.rebuildStartedAtMs, 'number');
  await run(recordBuildState, ctx, { designSystemId: DS, update: { kind: 'ok', completedAtMs: 4_000 } });
  assert.equal((await slimFor(ctx)).buildFailure, null);
});

test('during a rebuild the shared lastBuild carries no previous error', async () => {
  const t = setup();
  const ctx = t.as(ANA);
  await fail(ctx, 2_000);
  await start(ctx);
  const meta = await run(getMetaBySlug, ctx, { workspaceId: WS, slug: 'ui' });
  assert.equal(meta.lastBuild.status, 'building');
  assert.equal(meta.lastBuild.error, undefined);
});

test('another member’s build start and no-op build do not clear a member’s failure', async () => {
  const t = setup({ publishedBundle: { publishedAt: 1_000, publisherKind: 'desktop' } });
  await fail(t.as(ANA), 2_000);
  const ben = t.as(BEN);
  await start(ben);
  assert.equal((await slimFor(t.as(ANA))).buildFailure?.rebuildStartedAtMs, undefined);
  await run(recordBuildState, t.as(BEN), { designSystemId: DS, update: { kind: 'ok', completedAtMs: 5_000 } });
  assert.equal((await slimFor(t.as(ANA))).buildFailure?.title, '`statecraft.yaml` is not valid');
  assert.equal((await slimFor(t.as(BEN))).buildFailure, null);
});

test('a rebuild that never reports an end stops showing as running', async () => {
  const t = setup();
  const ctx = t.as(ANA);
  await fail(ctx, 2_000);
  await start(ctx);
  const stored = (t.ctx.db as unknown as { query: (n: string) => { collect: () => Promise<Doc[]> } });
  const [row] = await stored.query('memberBuildFailures').collect();
  row.rebuildStartedAtMs = Date.now() - 11 * 60 * 1000;
  const shown = (await slimFor(ctx)).buildFailure;
  assert.equal(shown?.title, '`statecraft.yaml` is not valid');
  assert.equal(shown?.rebuildStartedAtMs, undefined);
});

test('a build stopped by the app quitting ends the attempt and keeps the failure as it was', async () => {
  const t = setup();
  const ctx = t.as(ANA);
  await fail(ctx, 2_000);
  await start(ctx);
  await run(recordBuildState, ctx, { designSystemId: DS, update: { kind: 'cancelled', completedAtMs: 4_000 } });
  const meta = await run(getMetaBySlug, ctx, { workspaceId: WS, slug: 'ui' });
  assert.equal(meta.lastBuild.status, 'failed');
  assert.equal(meta.lastBuild.error.title, 'The build stopped before it finished');
  const shown = (await slimFor(ctx)).buildFailure;
  assert.equal(shown?.title, '`statecraft.yaml` is not valid');
  assert.equal(shown?.rebuildStartedAtMs, undefined);
});

test('a failed upload after a build that worked is a publish failure', async () => {
  const t = setup();
  const ctx = t.as(ANA);
  await run(recordBuildState, ctx, {
    designSystemId: DS,
    update: { kind: 'starting', startedAtMs: 1, phase: 'build', publisherKind: 'desktop' },
  });
  await run(recordBuildState, ctx, { designSystemId: DS, update: { kind: 'phase', phase: 'publish' } });
  await run(recordBuildState, ctx, {
    designSystemId: DS,
    update: { kind: 'failed', completedAtMs: 2, error: { title: 'Upload failed', detail: 'timeout' } },
  });
  assert.equal((await slimFor(ctx)).buildFailure?.stage, 'publish');
});

test('a failure takes its stage from the member’s own attempt, not another member’s publish', async () => {
  const t = setup();
  await run(recordBuildState, t.as(BEN), {
    designSystemId: DS,
    update: { kind: 'starting', startedAtMs: 1, phase: 'build', publisherKind: 'desktop' },
  });
  await run(recordBuildState, t.as(BEN), { designSystemId: DS, update: { kind: 'phase', phase: 'publish' } });
  await run(recordBuildState, t.as(ANA), {
    designSystemId: DS,
    update: { kind: 'failed', completedAtMs: 2, error: { title: 'Vite build failed', detail: 'x' } },
  });
  assert.equal((await slimFor(t.as(ANA))).buildFailure?.stage, 'build');
});

test('a failure in lastBuild with no member record is not shown', async () => {
  const t = setup({
    lastBuild: {
      attemptId: 'a',
      startedAtMs: 1,
      phase: 'build',
      status: 'failed',
      completedAtMs: 2,
      error: { title: 't', detail: 'd' },
    },
  });
  assert.equal((await slimFor(t.as(ANA))).buildFailure, null);
});

const dirtyRow = (id: string) => ({
  _id: id,
  _creationTime: 1,
  workspaceId: WS,
  name: id,
  slug: id,
  updatedAt: 1,
  status: {
    ok: false,
    phase: 'resolver',
    errors: [{ path: 'source', message: 'manifest at /Users/ana/code/app/statecraft.yaml: bad' }],
    checkedAt: 1,
    source: 'daemon-watcher',
  },
  lastBuild: {
    attemptId: 'a',
    startedAtMs: 1,
    phase: 'build',
    status: 'failed',
    error: { title: 't', detail: 'at /Users/ana/code/app/src/a.ts' },
  },
});

test('rows stored before cleaning on write are returned clean by every query', async () => {
  const t = setup(dirtyRow(DS));
  t.ds.slug = 'ui';
  assert.doesNotMatch(await everythingReadable(t), /\/Users\//);
});

test('the clean-up works through the table a page at a time and can run again', async () => {
  const t = setup(dirtyRow(DS));
  const tables = t.ctx.db as unknown as { insert: (n: string, f: object) => Promise<string> };
  for (const id of ['ds2', 'ds3', 'ds4', 'ds5']) await tables.insert('designSystems', dirtyRow(id));
  let result = await run(_cleanStoredBuildText, t.ctx, { pageSize: 2 });
  assert.deepEqual(result, { scanned: 2, cleaned: 2, isDone: false });
  while (t.scheduled.length > 0) {
    result = await run(_cleanStoredBuildText, t.ctx, t.scheduled.shift()!.args);
  }
  assert.equal(result.isDone, true);
  const rows = await (t.ctx.db as unknown as { query: (n: string) => { collect: () => Promise<Doc[]> } })
    .query('designSystems')
    .collect();
  assert.equal(rows.length, 5);
  assert.doesNotMatch(JSON.stringify(rows), /\/Users\//);
  assert.deepEqual(await run(_cleanStoredBuildText, t.ctx, {}), { scanned: 5, cleaned: 0, isDone: true });
});

const tableRows = (t: ReturnType<typeof setup>, name: string) =>
  (t.ctx.db as unknown as { query: (n: string) => { collect: () => Promise<Doc[]> } }).query(name).collect();

test('deleting the workspace deletes every member’s recorded failure', async () => {
  const t = setup({ publishedBundle: { publishedAt: 1_000, publisherKind: 'desktop' } });
  await fail(t.as(ANA), 2_000);
  await fail(t.as(BEN), 3_000);
  assert.equal((await tableRows(t, 'memberBuildFailures')).length, 2);
  await cascadeDeleteWorkspace(t.ctx as never, WS as never);
  assert.equal((await tableRows(t, 'designSystems')).length, 0);
  assert.equal((await tableRows(t, 'memberBuildFailures')).length, 0);
});

test('uninstalling a gallery design system deletes every member’s recorded failure', async () => {
  const t = setup({ builtinKey: 'shadcn', publishedBundle: { publishedAt: 1_000, publisherKind: 'desktop' } });
  await fail(t.as(ANA), 2_000);
  assert.equal((await tableRows(t, 'memberBuildFailures')).length, 1);
  await run(uninstallGalleryEntry, t.as(ANA), { designSystemId: DS });
  assert.equal((await tableRows(t, 'designSystems')).length, 0);
  assert.equal((await tableRows(t, 'memberBuildFailures')).length, 0);
});
