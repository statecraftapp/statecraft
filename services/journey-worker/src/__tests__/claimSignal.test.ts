import assert from 'node:assert/strict';
import test from 'node:test';
import { Wakeup } from '../claimSignal';

test('wait resolves early when woken', async () => {
  const wakeup = new Wakeup();
  const started = Date.now();
  const waiting = wakeup.wait(10_000);
  setTimeout(() => wakeup.wake(), 10);
  await waiting;
  assert.ok(Date.now() - started < 5_000);
});

test('a wake with nobody waiting makes the next wait return at once', async () => {
  const wakeup = new Wakeup();
  wakeup.wake();
  const started = Date.now();
  await wakeup.wait(10_000);
  assert.ok(Date.now() - started < 5_000);
});

test('a wake is used once', async () => {
  const wakeup = new Wakeup();
  wakeup.wake();
  wakeup.wake();
  await wakeup.wait(10_000);
  const started = Date.now();
  await wakeup.wait(50);
  assert.ok(Date.now() - started >= 40);
});

test('wait resolves after the fallback time with no wake', async () => {
  const wakeup = new Wakeup();
  const started = Date.now();
  await wakeup.wait(50);
  assert.ok(Date.now() - started >= 40);
});
