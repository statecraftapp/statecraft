import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type BuildErrorFields,
  DETAIL_MAX_CHARS,
  DETAIL_MAX_LINES,
  cleanBuildDetail,
  currentBuildFailure,
  cleanSharedText,
  redactHomePaths,
  redactUrlCredentials,
  REBUILD_STALE_MS,
  isRebuilding,
  redactValues,
  sharedBuildFailure,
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

test('this computer\u2019s failure is current, with its title and reason', () => {
  const f = currentBuildFailure(failed(2_000));
  assert.ok(f);
  assert.equal(f.title, '`./statecraft.yaml` is not valid');
  assert.match(f.detail ?? '', /must be in quotes/);
  assert.equal(f.suggestion, null);
  assert.equal(f.failedAtMs, 2_000);
});

test('no lastBuild, a build in progress, or an ok build is not a failure', () => {
  assert.equal(currentBuildFailure(undefined), null);
  assert.equal(currentBuildFailure(null), null);
  assert.equal(currentBuildFailure({ status: 'ok', startedAtMs: 1, completedAtMs: 2 }), null);
  assert.equal(currentBuildFailure({ status: 'building', startedAtMs: 1 }), null);
});

test('a failure with no completion time uses its start time', () => {
  const lb = { status: 'failed', startedAtMs: 5_000, error: unquoted };
  assert.equal(currentBuildFailure(lb)?.failedAtMs, 5_000);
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

test('a home folder with a space in its name is removed', () => {
  assert.equal(redactHomePaths('at /Users/Ana Smith/code/x.ts'), 'at ~/code/x.ts');
  assert.equal(redactHomePaths('at C:\\Users\\Ana Smith\\code'), 'at ~\\code');
  // Prose after a bare home folder is kept.
  assert.equal(redactHomePaths('/home/bob and /tmp/x'), '~ and /tmp/x');
  assert.equal(
    redactHomePaths('Looked in /home/runner and node_modules/foo'),
    'Looked in ~ and node_modules/foo',
  );
  assert.equal(redactHomePaths('/Users/ana copied it to dist/x.js'), '~ copied it to dist/x.js');
});

test('a home folder name of three or more words is removed whole', () => {
  assert.equal(redactHomePaths('/Users/Ana Maria Smith/code/x.ts'), '~/code/x.ts');
  assert.equal(redactHomePaths('C:\\Users\\Ana Maria Smith\\code\\x'), '~\\code\\x');
  assert.equal(redactHomePaths('at /Users/Ana de Souza/code'), 'at ~/code');
  assert.equal(redactHomePaths('at /home/José Luis García López/x'), 'at ~/x');
  assert.equal(redactHomePaths('at /Users/ana smith/code'), 'at ~/code');
  // Lower-case prose after a home folder is kept.
  assert.equal(redactHomePaths('in /home/runner and node_modules/foo'), 'in ~ and node_modules/foo');
  assert.equal(redactHomePaths('/Users/ana copied it to the dist/x.js'), '~ copied it to the dist/x.js');
});

test('credentials in URLs and named secret values are removed', () => {
  assert.equal(
    redactUrlCredentials('git clone https://x-access-token:ghs_abc@github.com/acme/ui.git'),
    'git clone https://[removed]@github.com/acme/ui.git',
  );
  assert.equal(redactUrlCredentials('see https://registry.npmjs.org/@acme/ui'), 'see https://registry.npmjs.org/@acme/ui');
  assert.equal(redactUrlCredentials('https://user:p@ss@github.com/x'), 'https://[removed]@github.com/x');
  assert.equal(redactUrlCredentials('https://api.x.com?email=a@b.com'), 'https://api.x.com?email=a@b.com');
  assert.equal(redactUrlCredentials('https://api.x.com#a@b.com'), 'https://api.x.com#a@b.com');
  assert.equal(
    redactUrlCredentials('https://u:pw@api.x.com?email=a@b.com'),
    'https://[removed]@api.x.com?email=a@b.com',
  );
  assert.equal(redactValues('token s3cr3t-value-123 and 1', ['s3cr3t-value-123', '1']), 'token [removed] and 1');
  assert.equal(cleanSharedText('/Users/ana/x s3cr3t-value-123', ['s3cr3t-value-123']), '~/x [removed]');
});

test('the reason is cut without splitting an emoji', () => {
  const out = cleanBuildDetail('\u{1F600}'.repeat(DETAIL_MAX_CHARS + 5)) ?? '';
  assert.equal(Array.from(out).length, DETAIL_MAX_CHARS);
  assert.ok(!/[\uD800-\uDBFF]…$/.test(out));
});

const failure = {
  title: unquoted.title,
  stage: 'build' as const,
  failedAtMs: 5,
  basePublishedAt: 10,
};

test('the pages show a member’s failure while its publish is current, and never on a CI row', () => {
  const row = { publishedBundle: { publishedAt: 10 } };
  assert.equal(sharedBuildFailure(row, failure, 100)?.title, unquoted.title);
  assert.equal(sharedBuildFailure(row, null, 100), null);
  assert.equal(sharedBuildFailure({ publishedBundle: { publishedAt: 11 } }, failure, 100), null);
  assert.ok(sharedBuildFailure({}, { ...failure, basePublishedAt: 0 }, 100));
  assert.equal(sharedBuildFailure({ ...row, manifestSource: 'ci' }, failure, 100), null);
  assert.equal(
    sharedBuildFailure({ publishedBundle: { publishedAt: 10, publisherKind: 'ci' as const } }, failure, 100),
    null,
  );
});

test('a rebuild counts as running only until the stale limit', () => {
  const row = { publishedBundle: { publishedAt: 10 } };
  const rebuilding = { ...failure, rebuildStartedAtMs: 1_000 };
  assert.equal(sharedBuildFailure(row, rebuilding, 1_000 + REBUILD_STALE_MS - 1)?.rebuildStartedAtMs, 1_000);
  const stale = sharedBuildFailure(row, rebuilding, 1_000 + REBUILD_STALE_MS);
  assert.ok(stale);
  assert.equal(stale.rebuildStartedAtMs, undefined);
  assert.equal(isRebuilding(undefined, 0), false);
});
