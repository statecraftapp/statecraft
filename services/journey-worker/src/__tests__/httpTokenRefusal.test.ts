import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkHttpTokenHost, httpTokenRefusal } from '../repoIngest/git.js';

const resolvesTo = (addresses: string[]) => async () => addresses;
const fails = async (): Promise<string[]> => {
  throw new Error('ENOTFOUND');
};

test('a token may go to an https host without a lookup', async () => {
  assert.equal(await httpTokenRefusal('git.example.com', fails), null);
  assert.equal(await httpTokenRefusal('https://git.example.com', fails), null);
});

test('a token may go over http to loopback and private addresses', async () => {
  assert.equal(await httpTokenRefusal('http://127.0.0.1:3000', fails), null);
  assert.equal(await httpTokenRefusal('http://[::1]:3000', fails), null);
  assert.equal(await httpTokenRefusal('http://gitea:3000', resolvesTo(['192.168.1.20'])), null);
  assert.equal(await httpTokenRefusal('http://localhost:3000', resolvesTo(['127.0.0.1', '::1'])), null);
});

test('a token never goes over http to a public address', async () => {
  for (const [host, resolve] of [
    ['http://8.8.8.8', fails],
    ['http://git.example.com', resolvesTo(['93.184.216.34'])],
    // One public address among private ones is enough to refuse.
    ['http://git.corp', resolvesTo(['10.0.0.1', '93.184.216.34'])],
    // A host that does not resolve is refused.
    ['http://git.corp', fails],
  ] as const) {
    const refusal = await httpTokenRefusal(host, resolve);
    assert.match(refusal ?? '', /uses http, so Statecraft will not send your access token/, host);
  }
});

test('git connects to the checked address and follows no redirect when a token goes over http', async () => {
  assert.deepEqual(await checkHttpTokenHost('http://gitea:3000', resolvesTo(['192.168.1.20'])), {
    refusal: null,
    gitOpts: ['-c', 'http.followRedirects=false', '-c', 'http.curloptResolve=gitea:3000:192.168.1.20'],
  });
  assert.deepEqual((await checkHttpTokenHost('http://git.corp', resolvesTo(['fd00::5']))).gitOpts, [
    '-c',
    'http.followRedirects=false',
    '-c',
    'http.curloptResolve=git.corp:80:[fd00::5]',
  ]);
  // Every checked address is given, so curl can try the next one.
  assert.deepEqual((await checkHttpTokenHost('http://macbookpro:18997', resolvesTo(['fd00::7', '192.168.178.79']))).gitOpts, [
    '-c',
    'http.followRedirects=false',
    '-c',
    'http.curloptResolve=macbookpro:18997:[fd00::7],192.168.178.79',
  ]);
  // An address needs no pin, and https needs neither option.
  assert.deepEqual((await checkHttpTokenHost('http://10.0.0.5:8080', fails)).gitOpts, ['-c', 'http.followRedirects=false']);
  assert.deepEqual(await checkHttpTokenHost('https://git.example.com', fails), { refusal: null, gitOpts: [] });
});

test('a token never goes over http to cloud metadata or link-local addresses even when private hosts are allowed', async () => {
  for (const [host, resolve] of [
    ['http://169.254.169.254', fails],
    ['http://git.corp', resolvesTo(['169.254.169.254'])],
    ['http://git.corp', resolvesTo(['10.0.0.5', '169.254.169.254'])],
    ['http://git.corp', resolvesTo(['fe80::1'])],
  ] as const) {
    const checked = await checkHttpTokenHost(host, resolve, { allowPrivate: true });
    assert.ok(checked.refusal, `expected refusal for ${host}`);
    assert.deepEqual(checked.gitOpts, []);
  }
});
