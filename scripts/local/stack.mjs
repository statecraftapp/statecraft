#!/usr/bin/env node
// The launcher behind `statecraft local start`, the desktop app,
// `npm run local`, and the Docker image.
//
// It starts and supervises the whole product:
//
//   convex-local-backend   Convex's open-source backend (SQLite + files on disk)
//   worker                 services/journey-worker, polling for agent runs
//   relay                  services/relay, for folder imports (team server
//                          only; on one machine the worker reads the folder)
//   editor + canvas        the prebuilt web app
//   sync (--sync)          `statecraft sync --local`, folder sync into
//                          ~/Statecraft; one machine only
//
// Two shapes:
//
//   one machine (default)  everything on loopback, editor and canvas on two
//                          *.localhost origins, one user signed in silently.
//                          State in `~/.statecraft/local/` (--data-dir).
//   --server               a team server. Every process stays on loopback
//                          except one front port (PORT, default 8080) that
//                          routes by Host header across two public origins:
//                          editor (SPA, Convex API, HTTP actions and `/relay`)
//                          and canvas (sandboxed canvas and `/p/...` previews).
//                          Public URLs come from STATECRAFT_DOMAIN or
//                          STATECRAFT_EDITOR_URL + STATECRAFT_CANVAS_URL.
//                          People sign in with a password, or GitHub / Google
//                          if configured.
//
// Output contract for the processes that wrap this one (the Rust CLI and the
// desktop app): human-readable progress lines on stderr, and exactly one line
// on stdout once everything is up:
//
//   ready {"editorUrl":…,"canvasUrl":…,"convexUrl":…,"convexSiteUrl":…,"localSignInSecret":…}
//
// SIGINT / SIGTERM stops every child and exits 0.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { issueAdminKey } from './lib/adminKey.mjs';
import { ensureBackendBinary } from './lib/backendBinary.mjs';
import { pushFunctions, runMutation, runQuery, setEnv, waitForBackend } from './lib/convexApi.mjs';
import { defaultDataDir, layout } from './lib/paths.mjs';
import { securityHeaders } from './lib/csp.mjs';
import { createLocalApi } from './lib/localApi.mjs';
import { scrubArgv } from './lib/scrubArgv.mjs';
import { runSelfCheck } from './lib/selfCheck.mjs';
import { followFunctionLogs } from './lib/functionLogs.mjs';
import {
  createServerCanvasRoute,
  createServerEditorRoute,
  resolveServerUrls,
  startRouter,
  startStaticServer,
} from './lib/server.mjs';

const INSTANCE_NAME = 'statecraft-local';
const MIN_NODE_MAJOR = 22;

// Settings a team server's operator may supply in the container environment.
// Each is copied onto the backend when set and removed from it when not, so
// the container's environment is the whole truth. See `.env.example`.
const OPERATOR_ENV = [
  'ANTHROPIC_API_KEY',
  'SIGN_UP_EMAILS',
  'ADMIN_EMAILS',
  'AUTH_GITHUB_ID',
  'AUTH_GITHUB_SECRET',
  'AUTH_GOOGLE_ID',
  'AUTH_GOOGLE_SECRET',
  'EMAIL_FROM',
  'SMTP_URL',
  'MAILERSEND_API_KEY',
  'MAILERSEND_FROM',
  'GITHUB_APP_ID',
  'GITHUB_APP_SLUG',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_APP_WEBHOOK_SECRET',
  'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_OAUTH_CLIENT_ID',
  'GITLAB_OAUTH_CLIENT_SECRET',
  'GITLAB_URL',
  'GITHUB_URL',
  'GITHUB_API_URL',
  'FIGMA_CLIENT_ID',
  'FIGMA_CLIENT_SECRET',
  'STATECRAFT_ALLOW_PRIVATE_HOSTS',
  'STATECRAFT_BLOCK_PRIVATE_HOSTS',
  'STATECRAFT_IMAGE_UPLOADS_PER_HOUR',
  'STATECRAFT_IMAGE_UPLOADS_PER_DAY',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY',
  'STATECRAFT_BUNDLE_JS_MAX_MB',
  'STATECRAFT_BUNDLE_CSS_MAX_MB',
  'STATECRAFT_BUNDLE_TOTAL_MAX_MB',
];

// Operator settings the worker reads as well as the backend: where GitHub and
// GitLab live, and the private-address block for git clones.
const WORKER_OPERATOR_ENV = ['GITLAB_URL', 'GITHUB_URL', 'GITHUB_API_URL', 'STATECRAFT_BLOCK_PRIVATE_HOSTS'];

// Generated once per install and kept in secrets.json. Added to an existing
// file on upgrade rather than regenerated, since rotating an encryption key
// would make every stored token unreadable.
async function generatedSecrets() {
  const keys = await generateKeyPair('RS256', { extractable: true });
  return {
    instanceSecret: randomBytes(32).toString('hex'),
    // @convex-dev/auth reads the PEM with its newlines as spaces.
    jwtPrivateKey: (await exportPKCS8(keys.privateKey)).trimEnd().replace(/\n/g, ' '),
    jwks: JSON.stringify({ keys: [{ use: 'sig', ...(await exportJWK(keys.publicKey)) }] }),
    localSignInSecret: randomBytes(32).toString('base64url'),
    agentKeyEncSecret: randomBytes(32).toString('base64url'),
    relayVerifySecret: randomBytes(32).toString('base64url'),
    // Signs the paths to design systems' dev servers on a team server.
    devServerAccessSecret: randomBytes(32).toString('base64url'),
    // Encrypts GitHub App installation tokens; must be base64 of 32 bytes.
    githubTokenKey: randomBytes(32).toString('base64'),
  };
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    bundle: null,
    dataDir: defaultDataDir(),
    backendPort: null,
    editorPort: 6310,
    canvasPort: 6311,
    backendOnly: false,
    exitWithParent: false,
    server: false,
    sync: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === '--bundle') opts.bundle = path.resolve(next());
    else if (a === '--data-dir') opts.dataDir = path.resolve(next());
    else if (a === '--backend-port') opts.backendPort = Number(next());
    else if (a === '--editor-port') opts.editorPort = Number(next());
    else if (a === '--canvas-port') opts.canvasPort = Number(next());
    else if (a === '--backend-only') opts.backendOnly = true;
    else if (a === '--exit-with-parent') opts.exitWithParent = true;
    else if (a === '--server') opts.server = true;
    else if (a === '--sync') opts.sync = true;
    else if (a === '--help' || a === '-h') {
      process.stderr.write(
        'Usage: stack.mjs [--bundle DIR] [--data-dir DIR] [--backend-port N]\n' +
          '                 [--editor-port N] [--canvas-port N] [--backend-only] [--sync]\n' +
          '       stack.mjs --server [--bundle DIR] [--data-dir DIR]\n',
      );
      process.exit(0);
    } else fail(`Unknown option: ${a}`);
  }
  return opts;
}

function log(msg) {
  process.stderr.write(`${msg}\n`);
}

function fail(msg) {
  log(`statecraft local: ${msg}`);
  process.exit(1);
}

// The bundle is either the directory this file was built into (a release),
// or `dist-local/` at the repo root (a checkout running `npm run local`).
function resolveBundle(explicit) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = explicit
    ? [explicit]
    : [here, path.resolve(here, '../../dist-local')];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  }
  fail(
    explicit
      ? `${explicit} is not a Statecraft local bundle (no manifest.json).`
      : 'No local bundle found. From a checkout, run `npm run build:local` first.',
  );
}

// ---------------------------------------------------------------------------
// Secrets, generated once per install
// ---------------------------------------------------------------------------

async function loadOrCreateSecrets(file) {
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const fresh = await generatedSecrets();
  const missing = Object.keys(fresh).filter((k) => existing[k] === undefined);
  if (missing.length === 0) return existing;
  const secrets = { ...existing };
  for (const k of missing) secrets[k] = fresh[k];
  writeSecrets(file, secrets);
  return secrets;
}

function serverUrls(env) {
  try {
    return resolveServerUrls(env);
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
}

function writeSecrets(file, secrets) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(secrets, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const children = new Map();
let shuttingDown = false;

// stack.json, written from the moment the backend starts and removed on a
// clean exit. It records each child's pid with a piece of its command line,
// so a later start can stop what a SIGKILLed launcher left behind.
let stateFile = null;
const state = { pid: process.pid, startedAt: Date.now(), children: {} };

function writeState() {
  if (!stateFile || shuttingDown) return;
  fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// Each child's log is kept to about 20 MB, plus one older file (`.log.1`).
// One machine rotates on each start. A server also rotates as it writes,
// since a server's children can run for months.
const LOG_MAX_BYTES = 20 * 1024 * 1024;

function openLog(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.log`);
  const rotate = () => {
    try {
      fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
  };
  try {
    if (fs.statSync(file).size > LOG_MAX_BYTES) rotate();
  } catch {
    // No log yet.
  }
  let fd = fs.openSync(file, 'a');
  let size = fs.fstatSync(fd).size;
  let closed = false;
  return {
    get fd() {
      return fd;
    },
    write(chunk) {
      if (closed) return;
      fs.writeSync(fd, chunk);
      size += chunk.length;
      if (size > LOG_MAX_BYTES) {
        fs.closeSync(fd);
        rotate();
        fd = fs.openSync(file, 'a');
        size = 0;
      }
    },
    close() {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    },
  };
}

// `restart`: the worker and relay are restarted with backoff if they die.
// The backend is not, because a backend that will not stay up means the data
// directory or the binary is wrong, and restarting in a loop hides that.
// On a server the container's own log is where people look, so each child's
// output also goes to stderr, a line at a time, prefixed with its name.
let mirrorChildLogs = false;

// The backend logs every request at info, so only its warnings and errors
// are copied; its full log stays in logs/backend.log.
function mirror(name, stream, out) {
  const keep = name === 'backend' ? (line) => /\b(WARN|ERROR)\b|panick/i.test(line) : () => true;
  let pending = '';
  stream.on('data', (chunk) => {
    try {
      out.write(chunk);
    } catch {
      // The file closed as the child exited; stderr still gets the line.
    }
    pending += chunk.toString();
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) if (keep(line)) process.stderr.write(`[${name}] ${line}\n`);
  });
}

// What every child inherits from the launcher: nothing secret. On a team
// server the launcher's environment holds the operator's OAuth secrets, the
// GitHub App's private key and the email key, and the worker runs code from
// the repositories it builds, so each child is handed what it needs by name.
const INHERITED_ENV = [
  'PATH', 'HOME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR',
  'TERM', 'USER', 'LOGNAME', 'NODE_PATH',
  'COREPACK_HOME', 'COREPACK_DEFAULT_TO_LATEST', 'FNM_DIR', 'NVM_DIR', 'VOLTA_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // Where the Docker image keeps Chromium when built with WITH_CHROMIUM=1.
  'PLAYWRIGHT_BROWSERS_PATH',
  // Set by a parent that already enriched PATH, so `statecraft sync` skips
  // the login-shell probe on every restart.
  'STATECRAFT_PATH_ENRICHED',
];

function baseEnv() {
  const env = {};
  for (const k of INHERITED_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

// On a team server the worker and relay run as separate unprivileged users
// (STATECRAFT_WORKER_UID / _GID and STATECRAFT_RELAY_UID / _GID, set by the
// Dockerfile): neither can read the data directory, and repository code a
// build runs as the worker cannot read the relay's environment.
function workerIdentity() {
  const uid = Number(process.env.STATECRAFT_WORKER_UID);
  const gid = Number(process.env.STATECRAFT_WORKER_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return {};
  return { uid, gid, home: process.env.STATECRAFT_WORKER_HOME };
}

/**
 * Let the worker reach its own folder on the data volume and nothing else
 * there. Everything else in the data directory becomes owner-only, then the
 * directory itself lets other users pass through to a path they already know,
 * but not list it. New files the stack writes are owner-only too.
 */
function shareHostedWithWorker(p) {
  const worker = workerIdentity();
  if (worker.uid === undefined) return;
  process.umask(0o077);
  for (const name of fs.readdirSync(p.dataDir)) {
    const file = path.join(p.dataDir, name);
    if (file === p.hosted) continue;
    const stat = fs.lstatSync(file);
    if (!stat.isSymbolicLink()) fs.chmodSync(file, stat.mode & 0o700);
  }
  fs.chownSync(p.hosted, worker.uid, worker.gid);
  fs.chmodSync(p.hosted, 0o700);
  fs.chmodSync(p.dataDir, 0o711);
}

function relayIdentity() {
  const uid = Number(process.env.STATECRAFT_RELAY_UID);
  const gid = Number(process.env.STATECRAFT_RELAY_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return {};
  return { uid, gid, home: '/nonexistent' };
}

// `match`: a string in the child's command line that identifies it as this
// stack's, checked with its pid before a later start stops it.
function startChild(name, command, args, { cwd, env, logsDir, restart, identity = {}, match }) {
  let attempts = 0;
  const run = () => {
    if (shuttingDown) return;
    const out = openLog(logsDir, name);
    const child = spawn(command, args, {
      cwd,
      env: { ...baseEnv(), ...(identity.home ? { HOME: identity.home } : {}), ...env },
      ...(identity.uid !== undefined ? { uid: identity.uid, gid: identity.gid } : {}),
      stdio: mirrorChildLogs ? ['ignore', 'pipe', 'pipe'] : ['ignore', out.fd, out.fd],
    });
    if (mirrorChildLogs) {
      mirror(name, child.stdout, out);
      mirror(name, child.stderr, out);
    }
    children.set(name, child);
    if (child.pid !== undefined) {
      state.children[name] = { pid: child.pid, match };
      writeState();
    }
    let gone = false;
    const onGone = (why) => {
      if (gone) return;
      gone = true;
      out.close();
      if (shuttingDown) return;
      log(`${name} stopped (${why}). Its log is ${path.join(logsDir, `${name}.log`)}.`);
      if (!restart) {
        shutdown(1);
        return;
      }
      attempts += 1;
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 5));
      log(`Restarting ${name} in ${Math.round(delay / 1000)} s.`);
      setTimeout(run, delay);
    };
    child.on('exit', (code, signal) => onGone(signal ?? `exit ${code}`));
    // A command that cannot be started (not found, not executable) reports
    // here and may never report 'exit'. Unhandled, it would take the whole
    // launcher down.
    child.on('error', (err) => {
      if (child.pid === undefined) onGone(err.message);
      else log(`${name}: ${err.message}`);
    });
    child.on('spawn', () => {
      // A child that stays up for a minute has recovered.
      setTimeout(() => {
        if (children.get(name) === child && child.exitCode === null) attempts = 0;
      }, 60_000);
    });
  };
  run();
}

let closeServers = [];

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.all(closeServers.map((close) => close().catch(() => {})));
  const exits = [...children.values()]
    .filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null)
    .map(
      (c) =>
        new Promise((resolve) => {
          const kill = setTimeout(() => c.kill('SIGKILL'), 10_000);
          c.once('exit', () => {
            clearTimeout(kill);
            resolve();
          });
          c.kill('SIGTERM');
        }),
    );
  await Promise.all(exits);
  if (stateFile) fs.rmSync(stateFile, { force: true });
  process.exit(code);
}

// A process's command line, or null if there is no such process. Linux
// reads /proc, since the Docker image has no `ps`.
function commandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() || null;
    }
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

// Children a previous launcher recorded and that are still running. A pid
// only counts if its command line still carries the recorded match, so a
// reused pid, or another stack on another data directory, is never touched.
function leftovers(recorded) {
  return Object.entries(recorded ?? {}).filter(
    ([, c]) => typeof c?.match === 'string' && c.match && commandLine(c.pid)?.includes(c.match),
  );
}

// Nothing can run when a launcher is SIGKILLed, so its children are stopped
// here instead, on the next start. The worker and relay also stop on their
// own (exit-with-parent.mjs); the backend has no option for that.
async function stopLeftovers(recorded) {
  let left = leftovers(recorded);
  if (left.length === 0) return;
  log(`Stopping ${left.map(([n]) => n).join(', ')} left running by an earlier start.`);
  for (const [, c] of left) {
    try {
      process.kill(c.pid, 'SIGTERM');
    } catch {
      // Already gone.
    }
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    left = leftovers(Object.fromEntries(left));
    if (left.length === 0) return;
  }
  for (const [, c] of left) {
    try {
      process.kill(c.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
}

// The memory this process may use: the container's limit when there is one,
// otherwise the machine's.
function memoryLimitBytes() {
  const total = os.totalmem();
  for (const file of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try {
      const n = Number(fs.readFileSync(file, 'utf8').trim());
      if (Number.isFinite(n) && n > 0 && n < total) return n;
    } catch {
      // No such file, or "max".
    }
  }
  return total;
}

// One agent run for each 2 GB, between 2 and 4. At least 2, so a parent run
// that waits on a child run it spawned cannot hold the only slot.
function defaultParallelRuns() {
  const gb = memoryLimitBytes() / 2 ** 30;
  return Math.max(2, Math.min(4, Math.floor(gb / 2)));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const major = Number(process.versions.node.split('.')[0]);
  if (major < MIN_NODE_MAJOR) {
    fail(`Statecraft needs Node ${MIN_NODE_MAJOR} or later. This is Node ${process.versions.node}.`);
  }

  // The CLI and the desktop app pass this. If the process that started us
  // goes away by any route (a quit that skips the app's exit handler, a
  // force-quit, a crash, a closed terminal), we are reparented, and we stop
  // too rather than leave a database and a worker running with nothing to
  // stop them.
  if (opts.exitWithParent) {
    const parent = process.ppid;
    setInterval(() => {
      if (process.ppid !== parent) {
        log('The app that started Statecraft has closed. Stopping.');
        shutdown(0);
      }
    }, 2000).unref();
  }

  const bundle = resolveBundle(opts.bundle);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(bundle, 'backend.lock.json'), 'utf8'));
  const p = layout(opts.dataDir);
  fs.mkdirSync(p.convexDir, { recursive: true });
  // Only this user may read the data directory: the database, its files and
  // secrets.json are all under it. On a server the worker runs as someone
  // else, and may reach only its own folder (`shareHostedWithWorker`).
  fs.chmodSync(p.dataDir, 0o700);
  fs.mkdirSync(p.hosted, { recursive: true });
  if (opts.server) shareHostedWithWorker(p);

  // One stack per data directory. A second start reports the running one.
  // A stack.json whose launcher is gone was left by a launcher that did not
  // get to clean up, so stop whatever it left running. The launcher's pid is
  // checked against its command line too: in a restarted container the new
  // launcher often gets the old one's pid.
  if (fs.existsSync(p.state)) {
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(p.state, 'utf8'));
    } catch {
      // A torn write. Treat it as stale.
    }
    if (prev.pid !== process.pid && commandLine(prev.pid)?.includes('stack.mjs')) {
      if (!prev.ready) fail(`Statecraft is already starting (process ${prev.pid}).`);
      process.stdout.write(`ready ${JSON.stringify(prev.ready)}\n`);
      log(`Statecraft is already running at ${prev.ready.editorUrl}.`);
      process.exit(0);
    }
    await stopLeftovers(prev.children);
    fs.rmSync(p.state, { force: true });
  }
  stateFile = p.state;

  const server = opts.server;
  mirrorChildLogs = server;
  let parallelRunsUsed = '0';
  const urls = server ? serverUrls(process.env) : null;

  // Internal ports. On one machine the backend's are also the public URLs.
  // On a server they sit behind the front port and stay on loopback.
  const backendPort = opts.backendPort ?? (server ? 3210 : 3290);
  const sitePort = backendPort + 1;
  const relayPort = backendPort + 2;
  const internalConvexUrl = `http://127.0.0.1:${backendPort}`;
  const internalSiteUrl = `http://127.0.0.1:${sitePort}`;
  const internalRelayUrl = `ws://127.0.0.1:${relayPort}`;

  // On a team server, the editor origin also serves the Convex API, Convex HTTP
  // actions and `/relay` WebSocket, while the canvas origin also serves public
  // `/p/<shareSlug>/s/<stateId>` share links.
  const convexUrl = server ? urls.editor : internalConvexUrl;
  const convexSiteUrl = server ? urls.editor : internalSiteUrl;
  const editorOrigin = server ? urls.editor : `http://editor.localhost:${opts.editorPort}`;
  const canvasOrigin = server ? urls.canvas : `http://canvas.localhost:${opts.canvasPort}`;
  // On one machine the viewer is the editor's own server on another name; on a
  // team server it shares the unauthenticated canvas origin.
  const playOrigin = server ? urls.canvas : `http://play.localhost:${opts.editorPort}`;
  // Daemons on people's own machines dial this; the worker uses the internal one.
  const publicRelayUrl = server ? `${urls.editor.replace(/^http/, 'ws')}/relay` : internalRelayUrl;

  const secrets = await loadOrCreateSecrets(p.secrets);
  const adminKey = issueAdminKey(INSTANCE_NAME, secrets.instanceSecret);

  // 1. Backend. Always on loopback: on a server, the front port proxies it.
  const exe = await ensureBackendBinary(process.env.STATECRAFT_BACKEND_BIN_DIR || p.binDir, lock, log);
  log('Starting the database.');
  startChild(
    'backend',
    exe,
    [
      '--interface', '127.0.0.1',
      '--port', String(backendPort),
      '--site-proxy-port', String(sitePort),
      '--convex-origin', convexUrl,
      '--convex-site', convexSiteUrl,
      '--instance-name', INSTANCE_NAME,
      '--instance-secret', secrets.instanceSecret,
      '--local-storage', p.storage,
      '--disable-beacon',
      p.sqlite,
    ],
    {
      cwd: p.convexDir,
      // The backend runs `"use node"` actions with whichever `node` is first
      // on PATH and refuses anything but an even major from 22. Put the Node
      // running this launcher first, since it has already passed that check.
      env: { PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}` },
      logsDir: p.logs,
      restart: false,
      match: p.sqlite,
    },
  );
  await waitForBackend(internalConvexUrl);
  // The binary takes the instance secret on its command line only, which any
  // user on the machine can read, and the secret mints admin keys. On Linux,
  // overwrite it now that the backend has parsed its arguments, before the
  // worker (another user, on a server) or any build it runs exists.
  if (process.platform === 'linux') {
    const scrubbed = scrubArgv(children.get('backend').pid, secrets.instanceSecret);
    if (!scrubbed.ok) {
      log(
        `Warning: could not hide the database's instance secret from its command line (${scrubbed.reason}). ` +
          'Other users on this machine can read it with ps.',
      );
    }
  }

  // On a server, functions' warnings and errors go to the container log too.
  if (server) {
    const follower = followFunctionLogs({ convexUrl: internalConvexUrl, adminKey, log });
    closeServers.push(async () => follower.stop());
  }

  // 2. Deployment settings. Written every start, because ports and the
  // operator's settings can change. `null` removes a setting. Before the
  // functions, so code evaluated at push time sees them.
  const operatorEnv = server
    ? Object.fromEntries(OPERATOR_ENV.map((k) => [k, process.env[k]?.trim() || null]))
    : {};
  // Trace capture may reach private and loopback hosts on one machine, and on
  // a team server only when the operator opts in. Git clones may reach them
  // unless the operator sets STATECRAFT_BLOCK_PRIVATE_HOSTS (see ssrfGuard.ts).
  const allowPrivateHosts = server
    ? process.env.STATECRAFT_ALLOW_PRIVATE_HOSTS?.trim() === 'true'
    : true;
  await setEnv(internalConvexUrl, adminKey, {
    LOCAL_SINGLE_USER: server ? null : '1',
    LOCAL_SIGNIN_SECRET: server ? null : secrets.localSignInSecret,
    JWT_PRIVATE_KEY: secrets.jwtPrivateKey,
    JWKS: secrets.jwks,
    SITE_URL: editorOrigin,
    APP_URL: editorOrigin,
    DS_ASSET_BASE_URL: canvasOrigin,
    AGENT_KEY_ENC_SECRET: secrets.agentKeyEncSecret,
    JOURNEY_GH_TOKEN_KEY: secrets.githubTokenKey,
    // On one machine the daemon records the folder's path and the worker
    // reads it from disk, so there is no relay.
    FOLDER_RELAY_URL: server ? publicRelayUrl : null,
    FOLDER_RELAY_VERIFY_SECRET: secrets.relayVerifySecret,
    DEV_SERVER_ACCESS_SECRET: server ? secrets.devServerAccessSecret : null,
    ...operatorEnv,
  });

  // 3. Functions, only when this bundle's code differs from what is deployed.
  const deployedFile = path.join(p.dataDir, 'deployed.json');
  const deployed = fs.existsSync(deployedFile) ? JSON.parse(fs.readFileSync(deployedFile, 'utf8')) : {};
  if (deployed.functionsHash !== manifest.functionsHash) {
    log('Installing the backend functions.');
    await pushFunctions(internalConvexUrl, adminKey, path.join(bundle, 'functions', 'push.json'));
    fs.writeFileSync(deployedFile, JSON.stringify({ functionsHash: manifest.functionsHash, version: manifest.version }));
  }

  // Password accounts made while email is off keep working when email is set
  // up later. See convex/passwordAccounts.ts. Does nothing while email is on.
  if (server) {
    await runMutation(internalConvexUrl, adminKey, 'passwordAccounts:exemptAllWhileEmailOff', {}).catch((err) =>
      log(`Could not update password accounts: ${err?.message ?? err}`),
    );
  }

  // 4. A fresh service token for the worker, revoking the last one.
  if (!opts.backendOnly) {
    if (secrets.serviceTokenId) {
      await runMutation(internalConvexUrl, adminKey, 'serviceTokens:revoke', { tokenId: secrets.serviceTokenId }).catch(
        () => {},
      );
    }
    const minted = await runMutation(internalConvexUrl, adminKey, 'serviceTokens:mint', {
      name: server ? 'server worker' : 'local worker',
      scopes: ['journey:run', 'prreview:run'],
    });
    secrets.serviceTokenId = minted.tokenId;
    writeSecrets(p.secrets, secrets);

    // 5. Relay and worker.
    const parallelRuns = process.env.MAX_PARALLEL_RUNS?.trim() || String(defaultParallelRuns());
    parallelRunsUsed = parallelRuns;
    if (server && !process.env.MAX_PARALLEL_RUNS?.trim()) {
      log(`Running up to ${parallelRuns} agent runs at once, based on this server's memory. Set MAX_PARALLEL_RUNS to change it.`);
    }
    // The worker and relay preload exit-with-parent.mjs, so they stop on
    // their own if this launcher dies without stopping them.
    const exitWithParent = path.join(bundle, 'exit-with-parent.mjs');
    const relayScript = path.join(bundle, 'relay', 'relay.mjs');
    if (server) {
      startChild('relay', process.execPath, ['--import', exitWithParent, relayScript], {
        cwd: path.join(bundle, 'relay'),
        env: {
          PORT: String(relayPort),
          HOST: '127.0.0.1',
          CONVEX_SITE_URL: internalSiteUrl,
          FOLDER_RELAY_VERIFY_SECRET: secrets.relayVerifySecret,
        },
        logsDir: p.logs,
        restart: true,
        identity: relayIdentity(),
        match: relayScript,
      });
    }
    const workerDir = path.join(bundle, 'worker', 'services', 'journey-worker');
    startChild('worker', process.execPath, ['--import', exitWithParent, '--import', 'tsx', 'src/boot.ts'], {
      cwd: workerDir,
      env: {
        CONVEX_URL: internalConvexUrl,
        CONVEX_SERVICE_TOKEN: minted.token,
        MAX_PARALLEL_RUNS: parallelRuns,
        WORKER_NAME: server ? 'server' : 'local',
        ...(server ? { FOLDER_RELAY_URL: internalRelayUrl } : {}),
        STATECRAFT_APP_URL: editorOrigin,
        STATECRAFT_BIN: process.env.STATECRAFT_BIN ?? 'statecraft',
        STATECRAFT_HOSTED_DIR: p.hosted,
        NODE_ENV: 'production',
        // Browsers reach dev servers through the front port's `/dev/` route.
        ...(server ? { STATECRAFT_DEV_SERVER_PROXY: '1' } : {}),
        ...(allowPrivateHosts ? { STATECRAFT_ALLOW_PRIVATE_HOSTS: 'true' } : {}),
        ...(server
          ? Object.fromEntries(
              WORKER_OPERATOR_ENV.filter((k) => process.env[k]?.trim()).map((k) => [k, process.env[k].trim()]),
            )
          : {}),
        // On one machine the worker reads chosen folders from disk, keeps
        // clones in the data directory, and runs git with the user's own SSH
        // agent and git config. A team server passes none of these.
        ...(server
          ? {}
          : {
              LOCAL_SINGLE_USER: '1',
              STATECRAFT_CACHE_DIR: p.cache,
              ...Object.fromEntries(
                ['SSH_AUTH_SOCK', 'GIT_SSH_COMMAND', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME']
                  .filter((k) => process.env[k])
                  .map((k) => [k, process.env[k]]),
              ),
            }),
        // The shared fallback key, if the operator set one. The worker strips
        // it from everything it spawns (services/journey-worker/src/childEnv.ts).
        ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}),
        // The model for agent runs, if the operator chose one
        // (services/journey-worker/src/model.ts).
        ...(process.env.ANTHROPIC_MODEL ? { ANTHROPIC_MODEL: process.env.ANTHROPIC_MODEL } : {}),
      },
      logsDir: p.logs,
      restart: true,
      identity: server ? workerIdentity() : {},
      match: `${exitWithParent} --import tsx src/boot.ts`,
    });

    // 6. Folder sync, on one machine only. It signs in as the local user with
    // the secret, which reaches it in its environment and nowhere else (it
    // removes both variables on start). Started after the worker and not
    // waited for: `ready` does not depend on it, and it retries on its own.
    // A sync already running elsewhere (a terminal's `statecraft sync`) holds
    // sync.lock, and this one waits for it.
    if (opts.sync && !server) {
      startChild('sync', process.env.STATECRAFT_BIN ?? 'statecraft', ['sync', '--local', '--exit-with-parent'], {
        cwd: p.dataDir,
        env: {
          STATECRAFT_LOCAL_SIGNIN_SECRET: secrets.localSignInSecret,
          STATECRAFT_CONVEX_URL: internalConvexUrl,
        },
        logsDir: p.logs,
        restart: true,
        match: 'sync --local --exit-with-parent',
      });
    }

    // 7. Editor, play viewer and canvas.
    const origins = { convexUrl, convexSiteUrl, editorOrigin, canvasOrigin, playOrigin, localMode: !server };
    const shared = { convexUrl, convexSiteUrl, editorOrigin, canvasOrigin, playOrigin, localMode: !server, version: manifest.version };
    const editorRoot = path.join(bundle, 'editor');
    const canvasRoot = path.join(bundle, 'canvas');
    if (server) {
      const editorUrl = new URL(urls.editor);
      const canvasUrl = new URL(urls.canvas);
      // Match by `hostname:port` when both URLs share a hostname on distinct
      // external ports; otherwise match by hostname so reverse proxies that
      // include or omit `:443` both hit the route.
      const routeKey =
        editorUrl.hostname.toLowerCase() === canvasUrl.hostname.toLowerCase()
          ? (u) => u.host
          : (u) => u.hostname;
      const front = await startRouter({
        port: Number(process.env.PORT || 8080),
        // Omit address when HOST is unset so Node binds dual-stack IPv6 + IPv4
        // (`::` and `0.0.0.0`), required for IPv6 private networks such as
        // Railway (`*.railway.internal`) and Fly (`fly-local-6pn`).
        address: process.env.HOST || undefined,
        expectedOrigins: [urls.editor, urls.canvas],
        deepHealth: async () => {
          const running = (name) => {
            const c = children.get(name);
            return Boolean(c && c.exitCode === null && c.signalCode === null);
          };
          let backend = false;
          try {
            backend = (await fetch(`${internalConvexUrl}/version`, { signal: AbortSignal.timeout(5000) })).ok;
          } catch {
            // Not answering.
          }
          return { backend, worker: running('worker'), relay: running('relay') };
        },
        routes: {
          [routeKey(editorUrl)]: createServerEditorRoute({
            editorRoot,
            config: shared,
            headers: securityHeaders('editor', origins),
            convexUrl: internalConvexUrl,
            siteUrl: internalSiteUrl,
            relayUrl: `http://127.0.0.1:${relayPort}`,
          }),
          [routeKey(canvasUrl)]: createServerCanvasRoute({
            canvasRoot,
            editorRoot,
            config: shared,
            canvasHeaders: securityHeaders('canvas', origins),
            playHeaders: securityHeaders('play', origins),
            siteUrl: internalSiteUrl,
            devServerSecret: secrets.devServerAccessSecret,
          }),
        },
      });
      closeServers.push(front.close);
    } else {
      // Folder imports from a browser: the editor asks this server to list
      // folders and to serve one to a run. One machine only. See localApi.mjs.
      const localApi = createLocalApi({
        editorOrigin,
        signInSecret: secrets.localSignInSecret,
        convexUrl: internalConvexUrl,
        bin: process.env.STATECRAFT_BIN ?? 'statecraft',
        env: baseEnv(),
        logsDir: p.logs,
        cacheDir: p.cache,
        log,
      });
      // The play viewer gets no sign-in secret. It is its own origin, but it
      // runs the shared project's design-system and state code in srcdoc
      // frames that can read its page.
      const editorPage = {
        root: editorRoot,
        indexFile: 'index.html',
        siteUrl: internalSiteUrl,
      };
      const editor = await startStaticServer({
        api: localApi.handler,
        port: opts.editorPort,
        sites: {
          'editor.localhost': {
            ...editorPage,
            headers: securityHeaders('editor', origins),
            config: { ...shared, localSignInSecret: secrets.localSignInSecret },
          },
          'play.localhost': {
            ...editorPage,
            headers: securityHeaders('play', origins),
            config: shared,
          },
        },
      });
      const canvas = await startStaticServer({
        port: opts.canvasPort,
        sites: {
          'canvas.localhost': {
            root: canvasRoot,
            indexFile: 'canvas.html',
            config: shared,
            siteUrl: internalSiteUrl,
            headers: securityHeaders('canvas', origins),
          },
        },
      });
      closeServers.push(editor.close, canvas.close, localApi.close);
    }
  }

  const ready = {
    editorUrl: opts.backendOnly ? null : editorOrigin,
    canvasUrl: opts.backendOnly ? null : canvasOrigin,
    convexUrl,
    convexSiteUrl,
    localSignInSecret: server ? null : secrets.localSignInSecret,
    version: manifest.version,
    sync: Boolean(opts.sync && !server && !opts.backendOnly),
  };
  state.ready = ready;
  writeState();
  process.stdout.write(`ready ${JSON.stringify(ready)}\n`);
  log(opts.backendOnly ? `Backend ready at ${convexUrl}.` : `Statecraft is running at ${editorOrigin}.`);
  if (server && !opts.backendOnly) {
    watchSetup({ urls, internalConvexUrl, adminKey, version: manifest.version, parallelRuns: Number(parallelRunsUsed) });
  }
}

// Runs the setup check once at start, then again whenever a server admin
// presses "Check again" on the Server setup page. Each result is saved for
// that page.
function watchSetup({ urls, internalConvexUrl, adminKey, version, parallelRuns }) {
  const running = (name) => {
    const c = children.get(name);
    return Boolean(c && c.exitCode === null && c.signalCode === null);
  };
  const check = async (retry) => {
    try {
      const report = await runSelfCheck({
        urls,
        env: process.env,
        log,
        retry,
        version,
        parallelRuns,
        processes: () => ({ worker: running('worker'), relay: running('relay') }),
      });
      await runMutation(internalConvexUrl, adminKey, 'serverSetup:report', { report });
    } catch (err) {
      log(`Setup check failed: ${err?.message ?? err}`);
    }
  };
  let handled = 0;
  let busy = false;
  const poll = async () => {
    if (busy || shuttingDown) return;
    busy = true;
    try {
      const requested = await runQuery(internalConvexUrl, adminKey, 'serverSetup:recheckRequestedAt', {});
      if (requested > handled) {
        handled = requested;
        await check(false);
      }
    } catch {
      // The backend is restarting or busy. Try again on the next tick.
    } finally {
      busy = false;
    }
  };
  // A request left from before this start is answered by the first check.
  busy = true;
  runQuery(internalConvexUrl, adminKey, 'serverSetup:recheckRequestedAt', {})
    .then((t) => {
      handled = t;
    })
    .catch(() => {})
    .then(() => check(true))
    .finally(() => {
      busy = false;
    });
  setInterval(poll, 5000).unref();
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

main().catch((err) => {
  log(`statecraft local: ${err instanceof Error ? err.message : String(err)}`);
  shutdown(1);
});
