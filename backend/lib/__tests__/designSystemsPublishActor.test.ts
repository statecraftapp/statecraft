// Unit tests for PublishActor resolution and the collapsed bundle/manifest
// publish cores in backend/designSystems.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  generateBundleAssetUploadUrls,
  generateBundleAssetUploadUrlsViaToken,
  generateBundleUploadUrls,
  generateBundleUploadUrlsViaToken,
  publishLiveBundle,
  publishLiveBundleViaToken,
  publishLiveManifestViaToken,
  publishLocalBundle,
  publishLocalBundleViaToken,
  pushLiveManifest,
  recordBuildStateViaToken,
  setRepoFromManifest,
  setRepoFromManifestViaToken,
  updateBundle,
  updateManifestViaToken,
} from '../../designSystems';

type Doc = Record<string, unknown> & { _id: string };

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function fakeCtx(tables: Record<string, Doc[]>, blobs: Record<string, { size: number }> = {}) {
  let caller: string | null = null;
  let nextId = 1;
  let uploadUrlSeq = 1;
  const deletedBlobs: string[] = [];
  let patchCount = 0;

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
      patchCount++;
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
      };
      return chain;
    },
  };

  const storage = {
    getMetadata: async (id: string) => blobs[id] ?? null,
    delete: async (id: string) => {
      deletedBlobs.push(id);
      delete blobs[id];
    },
    generateUploadUrl: async () => `https://upload.test/${uploadUrlSeq++}`,
  };

  const ctx = {
    db,
    storage,
    scheduler: { runAfter: async () => {} },
    auth: {
      getUserIdentity: async () =>
        caller ? { subject: `${caller}|session`, tokenIdentifier: caller } : null,
    },
  };

  return {
    ctx,
    tables,
    blobs,
    deletedBlobs,
    get patchCount() {
      return patchCount;
    },
    resetPatchCount() {
      patchCount = 0;
    },
    as(userId: string | null) {
      caller = userId;
      return ctx;
    },
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (fn: unknown, ctx: unknown, args: unknown): Promise<any> =>
  (fn as { _handler: (c: unknown, a: unknown) => Promise<unknown> })._handler(ctx, args);

const WS1 = 'ws1';
const WS2 = 'ws2';
const DS1 = 'ds1';
const USER1 = 'user1';
const TOKEN_ID = 'tok1';
const VALID_TOKEN = 'sck_test_valid_token_secret_123456';
const OTHER_WS_TOKEN = 'sck_test_other_ws_token_secret_789';
const LIVE_YAML = 'name: UI\nsource:\n  live: true\n';

async function setup(opts: {
  ds?: Partial<Doc>;
  blobs?: Record<string, { size: number }>;
  yaml?: string;
} = {}) {
  const ds: Doc = {
    _id: DS1,
    _creationTime: 1,
    workspaceId: WS1,
    name: 'UI',
    slug: 'ui',
    updatedAt: 100,
    ...opts.ds,
  };
  const env = fakeCtx(
    {
      designSystems: [ds],
      designSystemBodies: [
        { _id: 'body1', designSystemId: DS1, yaml: opts.yaml ?? LIVE_YAML },
      ],
      workspaceMembers: [
        { _id: 'm1', workspaceId: WS1, userId: USER1, role: 'editor' },
        { _id: 'm2', workspaceId: WS2, userId: USER1, role: 'editor' },
      ],
      workspaceApiTokens: [
        {
          _id: TOKEN_ID,
          workspaceId: WS1,
          createdBy: USER1,
          name: 'CI',
          tokenHash: await sha256Hex(VALID_TOKEN),
          scopes: ['bundle:publish'],
          createdAt: 1,
        },
        {
          _id: 'tok2',
          workspaceId: WS2,
          createdBy: USER1,
          name: 'Other WS CI',
          tokenHash: await sha256Hex(OTHER_WS_TOKEN),
          scopes: ['bundle:publish'],
          createdAt: 1,
        },
      ],
      memberBuildFailures: [],
    },
    {
      jsNew: { size: 1024 },
      cssNew: { size: 512 },
      chunk1: { size: 256 },
      ...opts.blobs,
    },
  );
  return { env, ds };
}

function appErrorData(err: unknown): Record<string, unknown> {
  return ((err as { data?: Record<string, unknown> }).data ?? {}) as Record<string, unknown>;
}

test('orphan-blob cleanup runs when token is invalid or wrong-workspace', async () => {
  // Invalid token on publishLiveManifestViaToken cleans up entry, css, and extra chunks.
  {
    const { env } = await setup();
    await assert.rejects(
      run(publishLiveManifestViaToken, env.as(null), {
        token: 'sck_bogus',
        designSystemId: DS1,
        yaml: LIVE_YAML,
        bundleExports: ['Button'],
        bundleStorageId: 'jsNew',
        bundleCssStorageId: 'cssNew',
        jsHash: 'h1',
        bundleAssets: [
          { path: 'entry.js', storageId: 'jsNew', contentType: 'text/javascript', size: 1024 },
          { path: 'bundle.css', storageId: 'cssNew', contentType: 'text/css', size: 512 },
          { path: 'chunk.js', storageId: 'chunk1', contentType: 'text/javascript', size: 256 },
        ],
        bundleEntryPath: 'entry.js',
        bundleContentHash: 'abc123',
      }),
      (err: unknown) => appErrorData(err).code === 'TOKEN_INVALID',
    );
    assert.deepEqual(new Set(env.deletedBlobs), new Set(['jsNew', 'cssNew', 'chunk1']));
  }

  // Wrong-workspace token on publishLocalBundleViaToken cleans up freshly uploaded blobs.
  {
    const { env } = await setup();
    await assert.rejects(
      run(publishLocalBundleViaToken, env.as(null), {
        token: OTHER_WS_TOKEN,
        designSystemId: DS1,
        bundleStorageId: 'jsNew',
        bundleCssStorageId: 'cssNew',
        jsHash: 'h1',
      }),
      (err: unknown) => appErrorData(err).hint === 'wrong-workspace',
    );
    assert.deepEqual(new Set(env.deletedBlobs), new Set(['jsNew', 'cssNew']));
  }

  // Unauthorized desktop caller on updateBundle cleans up freshly uploaded blobs.
  {
    const { env } = await setup();
    await assert.rejects(
      run(updateBundle, env.as('stranger'), {
        designSystemId: DS1,
        bundleStorageId: 'jsNew',
        bundleCssStorageId: 'cssNew',
      }),
    );
    assert.deepEqual(new Set(env.deletedBlobs), new Set(['jsNew', 'cssNew']));
  }
});

test('v2-managed rejection applies ONLY to publishLocalBundleViaToken and publishLiveBundleViaToken', async () => {
  for (const [name, fn] of [
    ['publishLocalBundleViaToken', publishLocalBundleViaToken],
    ['publishLiveBundleViaToken', publishLiveBundleViaToken],
  ] as const) {
    const { env } = await setup({ ds: { manifestSource: 'ci' } });
    await assert.rejects(
      run(fn, env.as(null), {
        token: VALID_TOKEN,
        designSystemId: DS1,
        bundleStorageId: 'jsNew',
        bundleCssStorageId: 'cssNew',
        jsHash: 'h1',
      }),
      (err: unknown) => {
        const data = appErrorData(err);
        assert.equal(data.code, 'CONFLICT', `${name} should throw CONFLICT`);
        assert.equal(data.hint, 'v2-managed', `${name} should set hint v2-managed`);
        return true;
      },
    );
    assert.deepEqual(new Set(env.deletedBlobs), new Set(['jsNew', 'cssNew']));
  }

  // publishLiveManifestViaToken succeeds on a CI-managed row.
  {
    const { env, ds } = await setup({ ds: { manifestSource: 'ci' } });
    await run(publishLiveManifestViaToken, env.as(null), {
      token: VALID_TOKEN,
      designSystemId: DS1,
      yaml: LIVE_YAML,
      bundleExports: ['Button'],
      bundleStorageId: 'jsNew',
      jsHash: 'h2',
    });
    assert.equal(ds.manifestSource, 'ci');
    assert.equal((ds.publishedBundle as Record<string, unknown>).jsHash, 'h2');
  }

  // Desktop publishLocalBundle and publishLiveBundle are NOT blocked by manifestSource: 'ci'.
  {
    const { env, ds } = await setup({ ds: { manifestSource: 'ci' } });
    await run(publishLocalBundle, env.as(USER1), {
      designSystemId: DS1,
      bundleStorageId: 'jsNew',
      jsHash: 'h3',
    });
    assert.equal((ds.publishedBundle as Record<string, unknown>).publisherKind, 'desktop');
  }
});

test('provenance: publisherKind, publisherTokenId, and manifestSource are preserved', async () => {
  // Desktop publishLiveBundle without yaml leaves manifestSource untouched and omits publisherTokenId.
  {
    const { env, ds } = await setup({
      ds: { bundleStorageId: 'priorJs', bundleCssStorageId: 'priorCss' },
      blobs: { priorJs: { size: 10 }, priorCss: { size: 10 } },
    });
    await run(publishLiveBundle, env.as(USER1), {
      designSystemId: DS1,
      bundleStorageId: 'jsNew',
      bundleCssStorageId: 'cssNew',
      jsHash: 'jh1',
      cssHash: 'ch1',
    });
    const pb = ds.publishedBundle as Record<string, unknown>;
    assert.equal(pb.publisherKind, 'desktop');
    assert.equal(pb.publishedBy, USER1);
    assert.equal('publisherTokenId' in pb, false);
    assert.equal(ds.manifestSource, undefined);
    // Prior blobs rotated out after patch.
    assert.deepEqual(new Set(env.deletedBlobs), new Set(['priorJs', 'priorCss']));
  }

  // Desktop publishLiveBundle with yaml sets manifestSource: 'desktop'.
  {
    const { env, ds } = await setup();
    await run(publishLiveBundle, env.as(USER1), {
      designSystemId: DS1,
      bundleStorageId: 'jsNew',
      jsHash: 'jh2',
      yaml: LIVE_YAML,
    });
    assert.equal(ds.manifestSource, 'desktop');
    assert.equal((ds.publishedBundle as Record<string, unknown>).publisherKind, 'desktop');
  }

  // CI publishLiveBundleViaToken sets publisherKind: 'ci' + publisherTokenId and leaves manifestSource untouched.
  {
    const { env, ds } = await setup();
    await run(publishLiveBundleViaToken, env.as(null), {
      token: VALID_TOKEN,
      designSystemId: DS1,
      bundleStorageId: 'jsNew',
      jsHash: 'jh3',
    });
    const pb = ds.publishedBundle as Record<string, unknown>;
    assert.equal(pb.publisherKind, 'ci');
    assert.equal(pb.publisherTokenId, TOKEN_ID);
    assert.equal(ds.manifestSource, undefined);
  }

  // CI publishLiveManifestViaToken sets publisherKind: 'ci', publisherTokenId, and manifestSource: 'ci'.
  {
    const { env, ds } = await setup();
    await run(publishLiveManifestViaToken, env.as(null), {
      token: VALID_TOKEN,
      designSystemId: DS1,
      yaml: LIVE_YAML,
      bundleExports: ['Card'],
      bundleStorageId: 'jsNew',
      jsHash: 'jh4',
    });
    const pb = ds.publishedBundle as Record<string, unknown>;
    assert.equal(pb.publisherKind, 'ci');
    assert.equal(pb.publisherTokenId, TOKEN_ID);
    assert.equal(ds.manifestSource, 'ci');
  }
});

test('pushLiveManifest is idempotent while updateManifestViaToken updates unconditionally', async () => {
  const { env, ds } = await setup();

  // First pushLiveManifest writes manifestSource: 'desktop' and fields.
  await run(pushLiveManifest, env.as(USER1), {
    designSystemId: DS1,
    yaml: LIVE_YAML,
    manifestYaml: LIVE_YAML,
    bundleExports: ['Button'],
    hasFrame: true,
    manifestPath: 'packages/ui/statecraft.yaml',
  });
  assert.equal(ds.manifestSource, 'desktop');
  assert.equal(ds.hasFrame, true);
  assert.equal(ds.manifestPath, 'packages/ui/statecraft.yaml');

  // Second identical pushLiveManifest is a no-op (zero patches).
  env.resetPatchCount();
  await run(pushLiveManifest, env.as(USER1), {
    designSystemId: DS1,
    yaml: LIVE_YAML,
    manifestYaml: LIVE_YAML,
    bundleExports: ['Button'],
    hasFrame: true,
    manifestPath: 'packages/ui/statecraft.yaml',
  });
  assert.equal(env.patchCount, 0);

  // Changing hasFrame triggers a patch.
  await run(pushLiveManifest, env.as(USER1), {
    designSystemId: DS1,
    yaml: LIVE_YAML,
    manifestYaml: LIVE_YAML,
    bundleExports: ['Button'],
    hasFrame: false,
    manifestPath: 'packages/ui/statecraft.yaml',
  });
  assert.equal(ds.hasFrame, false);
  assert.ok(env.patchCount > 0);

  // updateManifestViaToken stamps manifestSource: 'ci' and patches unconditionally even on identical repeat.
  await run(updateManifestViaToken, env.as(null), {
    token: VALID_TOKEN,
    designSystemId: DS1,
    yaml: LIVE_YAML,
    manifestYaml: LIVE_YAML,
    bundleExports: ['Button'],
    hasFrame: false,
    manifestPath: 'packages/ui/statecraft.yaml',
  });
  assert.equal(ds.manifestSource, 'ci');

  env.resetPatchCount();
  await run(updateManifestViaToken, env.as(null), {
    token: VALID_TOKEN,
    designSystemId: DS1,
    yaml: LIVE_YAML,
    manifestYaml: LIVE_YAML,
    bundleExports: ['Button'],
    hasFrame: false,
    manifestPath: 'packages/ui/statecraft.yaml',
  });
  // Token lastUsedAt + DS patch + body patch all ran (skipIfUnchanged is false).
  assert.ok(env.patchCount >= 2);
});

test('recordBuildStateViaToken scrubs the plaintext token from stored build errors', async () => {
  const { env, ds } = await setup();
  await run(recordBuildStateViaToken, env.as(null), {
    token: VALID_TOKEN,
    designSystemId: DS1,
    update: {
      kind: 'failed',
      completedAtMs: 5000,
      error: {
        title: `Upload failed with ${VALID_TOKEN}`,
        detail: `Authorization: Bearer ${VALID_TOKEN}`,
      },
    },
  });
  const lastBuild = ds.lastBuild as { error?: { title: string; detail: string } };
  assert.ok(lastBuild.error);
  assert.equal(lastBuild.error.title.includes(VALID_TOKEN), false);
  assert.equal(lastBuild.error.detail.includes(VALID_TOKEN), false);
  const memberFailure = env.tables.memberBuildFailures[0];
  assert.ok(memberFailure);
  assert.equal(String(memberFailure.title).includes(VALID_TOKEN), false);
});

test('upload URL helpers and setRepoFromManifest work for both desktop and token actors', async () => {
  const { env, ds } = await setup();

  const deskUrls = await run(generateBundleUploadUrls, env.as(USER1), { workspaceId: WS1 });
  assert.ok(deskUrls.js && deskUrls.css);

  const ciUrls = await run(generateBundleUploadUrlsViaToken, env.as(null), { token: VALID_TOKEN });
  assert.ok(ciUrls.js && ciUrls.css);

  const deskAssets = await run(generateBundleAssetUploadUrls, env.as(USER1), { workspaceId: WS1, count: 2 });
  assert.equal(deskAssets.length, 2);

  const ciAssets = await run(generateBundleAssetUploadUrlsViaToken, env.as(null), { token: VALID_TOKEN, count: 3 });
  assert.equal(ciAssets.length, 3);

  await assert.rejects(
    run(generateBundleAssetUploadUrlsViaToken, env.as(null), { token: VALID_TOKEN, count: 0 }),
    (err: unknown) => appErrorData(err).code === 'VALIDATION',
  );

  await run(setRepoFromManifest, env.as(USER1), {
    designSystemId: DS1,
    repo: { url: 'https://github.com/acme/ui', branch: 'main' },
  });
  assert.equal(ds.repoSourceFromManifest, true);

  await run(setRepoFromManifestViaToken, env.as(null), {
    token: VALID_TOKEN,
    designSystemId: DS1,
    repo: null,
  });
  assert.equal(ds.repoSourceFromManifest, undefined);
});
