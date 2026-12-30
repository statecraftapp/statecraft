#!/usr/bin/env node
// The launcher behind `statecraft local start`, the desktop app,
// `npm run local`, and the Docker image.
//
// Starts and supervises the whole product:
//
//   backend                the embedded MIT Node + node:sqlite backend (WAL + files on disk)
//   worker                 services/journey-worker, polling/subscribing for agent runs
//   relay                  services/relay, for folder imports (team server
//                          only; on one machine the worker reads the folder)
//   editor + canvas        the prebuilt web app
//   sync (--sync)          `statecraft sync --local`, folder sync into
//                          ~/Statecraft; one machine only
//
// Output contract for the processes that wrap this one (the Rust CLI and the
// desktop app): human-readable progress lines on stderr, and exactly one line
// on stdout once everything is up:
//
//   ready {"editorUrl":…,"canvasUrl":…,"backendUrl":…,"backendSiteUrl":…,"localSignInSecret":…}
//
// SIGINT / SIGTERM stops every child and exits 0.
import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultDataDir, layout, workerDirEnv, workerDirs } from './lib/paths.mjs';
import { securityHeaders } from './lib/csp.mjs';
import { createLocalApi } from './lib/localApi.mjs';
import { baseEnv, localUserEnv } from './lib/childEnv.mjs';
import { runSelfCheck } from './lib/selfCheck.mjs';
import { installFunctions } from './lib/deployedFunctions.mjs';
import {
  createServerCanvasRoute,
  createServerEditorRoute,
  resolveServerUrls,
  startRouter,
  startStaticServer,
} from './lib/server.mjs';

const MIN_NODE_MAJOR = 22;

const OPERATOR_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'LLM_PROVIDER',
  'LLM_MODEL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'LLM_MAX_TOKENS',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GEMINI_BASE_URL',
  'GEMINI_MODEL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_BASE_URL',
  'OPENROUTER_MODEL',
  'OLLAMA_BASE_URL',
  'OLLAMA_MODEL',
  'OLLAMA_API_KEY',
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
  'STATECRAFT_EXTERNAL_BUILD_RUNNER',
  'STATECRAFT_BUILD_MAX_MEMORY_MB',
  'STATECRAFT_BUILD_MAX_CPU_SECONDS',
  'STATECRAFT_BUILD_MAX_FILE_MB',
  'STATECRAFT_BUILD_MAX_PROCS',
  'STATECRAFT_IMAGE_UPLOADS_PER_HOUR',
  'STATECRAFT_IMAGE_UPLOADS_PER_DAY',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_HOUR',
  'STATECRAFT_COMMENT_NOTIFICATIONS_PER_DAY',
  'STATECRAFT_BUNDLE_JS_MAX_MB',
  'STATECRAFT_BUNDLE_CSS_MAX_MB',
  'STATECRAFT_BUNDLE_TOTAL_MAX_MB',
];

const WORKER_OPERATOR_ENV = [
  'GITLAB_URL',
  'GITHUB_URL',
  'GITHUB_API_URL',
];

function generatedSecrets() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trimEnd().replace(/\n/g, ' ');
  const jwk = publicKey.export({ format: 'jwk' });
  return {
    instanceSecret: randomBytes(32).toString('hex'),
    jwtPrivateKey: pem,
    jwks: JSON.stringify({ keys: [{ use: 'sig', alg: 'RS256', ...jwk }] }),
    localSignInSecret: randomBytes(32).toString('base64url'),
    agentKeyEncSecret: randomBytes(32).toString('base64url'),
    relayVerifySecret: randomBytes(32).toString('base64url'),
    devServerAccessSecret: randomBytes(32).toString('base64url'),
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

function loadOrCreateSecrets(file) {
  const existing = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const neededKeys = [
    'instanceSecret',
    'jwtPrivateKey',
    'jwks',
    'localSignInSecret',
    'agentKeyEncSecret',
    'relayVerifySecret',
    'devServerAccessSecret',
    'githubTokenKey',
  ];
  const missing = neededKeys.filter((k) => existing[k] === undefined);
  if (missing.length === 0) return existing;
  const fresh = generatedSecrets();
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
  if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const children = new Map();
let shuttingDown = false;

let stateFile = null;
const state = { pid: process.pid, startedAt: Date.now(), children: {} };

function writeState() {
  if (!stateFile || shuttingDown) return;
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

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

let mirrorChildLogs = false;

function mirror(name, stream, out) {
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
    for (const line of lines) process.stderr.write(`[${name}] ${line}\n`);
  });
}

function workerIdentity() {
  const uid = Number(process.env.STATECRAFT_WORKER_UID);
  const gid = Number(process.env.STATECRAFT_WORKER_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return {};
  return { uid, gid, home: process.env.STATECRAFT_WORKER_HOME };
}

function shareWorkerDirsWithWorker(p) {
  const worker = workerIdentity();
  if (worker.uid === undefined) return;
  process.umask(0o077);
  const own = new Set(workerDirs(p));
  for (const name of fs.readdirSync(p.dataDir)) {
    const file = path.join(p.dataDir, name);
    if (own.has(file)) continue;
    const stat = fs.lstatSync(file);
    if (!stat.isSymbolicLink()) fs.chmodSync(file, stat.mode & 0o700);
  }
  fs.rmSync(p.tmp, { recursive: true, force: true });
  fs.mkdirSync(p.tmp);
  own.add(p.tmp);
  for (const dir of own) {
    fs.chownSync(dir, worker.uid, worker.gid);
    fs.chmodSync(dir, 0o700);
  }
  fs.chmodSync(p.dataDir, 0o711);
}

/**
 * The accounts repository code runs as, one for each workspace, as
 * `20000-21999`. Null when the server runs without separate accounts.
 */
function buildAccounts() {
  return process.env.STATECRAFT_BUILD_UIDS?.trim() || null;
}

/**
 * A team server runs code from repositories its users choose, so it starts
 * only when the worker, the relay and builds each have accounts of their own.
 * The Docker image sets them.
 */
function checkAccounts() {
  const problems = [];
  const worker = workerIdentity().uid;
  const relay = relayIdentity().uid;
  if (process.getuid?.() !== 0) problems.push('The server must start as root, which starts each part as its own account.');
  if (!(worker > 0)) problems.push('Set STATECRAFT_WORKER_UID and STATECRAFT_WORKER_GID.');
  if (!(relay > 0)) problems.push('Set STATECRAFT_RELAY_UID and STATECRAFT_RELAY_GID.');
  if (worker > 0 && worker === relay) problems.push('The worker and the relay must have different accounts.');
  const range = /^(\d+)-(\d+)$/.exec(buildAccounts() ?? '');
  const [first, last] = range ? [Number(range[1]), Number(range[2])] : [0, 0];
  if (first < 1000 || last < first) {
    problems.push('Set STATECRAFT_BUILD_UIDS to a range of unused accounts, such as 20000-21999.');
  } else if ([worker, relay].some((uid) => uid >= first && uid <= last)) {
    problems.push('STATECRAFT_BUILD_UIDS must not include the accounts of the worker or the relay.');
  }
  if (problems.length === 0) return true;
  if (process.env.STATECRAFT_ALLOW_SHARED_ACCOUNT?.trim() === 'true') {
    log(`Code from repositories can read this server's secrets. ${problems.join(' ')}`);
    return false;
  }
  fail(
    `Builds run code from repositories, so a team server needs separate accounts. ${problems.join(' ')} ` +
      'To run without them, set STATECRAFT_ALLOW_SHARED_ACCOUNT=true. Code from any repository can then read the server\'s secrets.',
  );
}

/** Make the build runner's folder, and one for its socket that only the worker can open. */
function shareBuildDirs(p) {
  fs.mkdirSync(p.build, { recursive: true });
  fs.chmodSync(p.build, 0o711);
  fs.mkdirSync(p.buildSocketDir, { recursive: true });
  fs.chownSync(p.buildSocketDir, 0, workerIdentity().gid);
  fs.chmodSync(p.buildSocketDir, 0o750);
}

const PING_EVERY_MS = 30_000;
const PING_TIMEOUT_MS = 10_000;

/** Ask the build runner to answer. See `services/journey-worker/src/buildHost/protocol.ts`. */
function buildRunnerAnswers(socketPath) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify({ op: 'ping' }));
    const header = Buffer.alloc(5);
    header.writeUInt32BE(body.length, 1);
    const socket = net.connect(socketPath);
    const finish = (ok) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PING_TIMEOUT_MS);
    socket.on('error', () => finish(false));
    socket.on('close', () => finish(false));
    socket.on('connect', () => socket.write(Buffer.concat([header, body])));
    socket.on('data', () => finish(true));
  });
}

/** Restart the build runner when it stops answering. */
function watchBuildRunner(socketPath) {
  let missed = 0;
  let checking = false;
  setInterval(async () => {
    if (checking || shuttingDown) return;
    checking = true;
    missed = (await buildRunnerAnswers(socketPath)) ? 0 : missed + 1;
    checking = false;
    if (missed < 3) return;
    missed = 0;
    log('The build runner is not answering. Restarting it.');
    children.get('build')?.kill('SIGKILL');
  }, PING_EVERY_MS).unref();
}

function relayIdentity() {
  const uid = Number(process.env.STATECRAFT_RELAY_UID);
  const gid = Number(process.env.STATECRAFT_RELAY_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return {};
  return { uid, gid, home: '/nonexistent' };
}

function startChild(name, command, args, { cwd, env, logsDir, restart, identity = {}, match, secret }) {
  let attempts = 0;
  const run = () => {
    if (shuttingDown) return;
    const out = openLog(logsDir, name);
    const child = spawn(command, args, {
      cwd,
      windowsHide: true,
      env: { ...baseEnv(), ...(identity.home ? { HOME: identity.home } : {}), ...env },
      ...(identity.uid !== undefined ? { uid: identity.uid, gid: identity.gid } : {}),
      stdio: [
        'ignore',
        ...(mirrorChildLogs ? ['pipe', 'pipe'] : [out.fd, out.fd]),
        ...(secret !== undefined ? ['pipe'] : []),
      ],
    });
    if (secret !== undefined) {
      // The child may stop before it reads.
      child.stdio[3]?.on('error', () => {});
      child.stdio[3]?.end(secret);
    }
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
    child.on('error', (err) => {
      if (child.pid === undefined) onGone(err.message);
      else log(`${name}: ${err.message}`);
    });
    child.on('spawn', () => {
      setTimeout(() => {
        if (children.get(name) === child && child.exitCode === null) attempts = 0;
      }, 60_000);
    });
  };
  run();
}

const closeServers = [];

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  // A start that finds this file while the children stop waits for this
  // process to end, rather than reporting a stack that is about to go.
  if (stateFile) {
    state.stopping = true;
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  }
  await Promise.all(closeServers.map((close) => close().catch(() => {})));
  const exits = [...children.values()]
    .filter((c) => c.pid !== undefined && c.exitCode === null && c.signalCode === null)
    .map(
      (c) =>
        new Promise((resolve) => {
          const kill = setTimeout(() => {
            if (process.platform === 'win32' && c.pid) {
              try {
                execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], {
                  stdio: 'ignore',
                  windowsHide: true,
                });
              } catch {
                c.kill('SIGKILL');
              }
            } else {
              c.kill('SIGKILL');
            }
          }, 10_000);
          c.once('exit', () => {
            clearTimeout(kill);
            resolve();
          });
          if (process.platform === 'win32' && c.pid) {
            try {
              execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
              });
            } catch {
              c.kill('SIGTERM');
            }
          } else {
            c.kill('SIGTERM');
          }
        }),
    );
  await Promise.all(exits);
  if (stateFile) fs.rmSync(stateFile, { force: true });
  process.exit(code);
}

function commandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    if (process.platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() || null;
    }
    if (process.platform === 'win32') {
      const ps = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf8', windowsHide: true },
      ).trim();
      return ps || null;
    }
    return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim() || null;
  } catch {
    return null;
  }
}

function leftovers(recorded) {
  return Object.entries(recorded ?? {}).filter(
    ([, c]) => typeof c?.match === 'string' && c.match && commandLine(c.pid)?.includes(c.match),
  );
}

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

function defaultParallelRuns() {
  const gb = memoryLimitBytes() / 2 ** 30;
  return Math.max(1, Math.min(4, Math.floor(gb / 2)));
}

function applyBackendEnv(vars) {
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < MIN_NODE_MAJOR || (major === 22 && minor < 13)) {
    fail(`Statecraft needs Node 22.13 or later (for built-in node:sqlite). This is Node ${process.versions.node}.`);
  }

  if (opts.exitWithParent) {
    const parent = process.ppid;
    const parentExited = () => {
      if (process.platform !== 'win32') return process.ppid !== parent;
      if (!parent) return false;
      try {
        process.kill(parent, 0);
        return false;
      } catch (err) {
        return err?.code === 'ESRCH';
      }
    };
    setInterval(() => {
      if (parentExited()) {
        log('The app that started Statecraft has closed. Stopping.');
        shutdown(0);
      }
    }, 2000).unref();
  }

  const bundle = resolveBundle(opts.bundle);
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, 'manifest.json'), 'utf8'));
  const p = layout(opts.dataDir);
  fs.mkdirSync(p.backendDir, { recursive: true });
  if (process.platform !== 'win32') fs.chmodSync(p.dataDir, 0o700);
  for (const dir of workerDirs(p)) fs.mkdirSync(dir, { recursive: true });
  const build = opts.server && checkAccounts();
  if (opts.server) shareWorkerDirsWithWorker(p);
  if (build) shareBuildDirs(p);

  if (fs.existsSync(p.state)) {
    let prev = {};
    try {
      prev = JSON.parse(fs.readFileSync(p.state, 'utf8'));
    } catch {
      // A torn write. Treat it as stale.
    }
    const prevRunning = () => commandLine(prev.pid)?.includes('stack.mjs');
    if (prev.pid !== process.pid && prev.stopping && prevRunning()) {
      log('Waiting for Statecraft to finish stopping.');
      const deadline = Date.now() + 30_000;
      while (prevRunning() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
      if (prevRunning()) fail(`Statecraft is still stopping (process ${prev.pid}). Try again in a minute.`);
    }
    if (prev.pid !== process.pid && prevRunning()) {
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

  const backendPort = opts.backendPort ?? (server ? 3210 : 3290);
  const relayPort = backendPort + 1;
  const internalBackendUrl = `http://127.0.0.1:${backendPort}`;
  const internalSiteUrl = internalBackendUrl;
  const internalRelayUrl = `ws://127.0.0.1:${relayPort}`;

  const backendUrl = server ? urls.editor : internalBackendUrl;
  const backendSiteUrl = server ? urls.editor : internalSiteUrl;
  const editorOrigin = server ? urls.editor : `http://editor.localhost:${opts.editorPort}`;
  const canvasOrigin = server ? urls.canvas : `http://canvas.localhost:${opts.canvasPort}`;
  const playOrigin = server ? urls.canvas : `http://play.localhost:${opts.editorPort}`;
  const publicRelayUrl = server ? `${urls.editor.replace(/^http/, 'ws')}/relay` : internalRelayUrl;

  const secrets = loadOrCreateSecrets(p.secrets);

  // 1. Configure backend environment variables BEFORE importing `backend.mjs`,
  // so module-level config checks (e.g. `emailConfigured()` in `backend/auth.ts`)
  // read the active operator settings.
  const operatorEnv = server
    ? Object.fromEntries(OPERATOR_ENV.map((k) => [k, process.env[k]?.trim() || null]))
    : {};
  const blockPrivateHosts = process.env.STATECRAFT_BLOCK_PRIVATE_HOSTS?.trim() === 'true';
  const allowPrivateHosts = blockPrivateHosts
    ? false
    : server
      ? process.env.STATECRAFT_ALLOW_PRIVATE_HOSTS?.trim() === 'true'
      : true;

  applyBackendEnv({
    LOCAL_SINGLE_USER: server ? null : '1',
    LOCAL_SIGNIN_SECRET: server ? null : secrets.localSignInSecret,
    STATECRAFT_HAS_V1_DATA: fs.existsSync(p.sqliteV1) ? '1' : null,
    JWT_PRIVATE_KEY: secrets.jwtPrivateKey,
    JWKS: secrets.jwks,
    SITE_URL: editorOrigin,
    APP_URL: editorOrigin,
    BACKEND_SITE_URL: backendSiteUrl,
    DS_ASSET_BASE_URL: canvasOrigin,
    AGENT_KEY_ENC_SECRET: secrets.agentKeyEncSecret,
    JOURNEY_GH_TOKEN_KEY: secrets.githubTokenKey,
    FOLDER_RELAY_URL: server ? publicRelayUrl : null,
    FOLDER_RELAY_VERIFY_SECRET: secrets.relayVerifySecret,
    DEV_SERVER_ACCESS_SECRET: server ? secrets.devServerAccessSecret : null,
    ...operatorEnv,
  });

  // 2. Start embedded MIT SQLite + HTTP/WS backend on loopback.
  log('Starting the database.');
  const backendModuleUrl = pathToFileURL(path.join(bundle, 'backend', 'backend.mjs')).href;
  const { startBackendServer } = await import(backendModuleUrl);
  const backend = await startBackendServer({
    dbPath: p.sqlite,
    storageDir: p.storage,
    port: backendPort,
    host: '127.0.0.1',
    adminSecret: secrets.instanceSecret,
    backendOrigin: backendUrl,
    version: manifest.version,
    log,
  });
  closeServers.push(() => backend.close());

  // 3. Post-upgrade cleanup when bundle functionsHash changes.
  await installFunctions({
    deployedFile: path.join(p.dataDir, 'deployed.json'),
    functionsHash: manifest.functionsHash,
    version: manifest.version,
    push: async () => {},
    cleanBuildText: () => backend.runMutation('designSystems:_cleanStoredBuildText', {}),
    log,
  });

  await backend.runMutation('upgradeNotice:send', {}).catch((err) =>
    log(`Could not check for version 1 data: ${err?.message ?? err}`),
  );

  if (server) {
    await backend.runMutation('passwordAccounts:exemptAllWhileEmailOff', {}).catch((err) =>
      log(`Could not update password accounts: ${err?.message ?? err}`),
    );
  }

  // 4. Mint a fresh service token for the worker, revoking the previous one.
  if (!opts.backendOnly) {
    if (secrets.serviceTokenId) {
      await backend.runMutation('serviceTokens:revoke', { tokenId: secrets.serviceTokenId }).catch(
        () => {},
      );
    }
    const minted = await backend.runMutation('serviceTokens:mint', {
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
    const exitWithParent = path.join(bundle, 'exit-with-parent.mjs');
    const exitWithParentImport = pathToFileURL(exitWithParent).href;
    const relayScript = path.join(bundle, 'relay', 'relay.mjs');
    if (server) {
      startChild('relay', process.execPath, ['--import', exitWithParentImport, relayScript], {
        cwd: path.join(bundle, 'relay'),
        env: {
          PORT: String(relayPort),
          HOST: '127.0.0.1',
          BACKEND_SITE_URL: internalSiteUrl,
          FOLDER_RELAY_VERIFY_SECRET: secrets.relayVerifySecret,
        },
        logsDir: p.logs,
        restart: true,
        identity: relayIdentity(),
        match: relayScript,
      });
    }
    const workerDir = path.join(bundle, 'worker', 'services', 'journey-worker');
    const externalBuildRunner =
      process.env.STATECRAFT_EXTERNAL_BUILD_RUNNER === '1' ||
      process.env.STATECRAFT_EXTERNAL_BUILD_RUNNER === 'true';
    const buildSocket =
      externalBuildRunner && process.env.STATECRAFT_BUILD_SOCKET?.trim()
        ? process.env.STATECRAFT_BUILD_SOCKET.trim()
        : path.join(p.buildSocketDir, 'runner.sock');
    if (build && !externalBuildRunner) {
      const buildLimitEnv = {};
      for (const k of [
        'STATECRAFT_BUILD_MAX_MEMORY_MB',
        'STATECRAFT_BUILD_MAX_CPU_SECONDS',
        'STATECRAFT_BUILD_MAX_FILE_MB',
        'STATECRAFT_BUILD_MAX_PROCS',
      ]) {
        if (process.env[k]?.trim()) buildLimitEnv[k] = process.env[k].trim();
      }
      startChild('build', process.execPath, ['--import', exitWithParentImport, '--import', 'tsx', 'src/buildHost/main.ts'], {
        cwd: workerDir,
        env: {
          STATECRAFT_BUILD_SOCKET: buildSocket,
          STATECRAFT_BUILD_SOCKET_GID: String(workerIdentity().gid),
          STATECRAFT_BUILD_DIR: p.build,
          STATECRAFT_BUILD_UIDS: buildAccounts(),
          ...buildLimitEnv,
          NODE_ENV: 'production',
        },
        logsDir: p.logs,
        restart: true,
        // Root, because only root can start a build as another account.
        match: `${exitWithParentImport} --import tsx src/buildHost/main.ts`,
      });
      watchBuildRunner(buildSocket);
    }
    startChild('worker', process.execPath, ['--import', exitWithParentImport, '--import', 'tsx', 'src/boot.ts'], {
      cwd: workerDir,
      env: {
        BACKEND_URL: internalBackendUrl,
        STATECRAFT_SERVICE_TOKEN_FD: '3',
        MAX_PARALLEL_RUNS: parallelRuns,
        WORKER_NAME: server ? 'server' : 'local',
        ...(server ? { FOLDER_RELAY_URL: internalRelayUrl } : {}),
        STATECRAFT_APP_URL: editorOrigin,
        STATECRAFT_BIN: process.env.STATECRAFT_BIN ?? 'statecraft',
        ...workerDirEnv(p),
        ...(build ? { STATECRAFT_BUILD_SOCKET: buildSocket } : {}),
        ...(server && workerIdentity().uid !== undefined ? { TMPDIR: p.tmp } : {}),
        NODE_ENV: 'production',
        ...(server ? { STATECRAFT_DEV_SERVER_PROXY: '1' } : {}),
        ...(allowPrivateHosts ? { STATECRAFT_ALLOW_PRIVATE_HOSTS: 'true' } : {}),
        ...(blockPrivateHosts ? { STATECRAFT_BLOCK_PRIVATE_HOSTS: 'true' } : {}),
        ...(process.env.LLM_MAX_TOKENS?.trim()
          ? { LLM_MAX_TOKENS: process.env.LLM_MAX_TOKENS.trim() }
          : {}),
        ...(server
          ? Object.fromEntries(
              WORKER_OPERATOR_ENV.filter((k) => process.env[k]?.trim()).map((k) => [k, process.env[k].trim()]),
            )
          : {}),
        ...(server
          ? {}
          : {
              LOCAL_SINGLE_USER: '1',
              ...localUserEnv({ server }),
            }),
      },
      logsDir: p.logs,
      restart: true,
      secret: minted.token,
      identity: server ? workerIdentity() : {},
      match: `${exitWithParentImport} --import tsx src/boot.ts`,
    });

    // 6. Folder sync, on one machine only.
    if (opts.sync && !server) {
      startChild('sync', process.env.STATECRAFT_BIN ?? 'statecraft', ['sync', '--local', '--exit-with-parent'], {
        cwd: p.dataDir,
        env: {
          STATECRAFT_LOCAL_SIGNIN_SECRET: secrets.localSignInSecret,
          STATECRAFT_BACKEND_URL: internalBackendUrl,
        },
        logsDir: p.logs,
        restart: true,
        match: 'sync --local --exit-with-parent',
      });
    }

    // 7. Editor, play viewer and canvas.
    const origins = { backendUrl, backendSiteUrl, editorOrigin, canvasOrigin, playOrigin, localMode: !server };
    const shared = { backendUrl, backendSiteUrl, editorOrigin, canvasOrigin, playOrigin, localMode: !server, version: manifest.version };
    const editorRoot = path.join(bundle, 'editor');
    const canvasRoot = path.join(bundle, 'canvas');
    if (server) {
      const editorUrl = new URL(urls.editor);
      const canvasUrl = new URL(urls.canvas);
      const routeKey =
        editorUrl.hostname.toLowerCase() === canvasUrl.hostname.toLowerCase()
          ? (u) => u.host
          : (u) => u.hostname;
      const front = await startRouter({
        port: Number(process.env.PORT || 8080),
        address: process.env.HOST || undefined,
        expectedOrigins: [urls.editor, urls.canvas],
        deepHealth: async () => {
          const running = (name) => {
            const c = children.get(name);
            return Boolean(c && c.exitCode === null && c.signalCode === null);
          };
          let backendOk = false;
          try {
            backendOk = (await fetch(`${internalBackendUrl}/version`, { signal: AbortSignal.timeout(5000) })).ok;
          } catch {
            // Not answering.
          }
          return {
            backend: backendOk,
            worker: running('worker'),
            relay: running('relay'),
            ...(build
              ? {
                  build:
                    (externalBuildRunner || running('build')) &&
                    (await buildRunnerAnswers(buildSocket)),
                }
              : {}),
          };
        },
        routes: {
          [routeKey(editorUrl)]: createServerEditorRoute({
            editorRoot,
            config: shared,
            headers: securityHeaders('editor', origins),
            backendUrl: internalBackendUrl,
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
      const localApi = createLocalApi({
        editorOrigin,
        signInSecret: secrets.localSignInSecret,
        backendUrl: internalBackendUrl,
        bin: process.env.STATECRAFT_BIN ?? 'statecraft',
        env: { ...baseEnv(), ...localUserEnv({ server }) },
        logsDir: p.logs,
        cacheDir: p.cache,
        log,
      });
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
    backendUrl,
    backendSiteUrl,
    localSignInSecret: server ? null : secrets.localSignInSecret,
    version: manifest.version,
    sync: Boolean(opts.sync && !server && !opts.backendOnly),
  };
  state.ready = ready;
  writeState();
  process.stdout.write(`ready ${JSON.stringify(ready)}\n`);
  log(opts.backendOnly ? `Backend ready at ${backendUrl}.` : `Statecraft is running at ${editorOrigin}.`);
  if (server && !opts.backendOnly) {
    watchSetup({ urls, backend, version: manifest.version, parallelRuns: Number(parallelRunsUsed) });
  }
}

function watchSetup({ urls, backend, version, parallelRuns }) {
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
      await backend.runMutation('serverSetup:report', { report });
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
      const requested = await backend.runQuery('serverSetup:recheckRequestedAt', {});
      if (requested > handled) {
        handled = requested;
        await check(false);
      }
    } catch {
      // Try again on the next tick.
    } finally {
      busy = false;
    }
  };
  busy = true;
  backend
    .runQuery('serverSetup:recheckRequestedAt', {})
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
