import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  consumeStartupStdoutChunk,
  manifestDeclaresBundler,
  parseServeFailureLine,
  stripCloneDir,
  upsertDevServerWarning,
  type DevServerWarning,
  type StartupStdoutState,
} from '../repoUpdates';

test('a design system with no build.bundler has no dev server to start', () => {
  assert.equal(manifestDeclaresBundler('build:\n  entry: src/index.ts\n  framework: react\n'), false);
  assert.equal(manifestDeclaresBundler('build:\n  bundler: ""\n'), false);
  assert.equal(manifestDeclaresBundler('slug: ui\n'), false);
});

test('a design system with build.bundler gets a dev server', () => {
  assert.equal(manifestDeclaresBundler('build:\n  entry: src/index.ts\n  bundler: vite\n'), true);
});

test('a manifest that does not parse is left for the start to report', () => {
  assert.equal(manifestDeclaresBundler('build: [unclosed'), true);
});

test('parseServeFailureLine extracts structured error, suggestion, and warnings with clone paths stripped', () => {
  const cloneDir = '/var/statecraft-hosted/ds123/attempt1';
  const payload = JSON.stringify({
    error: {
      title: 'The `vite:dts` plugin failed',
      detail: `Failed reading ${cloneDir}/packages/ui/tsconfig.json`,
      suggestion: 'Add `vite:dts` to `build.pluginFilter.exclude` in statecraft.yaml.',
    },
    warnings: [
      {
        code: 'repo_modified_by_dev_server',
        message: `The dev server wrote 1 path(s) into your repo: ${cloneDir}/packages/ui/dist/index.d.ts.`,
      },
    ],
  });
  const parsed = parseServeFailureLine(`starting...\nSTATECRAFT_SERVE_FAILED ${payload}\n`, cloneDir);
  assert.ok(parsed);
  assert.equal(parsed.error.title, 'The `vite:dts` plugin failed');
  assert.equal(parsed.error.detail, 'Failed reading packages/ui/tsconfig.json');
  assert.match(parsed.error.suggestion ?? '', /build\.pluginFilter\.exclude/);
  assert.equal(parsed.warnings.length, 1);
  assert.equal(
    parsed.warnings[0].message,
    'The dev server wrote 1 path(s) into your repo: packages/ui/dist/index.d.ts.',
  );
  assert.equal(stripCloneDir(`${cloneDir}/src/Button.tsx`, cloneDir), 'src/Button.tsx');
});

test('consumeStartupStdoutChunk handles STATECRAFT_SERVE_READY split mid-JSON across chunks and guards bad JSON', () => {
  const cloneDir = '/var/statecraft-hosted/ds1/a1';
  const state: StartupStdoutState = { lineBuf: '', failureLines: '' };
  const readyJson = JSON.stringify({
    origin: 'http://127.0.0.1:51234',
    entry: '/@fs/entry.js',
    peers: { react: '/@fs/peers/react.js' },
    preambles: ['/@vite/client'],
    warnings: [{ code: 'repo_modified_by_dev_server', message: `Wrote ${cloneDir}/src/index.d.ts` }],
  });
  const full = `vite starting...\nSTATECRAFT_SERVE_READY ${readyJson}\nSTATECRAFT_SERVE_WARNING {"code":"x","message":"y"}\n`;
  const mid = Math.floor(full.indexOf(readyJson) + readyJson.length / 2);

  assert.deepEqual(consumeStartupStdoutChunk(state, full.slice(0, mid), cloneDir), { kind: 'waiting' });
  const second = consumeStartupStdoutChunk(state, full.slice(mid), cloneDir);
  assert.equal(second.kind, 'ready');
  if (second.kind === 'ready') {
    assert.equal(second.origin, 'http://127.0.0.1:51234');
    assert.equal(second.warnings[0].message, 'Wrote src/index.d.ts');
    assert.match(second.remainingStdout, /^STATECRAFT_SERVE_WARNING /);
  }

  // Malformed JSON does not throw synchronously.
  const badState: StartupStdoutState = { lineBuf: '', failureLines: '' };
  const malformed = consumeStartupStdoutChunk(badState, 'STATECRAFT_SERVE_READY {not-json}\n', cloneDir);
  assert.equal(malformed.kind, 'malformed_ready');
});

test('stripCloneDir scrubs symlinked realpaths and bare clone directories before punctuation', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'sc-strip-clone-'));
  try {
    const realClone = path.join(base, 'real', 'ds1', 'attempt1');
    mkdirSync(realClone, { recursive: true });
    const linkRoot = path.join(base, 'linked');
    symlinkSync(path.join(base, 'real'), linkRoot);
    const linkedClone = path.join(linkRoot, 'ds1', 'attempt1');
    const canonical = realpathSync(realClone);

    const msg = `Could not find \`vite\` from \`${canonical}\` while reading ${canonical}/packages/ui/vite.config.ts.`;
    assert.equal(
      stripCloneDir(msg, linkedClone),
      'Could not find `vite` from `.` while reading packages/ui/vite.config.ts.',
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('upsertDevServerWarning updates warnings with the same code in place', () => {
  const list: DevServerWarning[] = [{ code: 'repo_modified_by_dev_server', message: 'Wrote a.d.ts' }];
  assert.equal(upsertDevServerWarning(list, { code: 'repo_modified_by_dev_server', message: 'Wrote a.d.ts' }), false);
  assert.equal(
    upsertDevServerWarning(list, { code: 'repo_modified_by_dev_server', message: 'Wrote a.d.ts, b.d.ts' }),
    true,
  );
  assert.equal(list.length, 1);
  assert.equal(list[0].message, 'Wrote a.d.ts, b.d.ts');
});
