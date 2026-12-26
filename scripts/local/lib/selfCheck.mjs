// Checks a team server's setup once it is running, and logs one plain line for
// each problem found. Nothing here stops the server: some checks can fail for a
// few minutes after a first start, while a proxy gets its certificates.
import { createPrivateKey } from 'node:crypto';
import nodemailer from 'nodemailer';

const RETRY_DELAYS_MS = [0, 15_000, 30_000, 60_000, 120_000];

async function reachable(url, fetchImpl) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    return res.ok ? null : `it answered ${res.status}`;
  } catch (err) {
    const cause = err?.cause?.code || err?.cause?.message || err?.message || String(err);
    return String(cause);
  }
}

// Tries for about 4 minutes before reporting, since Caddy and the platforms'
// proxies can take that long to get a certificate on a first start.
async function reachableWithRetry(url, fetchImpl, sleep) {
  let reason = null;
  for (const delay of RETRY_DELAYS_MS) {
    if (delay) await sleep(delay);
    reason = await reachable(url, fetchImpl);
    if (!reason) return null;
  }
  return reason;
}

const set = (env, name) => Boolean(env[name]?.trim());

// Settings that only work as a group. Some set and some not is almost always a
// typo or a missed line.
const GROUPS = [
  { label: 'Sign in with GitHub', names: ['AUTH_GITHUB_ID', 'AUTH_GITHUB_SECRET'] },
  { label: 'Sign in with Google', names: ['AUTH_GOOGLE_ID', 'AUTH_GOOGLE_SECRET'] },
  {
    label: 'The GitHub App',
    names: ['GITHUB_APP_ID', 'GITHUB_APP_SLUG', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_WEBHOOK_SECRET'],
  },
  {
    label: 'GitHub App user sign-in',
    names: ['GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET'],
  },
  { label: 'GitLab sign-in', names: ['GITLAB_OAUTH_CLIENT_ID', 'GITLAB_OAUTH_CLIENT_SECRET'] },
  { label: 'Figma import', names: ['FIGMA_CLIENT_ID', 'FIGMA_CLIENT_SECRET'] },
];

/** Problems that can be read from the settings alone. Returns plain sentences. */
export function settingsProblems(env) {
  const problems = [];
  for (const { label, names } of GROUPS) {
    const missing = names.filter((n) => !set(env, n));
    if (missing.length > 0 && missing.length < names.length) {
      problems.push(`${label} is not set up, because ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} missing.`);
    }
  }
  if (set(env, 'GITHUB_APP_PRIVATE_KEY')) {
    try {
      createPrivateKey(env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n'));
    } catch {
      problems.push(
        'GITHUB_APP_PRIVATE_KEY is not a readable private key. Paste the whole .pem file GitHub gave you, including the BEGIN and END lines.',
      );
    }
  }
  const from = set(env, 'EMAIL_FROM') || set(env, 'MAILERSEND_FROM');
  const transport = set(env, 'SMTP_URL') || set(env, 'MAILERSEND_API_KEY');
  if (from && !transport) problems.push('Email is not set up, because SMTP_URL is missing.');
  if (transport && !from) problems.push('Email is not set up, because EMAIL_FROM is missing.');
  return problems;
}

/**
 * Runs every check, logs a line for each problem, and returns the report that
 * the Server setup page shows (see backend/serverSetup.ts).
 *
 * @param {object} opts
 * @param {{ editor: string, canvas: string }} opts.urls
 * @param {Record<string, string | undefined>} opts.env
 * @param {(line: string) => void} opts.log
 * @param {boolean} [opts.retry] keep trying the addresses for about 4 minutes,
 *        for a first start. Off for "Check again".
 * @param {() => { worker: boolean, relay: boolean }} [opts.processes]
 * @param {number} [opts.parallelRuns]
 * @param {string} [opts.version]
 */
export async function runSelfCheck({
  urls,
  env,
  log,
  retry = true,
  processes = () => ({ worker: true, relay: true }),
  parallelRuns = 0,
  version = '',
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const say = (line) => log(`Setup check: ${line}`);
  const problems = settingsProblems(env);
  for (const problem of problems) say(problem);

  // Sign-up is invite-only unless SIGN_UP_EMAILS says otherwise. `*` opens it.
  if ((env.SIGN_UP_EMAILS ?? '').split(',').some((e) => e.trim() === '*')) {
    say(`anyone who can open ${urls.editor} can create an account, because SIGN_UP_EMAILS is *.`);
  }

  let smtp;
  if (set(env, 'SMTP_URL') && (set(env, 'EMAIL_FROM') || set(env, 'MAILERSEND_FROM'))) {
    const transport = nodemailer.createTransport(env.SMTP_URL.trim());
    try {
      await transport.verify();
      smtp = { ok: true };
      say('connected to the SMTP server.');
    } catch (err) {
      const detail = String(err?.message ?? err);
      smtp = { ok: false, detail };
      const line = `cannot connect to the SMTP server in SMTP_URL (${detail}). Sign-up codes and invitations will not arrive.`;
      problems.push(line.charAt(0).toUpperCase() + line.slice(1));
      say(line);
    } finally {
      transport.close();
    }
  }

  // Sign-in checks each token against the keys at the editor's public address,
  // so the server must be able to reach itself there.
  const check = retry
    ? (url) => reachableWithRetry(url, fetchImpl, sleep)
    : (url) => reachable(url, fetchImpl);
  const [editorProblem, canvasProblem] = await Promise.all([
    check(`${urls.editor}/.well-known/jwks.json`),
    check(`${urls.canvas}/healthz`),
  ]);
  if (editorProblem) {
    say(
      `this server cannot reach its own editor address, ${urls.editor} (${editorProblem}). ` +
        'Sign-in will fail until it can. Check that the address points at this server, and that the server can open it.',
    );
  }
  if (canvasProblem) {
    say(
      `this server cannot reach its canvas address, ${urls.canvas} (${canvasProblem}). ` +
        'Projects will not show on the canvas. Check that the address points at this server.',
    );
  }
  if (!editorProblem && !canvasProblem) say(`the editor and canvas addresses both reach this server.`);

  const { worker, relay } = processes();
  return {
    checkedAt: Date.now(),
    version,
    problems,
    editor: editorProblem ? { ok: false, detail: editorProblem } : { ok: true },
    canvas: canvasProblem ? { ok: false, detail: canvasProblem } : { ok: true },
    ...(smtp ? { smtp } : {}),
    worker,
    relay,
    parallelRuns,
  };
}
