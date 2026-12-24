import assert from 'node:assert/strict';
import test from 'node:test';
import { watchIgnored } from '../serveWebpack';

const live = '/repo/.statecraft-live-build/ui/serve/live-frames';
const NEXT = /^((?:[^/]*(?:\/|$))*)(\.(git|next)|node_modules)(\/((?:[^/]*(?:\/|$))*)(?:$|\/))?/;

test("Statecraft's own folders are ignored, except the live frames folder", () => {
  const ignored = watchIgnored(undefined, live);
  assert.ok(ignored.test('/repo/.statecraft-live-build/ui/serve/dist/build-manifest.json'));
  assert.ok(ignored.test('/repo/.statecraft-ci-build/ui/dist/bundle.css'));
  assert.ok(ignored.test('/repo/.statecraft-live-build/other/serve/live-frames/f1.jsx'));
  assert.ok(ignored.test('/repo/node_modules/react/index.js'));
  assert.ok(!ignored.test(`${live}/f1.jsx`));
  assert.ok(!ignored.test(live));
  assert.ok(!ignored.test('/repo/app/globals.css'));
});

test("a pattern from the config, such as Next's, still applies", () => {
  const ignored = watchIgnored(NEXT, live);
  assert.ok(ignored.test('/repo/.next/cache/x'));
  assert.ok(ignored.test('/repo/.statecraft-ci-build/x.js'));
  assert.ok(!ignored.test('/repo/components/price.tsx'));
});

test('globs from the config become part of the pattern', () => {
  const ignored = watchIgnored(['**/coverage/**', 'tmp/*.log'], live);
  assert.ok(ignored.test('/repo/coverage/lcov.info'));
  assert.ok(ignored.test('tmp/a.log'));
  assert.ok(!ignored.test('/repo/src/a.tsx'));
});
