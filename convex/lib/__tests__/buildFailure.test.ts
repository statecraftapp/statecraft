import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type BuildErrorFields,
  DETAIL_MAX_CHARS,
  DETAIL_MAX_LINES,
  cleanBuildDetail,
  currentBuildFailure,
  redactHomePaths,
  shareableLastBuild,
} from '../buildFailure';

const unquoted: BuildErrorFields = {
  title: '`./statecraft.yaml` is not valid',
  detail:
    '`node.version` must be in quotes, such as `version: "22.12.0"`. This one was read as 20.1.',
};

const failed = (completedAtMs: number, error: BuildErrorFields = unquoted) => ({
  attemptId: 'a1',
  startedAtMs: completedAtMs - 50,
  phase: 'build' as const,
  status: 'failed' as const,
  completedAtMs,
  error,
});

test('a failure newer than the last publish is current, with its title and reason', () => {
  const f = currentBuildFailure(failed(2_000), 1_000);
  assert.ok(f);
  assert.equal(f.title, '`./statecraft.yaml` is not valid');
  assert.match(f.detail ?? '', /must be in quotes/);
  assert.equal(f.suggestion, null);
  assert.equal(f.failedAtMs, 2_000);
});

test('a failure with no publish at all is current', () => {
  assert.ok(currentBuildFailure(failed(2_000), undefined));
  assert.ok(currentBuildFailure(failed(2_000), null));
});

test('a publish after the failure supersedes it', () => {
  assert.equal(currentBuildFailure(failed(2_000), 3_000), null);
  assert.equal(currentBuildFailure(failed(2_000), 2_000), null);
});

test('no lastBuild, a build in progress, or an ok build is not a failure', () => {
  assert.equal(currentBuildFailure(undefined, 1), null);
  assert.equal(currentBuildFailure(null), null);
  assert.equal(currentBuildFailure({ status: 'ok', startedAtMs: 1, completedAtMs: 2 }), null);
  assert.equal(currentBuildFailure({ status: 'building', startedAtMs: 1 }), null);
});

test('a failure with no completion time uses its start time', () => {
  const lb = { status: 'failed', startedAtMs: 5_000, error: unquoted };
  assert.equal(currentBuildFailure(lb, 4_000)?.failedAtMs, 5_000);
  assert.equal(currentBuildFailure(lb, 6_000), null);
});

test('the suggestion is kept', () => {
  const f = currentBuildFailure(failed(2, { ...unquoted, suggestion: 'Run `pnpm install`.' }));
  assert.equal(f?.suggestion, 'Run `pnpm install`.');
});

test('the loader\u2019s absolute manifest path is removed from the reason', () => {
  const f = currentBuildFailure(
    failed(2, {
      title: '`./statecraft.yaml` is not valid',
      detail: 'manifest at /Users/ana/code/app/statecraft.yaml: `node.version` must be in quotes.',
    }),
  );
  assert.equal(f?.detail, '`node.version` must be in quotes.');
});

test('home folders become ~ in every field', () => {
  assert.equal(
    redactHomePaths('at /Users/ana/code/x.ts and /home/bob/y.ts and C:\\Users\\cy\\z.ts and /root/w'),
    'at ~/code/x.ts and ~/y.ts and ~\\z.ts and ~/w',
  );
  const f = currentBuildFailure(
    failed(2, {
      title: 'Vite build failed in /Users/ana/code/app',
      detail: 'Could not resolve /Users/ana/code/app/src/a.ts',
      suggestion: 'Check /home/ana/app/vite.config.ts',
    }),
  );
  assert.equal(f?.title, 'Vite build failed in ~/code/app');
  assert.equal(f?.detail, 'Could not resolve ~/code/app/src/a.ts');
  assert.equal(f?.suggestion, 'Check ~/app/vite.config.ts');
});

test('the reason is cut to the line limit', () => {
  const detail = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
  const out = cleanBuildDetail(detail) ?? '';
  assert.equal(out.split('\n').length, DETAIL_MAX_LINES);
  assert.ok(out.startsWith('line 1\n'));
  assert.ok(out.endsWith(`line ${DETAIL_MAX_LINES}…`));
});

test('the reason is cut to the character limit', () => {
  const out = cleanBuildDetail('x'.repeat(5_000)) ?? '';
  assert.equal(out.length, DETAIL_MAX_CHARS);
  assert.ok(out.endsWith('…'));
});

test('a short reason is not cut, and an empty one is null', () => {
  assert.equal(cleanBuildDetail('one\n\n\ntwo\n\n'), 'one\n\ntwo');
  assert.equal(cleanBuildDetail('  \n\n'), null);
});

test('the shared lastBuild has no home folder in it', () => {
  const lb = failed(2, {
    title: 't',
    detail: 'at /Users/ana/code/app/src/a.ts',
    logPath: '/Users/ana/code/app/.statecraft-live-build/ui/build.log',
  });
  const out = shareableLastBuild(lb);
  assert.equal(out?.error?.detail, 'at ~/code/app/src/a.ts');
  assert.equal(out?.error?.logPath, '~/code/app/.statecraft-live-build/ui/build.log');
  assert.equal(out?.error?.suggestion, undefined);
  assert.equal(shareableLastBuild(undefined), undefined);
  const ok = { attemptId: 'a', startedAtMs: 1, phase: 'build', status: 'ok' };
  assert.equal(shareableLastBuild(ok), ok);
});
