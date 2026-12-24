// Runs the shared git address cases against `ssrfGuard.ts`. The daemon and the
// local editor server run the same file, so the 3 copies of the rules agree.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkGitHostForSsrf,
  isMetadataHost,
  isPrivateHost,
  normalizeGitHost,
  parseGitHost,
  parseRepoAddress,
  type SsrfOptions,
} from '../ssrfGuard';

const here = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(
  readFileSync(path.resolve(here, '../../../daemon/core/src/git_address_cases.json'), 'utf8'),
) as {
  parseGitHost: Array<{ input: string; expect: unknown }>;
  normalizeGitHost: Array<{ input: string; expect: string | null }>;
  checkGitHost: Array<{ input: string; opts: SsrfOptions; ok: boolean; reason?: string }>;
  hostClass: Array<{ host: string; private: boolean; metadata: boolean }>;
  repoAddress: Array<{ input: string; opts: SsrfOptions; expect: Record<string, string> }>;
};

test('parseGitHost reads every shared case', () => {
  for (const c of cases.parseGitHost) assert.deepEqual(parseGitHost(c.input), c.expect, c.input);
});

test('normalizeGitHost gives the stored form for every shared case', () => {
  for (const c of cases.normalizeGitHost) assert.equal(normalizeGitHost(c.input), c.expect, c.input);
});

test('checkGitHostForSsrf agrees with every shared case', () => {
  for (const c of cases.checkGitHost) {
    const got = checkGitHostForSsrf(c.input, c.opts);
    assert.equal(got.ok, c.ok, `${c.input} ${JSON.stringify(c.opts)}`);
    assert.equal(got.reason, c.reason, `${c.input} ${JSON.stringify(c.opts)}`);
  }
});

test('isPrivateHost and isMetadataHost classify every shared case', () => {
  for (const c of cases.hostClass) {
    assert.equal(isPrivateHost(c.host), c.private, c.host);
    assert.equal(isMetadataHost(c.host), c.metadata, c.host);
  }
});

test('parseRepoAddress reads every shared case', () => {
  for (const c of cases.repoAddress) {
    const got = parseRepoAddress(c.input, c.opts);
    const shape = got.ok
      ? { transport: got.transport, hostname: got.hostname, port: got.port, user: got.user, host: got.host, path: got.path }
      : { error: got.reason };
    assert.deepEqual(shape, c.expect, `${c.input} ${JSON.stringify(c.opts)}`);
  }
});

test('the https and SSH forms of one repository give the same host name and path', () => {
  const opts = { allowPrivate: true, allowSsh: true };
  const a = parseRepoAddress('git@github.com:twentyhq/twenty.git', opts);
  const b = parseRepoAddress('https://github.com/twentyhq/twenty', opts);
  assert.ok(a.ok && b.ok);
  assert.equal(a.hostname, b.hostname);
  assert.equal(a.path, b.path);
});
