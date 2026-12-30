import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  computeBuildConfigHash,
  type StagedBuildArtifact,
} from '../dsImport/bundlerRunner.js';
import { uploadStagedBundleForRun } from '../dsImport/processRun.js';
import type { ProposedComponent, ProposedConfigPatch } from '../backendClient.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

async function loadBackendModule<T>(relPath: string): Promise<T> {
  const url = pathToFileURL(path.join(REPO_ROOT, relPath)).href;
  return (await import(url)) as T;
}

// ── 1. buildConfigHash determinism ───────────────────────────────────────────

test('computeBuildConfigHash is deterministic and ignores non-build metadata', () => {
  const base: ProposedConfigPatch = {
    framework: 'react',
    entry: 'src/index.ts',
    tailwindMode: 'v4',
    tailwindGlobalsCss: ['src/globals.css'],
    styleCache: 'emotion',
    peers: [
      { specifier: 'lucide-react', url: 'https://esm.sh/lucide-react@0.460.0' },
      { specifier: 'clsx', url: 'https://esm.sh/clsx@2.1.1' },
    ],
  };

  const reorderedAndRenamed: ProposedConfigPatch = {
    ...base,
    name: 'Acme UI Renamed',
    docs: '# Updated docs',
    tokens: { colors: { brand: '#ff0000' } },
    typography: [{ label: 'H1', snippet: '<Heading>Text</Heading>' }],
    peers: [
      { specifier: 'clsx', url: 'https://esm.sh/clsx@2.1.1' },
      { specifier: 'lucide-react', url: 'https://esm.sh/lucide-react@0.460.0' },
    ],
  };

  assert.equal(
    computeBuildConfigHash(base),
    computeBuildConfigHash(reorderedAndRenamed),
  );
  assert.equal(computeBuildConfigHash(base).length, 64);
});

test('computeBuildConfigHash changes when any build-affecting input changes', () => {
  const base: ProposedConfigPatch = {
    framework: 'react',
    entry: 'src/index.ts',
    styleCache: 'none',
  };
  const baseHash = computeBuildConfigHash(base);

  assert.notEqual(
    computeBuildConfigHash({ ...base, entry: 'src/components/index.ts' }),
    baseHash,
  );
  assert.notEqual(
    computeBuildConfigHash({ ...base, framework: 'vue' }),
    baseHash,
  );
  assert.notEqual(
    computeBuildConfigHash({ ...base, styleCache: 'styled-components' }),
    baseHash,
  );
  assert.notEqual(
    computeBuildConfigHash({
      ...base,
      peers: [{ specifier: 'dayjs', url: 'https://esm.sh/dayjs@1.11.0' }],
    }),
    baseHash,
  );
  assert.notEqual(
    computeBuildConfigHash({ ...base, frameSource: 'export default ({ children }) => children;' }),
    baseHash,
  );
  // Undefined styleCache and explicit 'none' normalize identically.
  assert.equal(
    computeBuildConfigHash({ framework: 'react', entry: 'src/index.ts' }),
    baseHash,
  );
});

// ── 2. uploadStagedBundleForRun: .map exclusion, hash/scope checks, limits ──

async function makeStagedDir(
  t: test.TestContext,
  files: Record<string, string>,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-ds-staged-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('uploadStagedBundleForRun uploads single-file bundle and excludes any .map entries', async (t) => {
  const stagedDir = await makeStagedDir(t, {
    'bundle.js': 'export const Button = () => null;\n',
    'bundle.css': '.btn { color: red; }\n',
    'bundle.js.map': '{"version":3}',
  });
  const config: ProposedConfigPatch = { framework: 'react', entry: 'src/index.ts' };
  const buildConfigHash = computeBuildConfigHash(config);
  const components: ProposedComponent[] = [
    { name: 'Button', description: 'A button', included: true },
  ];
  const dsYaml = `name: Acme\nsource:\n  live: true\nscope:\n  - "Button"\ncomponents: []\n`;

  const staged: StagedBuildArtifact = {
    buildConfigHash,
    stagedDir,
    jsHash: 'a'.repeat(64),
    cssHash: 'b'.repeat(64),
    jsSize: 34,
    cssSize: 21,
    bundleExports: ['Button', 'Card'],
    packageExports: [{ name: 'Button', package: '@acme/ui' }],
    hasFrame: true,
    entryPath: 'bundle.js',
    isMultiAsset: false,
    assets: [
      { path: 'bundle.js', contentType: 'application/javascript', size: 34 },
      { path: 'bundle.css', contentType: 'text/css', size: 21 },
      // Defense-in-depth: even if a .map entry appeared here, it must be skipped.
      { path: 'bundle.js.map', contentType: 'application/json', size: 13 },
    ],
  };

  const uploadedUrls: string[] = [];
  const result = await uploadStagedBundleForRun({
    client: {
      async generateStagedBundleUploadUrls(_token, _runId, count) {
        assert.equal(count, 2);
        return {
          urls: Array.from({ length: count }, (_, i) => `https://upload.test/${i}`),
          limits: {
            jsMaxBytes: 30 * 1024 * 1024,
            cssMaxBytes: 16 * 1024 * 1024,
            totalMaxBytes: 40 * 1024 * 1024,
            maxAssetCount: 2000,
          },
        };
      },
    },
    serviceToken: 'tok',
    runId: 'run1' as Id<'runs'>,
    proposedConfig: config,
    proposedComponents: components,
    dsYaml,
    staged,
    fetchImpl: (async (url: string | URL | Request) => {
      const urlStr = String(url);
      uploadedUrls.push(urlStr);
      const slot = Number(urlStr.split('/').pop()) + 1;
      return new Response(JSON.stringify({ storageId: `st_${slot}` }), { status: 200 });
    }) as typeof fetch,
  });

  assert.ok(result);
  assert.equal(uploadedUrls.length, 2);
  assert.equal(result.buildConfigHash, buildConfigHash);
  assert.equal(result.jsStorageId, 'st_1');
  assert.equal(result.cssStorageId, 'st_2');
  assert.equal(result.assets, undefined);
  assert.equal(result.hasFrame, true);
  assert.deepEqual(result.packageExports, [{ name: 'Button', package: '@acme/ui' }]);
});

test('uploadStagedBundleForRun uploads multi-asset chunks cleanly without .map files', async (t) => {
  const stagedDir = await makeStagedDir(t, {
    'bundle.js': "import './assets/chunk.js';\nexport const Code = 1;\n",
    'assets/chunk.js': 'export const h = 2;\n',
    'assets/chunk.js.map': '{}',
  });
  const config: ProposedConfigPatch = { framework: 'react', entry: 'src/index.ts' };
  const buildConfigHash = computeBuildConfigHash(config);
  const staged: StagedBuildArtifact = {
    buildConfigHash,
    stagedDir,
    jsHash: '1'.repeat(64),
    jsSize: 51,
    bundleExports: ['Code'],
    packageExports: [],
    hasFrame: false,
    entryPath: 'bundle.js',
    contentHash: '9'.repeat(64),
    isMultiAsset: true,
    assets: [
      { path: 'assets/chunk.js', contentType: 'application/javascript', size: 20 },
      { path: 'assets/chunk.js.map', contentType: 'application/json', size: 2 },
      { path: 'bundle.js', contentType: 'application/javascript', size: 51 },
    ],
  };

  const result = await uploadStagedBundleForRun({
    client: {
      async generateStagedBundleUploadUrls(_token, _runId, count) {
        assert.equal(count, 2);
        return {
          urls: ['https://upload.test/0', 'https://upload.test/1'],
          limits: { jsMaxBytes: null, cssMaxBytes: null, totalMaxBytes: null, maxAssetCount: 2000 },
        };
      },
    },
    serviceToken: 'tok',
    runId: 'run1' as Id<'runs'>,
    proposedConfig: config,
    proposedComponents: [{ name: 'Code', description: 'Code block', included: true }],
    dsYaml: 'name: Acme\nsource:\n  live: true\nscope:\n  - "Code"\ncomponents: []\n',
    staged,
    fetchImpl: (async (url) => {
      const slot = String(url).split('/').pop();
      return new Response(JSON.stringify({ storageId: `st_${slot}` }), { status: 200 });
    }) as typeof fetch,
  });

  assert.ok(result);
  assert.equal(result.jsStorageId, 'st_1');
  assert.equal(result.entryPath, 'bundle.js');
  assert.equal(result.contentHash, '9'.repeat(64));
  assert.equal(result.assets?.length, 2);
  assert.ok(result.assets?.every((a) => !a.path.endsWith('.map')));
});

test('uploadStagedBundleForRun skips upload on config hash mismatch or missing scope export', async (t) => {
  const stagedDir = await makeStagedDir(t, { 'bundle.js': 'export const Button = 1;\n' });
  const builtConfig: ProposedConfigPatch = { framework: 'react', entry: 'src/index.ts' };
  const staged: StagedBuildArtifact = {
    buildConfigHash: computeBuildConfigHash(builtConfig),
    stagedDir,
    jsHash: 'a'.repeat(64),
    jsSize: 25,
    bundleExports: ['Button'],
    packageExports: [],
    hasFrame: false,
    entryPath: 'bundle.js',
    isMultiAsset: false,
    assets: [{ path: 'bundle.js', contentType: 'application/javascript', size: 25 }],
  };
  let minted = false;
  const client = {
    async generateStagedBundleUploadUrls() {
      minted = true;
      throw new Error('should not mint upload URLs when skipped');
    },
  };

  // Config edited after try_build -> skip.
  const mismatch = await uploadStagedBundleForRun({
    client,
    serviceToken: 'tok',
    runId: 'run1' as Id<'runs'>,
    proposedConfig: { ...builtConfig, tailwindMode: 'v4' },
    proposedComponents: [{ name: 'Button', description: '', included: true }],
    dsYaml: 'scope:\n  - "Button"\n',
    staged,
  });
  assert.equal(mismatch, undefined);
  assert.equal(minted, false);

  // Scope component missing from bundleExports -> skip.
  const missingScope = await uploadStagedBundleForRun({
    client,
    serviceToken: 'tok',
    runId: 'run1' as Id<'runs'>,
    proposedConfig: builtConfig,
    proposedComponents: [{ name: 'MissingWidget', description: '', included: true }],
    dsYaml: 'scope:\n  - "MissingWidget"\n',
    staged,
  });
  assert.equal(missingScope, undefined);
  assert.equal(minted, false);
});

// ── 3. storageSweep.ts preserves stagedBundle blobs ──────────────────────────

test('storageSweep collectBulkReferences preserves dsImport stagedBundle storage IDs', async () => {
  const { collectBulkReferences, collectStagedBundleStorageIds } = await loadBackendModule<{
    collectBulkReferences: (ctx: unknown) => Promise<Set<string>>;
    collectStagedBundleStorageIds: (
      staged: {
        jsStorageId: string;
        cssStorageId?: string;
        assets?: Array<{ storageId: string }>;
      },
      out: Set<string>,
    ) => void;
  }>('backend/storageSweep.ts');

  const direct = new Set<string>();
  collectStagedBundleStorageIds(
    {
      jsStorageId: 'st_js',
      cssStorageId: 'st_css',
      assets: [
        { storageId: 'st_js' },
        { storageId: 'st_chunk_1' },
        { storageId: 'st_chunk_2' },
      ],
    },
    direct,
  );
  assert.deepEqual([...direct].sort(), ['st_chunk_1', 'st_chunk_2', 'st_css', 'st_js']);

  // Exercise collectBulkReferences with a minimal mock MutationCtx.
  const fakeCtx = {
    db: {
      query(table: string) {
        const allRows = () => {
          if (table === 'designSystems') {
            return [{ bundleStorageId: 'ds_live_js' }];
          }
          if (table === 'runs') {
            return [
              {
                kind: 'dsImport',
                stagedBundle: {
                  jsStorageId: 'staged_js_1',
                  cssStorageId: 'staged_css_1',
                  assets: [
                    { path: 'bundle.js', storageId: 'staged_js_1', contentType: 'application/javascript', size: 10 },
                    { path: 'assets/w.js', storageId: 'staged_chunk_1', contentType: 'application/javascript', size: 20 },
                  ],
                },
              },
              { kind: 'dsImport' }, // no stagedBundle
              { kind: 'journeyImport' }, // unrelated run kind
            ];
          }
          if (table === 'users') {
            return [{ image: 'avatar_blob_1' }];
          }
          return [];
        };
        return {
          withIndex(_name: string, _fn?: unknown) {
            return {
              async collect() {
                return allRows();
              },
            };
          },
          async collect() {
            return allRows();
          },
        };
      },
    },
  };

  const refs = await collectBulkReferences(fakeCtx);
  assert.ok(refs.has('ds_live_js'));
  assert.ok(refs.has('staged_js_1'));
  assert.ok(refs.has('staged_css_1'));
  assert.ok(refs.has('staged_chunk_1'));
  assert.ok(refs.has('avatar_blob_1'));
  assert.ok(!refs.has('unreferenced_orphan'));
});

// ── 4. publishToWorkspace fast-path vs fallback gating ───────────────────────

test('extractYamlScopeNames parses generated dsYaml scope blocks', async () => {
  const { extractYamlScopeNames } = await loadBackendModule<{
    extractYamlScopeNames: (yaml: string) => string[] | null;
  }>('backend/designSystemImports.ts');

  assert.deepEqual(
    extractYamlScopeNames('name: Acme\nscope:\n  - "Button"\n  - \'Card\'\n  - Input\ncomponents: []\n'),
    ['Button', 'Card', 'Input'],
  );
  assert.deepEqual(extractYamlScopeNames('name: Acme\nscope:\n  []\n'), []);
  assert.deepEqual(extractYamlScopeNames('name: Acme\nscope: []\n'), []);
  assert.equal(extractYamlScopeNames('name: Acme\ncomponents: []\n'), null);
});

test('canUseStagedBundleForFastPublish allows matching stagedBundle and falls back on mismatches', async () => {
  const { canUseStagedBundleForFastPublish } = await loadBackendModule<{
    canUseStagedBundleForFastPublish: (row: unknown) => { ok: true } | { ok: false; reason: string };
  }>('backend/designSystemImports.ts');

  const staged = {
    buildConfigHash: 'hash_abc',
    jsStorageId: 'st_js' as Id<'_storage'>,
    cssStorageId: 'st_css' as Id<'_storage'>,
    jsHash: 'j'.repeat(64),
    cssHash: 'c'.repeat(64),
    bundleExports: ['Button', 'Card'],
    hasFrame: true,
  };
  const baseRow = {
    generatedManifest: {
      dsYaml: 'name: Acme\nsource:\n  live: true\nscope:\n  - "Button"\n  - "Card"\ncomponents: []\n',
      statecraftYaml: 'build:\n  entry: src/index.ts\n',
    },
    stagedBundle: staged,
    proposedConfig: { framework: 'react', entry: 'src/index.ts' },
    lastSuccessfulConfig: { entry: 'src/index.ts', framework: 'react' }, // different key order
    proposedComponents: [
      { name: 'Button', included: true },
      { name: 'Card', included: true },
      { name: 'InternalHelper', included: false },
    ],
    buildAttempts: [{ ok: true, configHash: 'hash_abc' }],
  };

  // Happy path (including different key order in proposedConfig vs lastSuccessfulConfig).
  assert.deepEqual(canUseStagedBundleForFastPublish(baseRow), { ok: true });

  // Older worker (no stagedBundle) -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({ ...baseRow, stagedBundle: undefined }).ok,
    false,
  );

  // PR-review child run -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({ ...baseRow, prReviewParentId: 'pr1' }).ok,
    false,
  );

  // Coding-agent run -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({ ...baseRow, codingAgent: { name: 'Claude Code', lastSeenAt: 1 } }).ok,
    false,
  );

  // Config edited after build without rebuild -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({
      ...baseRow,
      proposedConfig: { framework: 'react', entry: 'src/v2.ts' },
    }).ok,
    false,
  );

  // Latest ok buildAttempt configHash mismatch -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({
      ...baseRow,
      buildAttempts: [{ ok: true, configHash: 'hash_newer' }],
    }).ok,
    false,
  );

  // Scope component missing from bundleExports -> fallback.
  assert.equal(
    canUseStagedBundleForFastPublish({
      ...baseRow,
      generatedManifest: {
        ...baseRow.generatedManifest,
        dsYaml: 'name: Acme\nscope:\n  - "Button"\n  - "MissingComp"\n',
      },
    }).ok,
    false,
  );
});
