import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { runSelfCheck, settingsProblems } from '../lib/selfCheck.mjs';

test('settingsProblems reports half-configured groups and a bad key', () => {
  assert.deepEqual(settingsProblems({}), []);
  assert.deepEqual(settingsProblems({ AUTH_GITHUB_ID: 'x' }), [
    'Sign in with GitHub is not set up, because AUTH_GITHUB_SECRET is missing.',
  ]);
  const problems = settingsProblems({ GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'not a key' });
  assert.ok(problems.some((p) => p.startsWith('The GitHub App is not set up, because GITHUB_APP_SLUG and GITHUB_APP_WEBHOOK_SECRET are missing.')));
  assert.ok(problems.some((p) => p.startsWith('GITHUB_APP_PRIVATE_KEY is not a readable private key.')));
  assert.deepEqual(settingsProblems({ SMTP_URL: 'smtp://mail' }), ['Email is not set up, because EMAIL_FROM is missing.']);
});

test('settingsProblems accepts a private key pasted with literal \\n', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString().trimEnd().replace(/\n/g, '\\n');
  assert.deepEqual(settingsProblems({ GITHUB_APP_PRIVATE_KEY: pem }).filter((p) => p.includes('readable')), []);
});

test('runSelfCheck reports an address the server cannot reach', async () => {
  const lines = [];
  await runSelfCheck({
    urls: { editor: 'https://editor.acme.com', canvas: 'https://canvas.acme.com' },
    env: { SIGN_UP_EMAILS: '@acme.com' },
    log: (l) => lines.push(l),
    sleep: async () => {},
    fetchImpl: async (url) => {
      if (url.startsWith('https://editor.')) return new Response('{}', { status: 200 });
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    },
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /cannot reach its canvas address, https:\/\/canvas\.acme\.com \(ENOTFOUND\)/);
});

test('runSelfCheck returns the report the setup page shows', async () => {
  const report = await runSelfCheck({
    urls: { editor: 'https://editor.acme.com', canvas: 'https://canvas.acme.com' },
    env: { SIGN_UP_EMAILS: '@acme.com', AUTH_GOOGLE_ID: 'x' },
    log: () => {},
    retry: false,
    version: '1.0.4',
    parallelRuns: 2,
    processes: () => ({ worker: true, relay: false }),
    fetchImpl: async (url) => new Response('', { status: url.includes('canvas') ? 502 : 200 }),
  });
  assert.equal(report.version, '1.0.4');
  assert.equal(report.parallelRuns, 2);
  assert.deepEqual(report.editor, { ok: true });
  assert.deepEqual(report.canvas, { ok: false, detail: 'it answered 502' });
  assert.equal(report.worker, true);
  assert.equal(report.relay, false);
  assert.deepEqual(report.problems, ['Sign in with Google is not set up, because AUTH_GOOGLE_SECRET is missing.']);
  assert.equal('smtp' in report, false);
});

test('runSelfCheck warns when anyone can sign up', async () => {
  const lines = [];
  await runSelfCheck({
    urls: { editor: 'https://editor.acme.com', canvas: 'https://canvas.acme.com' },
    env: { SIGN_UP_EMAILS: '*' },
    log: (l) => lines.push(l),
    sleep: async () => {},
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });
  assert.match(lines[0], /anyone who can open https:\/\/editor\.acme\.com can create an account/);
  assert.match(lines[1], /both reach this server/);
});

test('interestingLines keeps warnings, errors and failed background jobs', async () => {
  const { interestingLines } = await import('../lib/functionLogs.mjs');
  assert.deepEqual(
    interestingLines([
      { kind: 'Progress', identifier: 'smtp:send', logLines: ["[ERROR] '[email] SMTP send failed'", '[LOG] fine'] },
      { kind: 'Completion', identifier: 'crons:sweep', caller: 'Cron', error: 'Boom\n at x', logLines: [] },
      { kind: 'Completion', identifier: 'users:me', caller: 'HttpApi', error: 'Not signed in', logLines: [] },
      { kind: 'Completion', identifier: 'a:b', logLines: [{ level: 'WARN', messages: ['careful'] }] },
    ]),
    ["smtp:send: [ERROR] '[email] SMTP send failed'", 'crons:sweep: [ERROR] Boom', 'a:b: [WARN] careful'],
  );
});
