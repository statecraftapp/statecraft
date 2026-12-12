import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpTokenRefusal } from '../repoIngest/git.js';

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
