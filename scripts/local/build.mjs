#!/usr/bin/env node
// Builds `dist-local/`, everything `stack.mjs` needs to run Statecraft on one
// machine with no source tree, no Convex CLI and no network after the first
// backend download:
//
//   editor/              vite build, with no deployment URL baked in
//   canvas/              vite build of the cross-origin canvas
//   functions/push.json  the Convex deploy, recorded as a push request
//   worker/              services/journey-worker plus the shared files it imports
//   relay/relay.mjs      services/relay, bundled
//   stack.mjs            the launcher, bundled with its dependencies
//   exit-with-parent.mjs preloaded into the worker and relay
//   backend.lock.json    the pinned backend binary and its digests
//   manifest.json        version + functionsHash
//
// Usage: node scripts/local/build.mjs [--out DIR] [--from DIR] [--os OS] [--cpu CPU] [--skip-web] [--skip-worker]
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { issueAdminKey } from './lib/adminKey.mjs';
import { ensureBackendBinary } from './lib/backendBinary.mjs';
import { waitForBackend } from './lib/convexApi.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
function argValue(name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  const val = args[idx + 1];
  if (!val || val.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return val;
}
const outArg = argValue('--out');
const out = path.resolve(outArg ?? path.join(repo, 'dist-local'));
const fromArg = argValue('--from');
const fromBundle = fromArg ? path.resolve(fromArg) : undefined;
const explicitOs = argValue('--os');
const explicitCpu = argValue('--cpu');
const targetOs = explicitOs ?? process.platform;
const targetCpu = explicitCpu ?? process.arch;

function step(msg) {
  process.stderr.write(`\n▸ ${msg}\n`);
}

function run(cmd, cmdArgs, opts = {}) {
  execFileSync(cmd, cmdArgs, { cwd: repo, stdio: 'inherit', ...opts });
}

function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true, dereference: false });
}

// A developer checkout may have deployment URLs, analytics and error-tracking
// keys in `.env.local`. None of them belong in a bundle anyone can
// download, and a local install reads its URLs at runtime instead. Process env
// beats Vite's .env files, so blanking every VITE_ key they name is enough.
function blankViteEnv() {
  const env = { ...process.env };
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    const full = path.join(repo, file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
      const m = line.match(/^\s*(VITE_[A-Z0-9_]+)\s*=/);
      if (m) env[m[1]] = '';
    }
  }
  for (const k of Object.keys(env)) if (k.startsWith('VITE_')) env[k] = '';
  return env;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function buildWeb() {
  const env = blankViteEnv();
  step('Building the design-system bundles the canvas ships with');
  run('npm', ['run', 'build:shadcn-bundle'], { env });
  run('npm', ['run', 'build:canvas-runtime'], { env });
  step('Building the editor');
  run('npx', ['vite', 'build', '--outDir', path.join(out, 'editor'), '--emptyOutDir'], { env });
  step('Building the canvas');
  run('npx', ['vite', 'build', '--config', 'vite.canvas.config.ts', '--outDir', path.join(out, 'canvas'), '--emptyOutDir'], {
    env,
  });
}

// `convex deploy --write-push-request` records the exact request the CLI would
// send, then stops. It has to be recorded against an EMPTY backend: against
// one that already holds the code, the CLI sends only hashes of unchanged
// modules, and replaying that on a fresh install fails with "Failed to
// download source package".
async function buildFunctions() {
  step('Recording the Convex deploy');
  const lock = JSON.parse(fs.readFileSync(path.join(here, 'backend.lock.json'), 'utf8'));
  const cacheBin = path.join(os.homedir(), '.statecraft', 'local', 'bin');
  const exe = await ensureBackendBinary(cacheBin, lock, (m) => process.stderr.write(`${m}\n`));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-functions-'));
  const secret = randomBytes(32).toString('hex');
  const port = await freePort();
  const sitePort = await freePort();
  const backend = spawn(
    exe,
    [
      '--interface', '127.0.0.1',
      '--port', String(port),
      '--site-proxy-port', String(sitePort),
      '--instance-name', 'statecraft-build',
      '--instance-secret', secret,
      '--local-storage', path.join(tmp, 'storage'),
      '--disable-beacon',
      path.join(tmp, 'db.sqlite3'),
    ],
    { cwd: tmp, stdio: 'ignore' },
  );
  try {
    const url = `http://127.0.0.1:${port}`;
    await waitForBackend(url);
    const adminKey = issueAdminKey('statecraft-build', secret);
    fs.mkdirSync(path.join(out, 'functions'), { recursive: true });
    const target = path.join(out, 'functions', 'push');
    // CONVEX_DEPLOYMENT from .env.local would point the CLI at a developer's own
    // deployment. --url/--admin-key must be the only target it sees.
    // Set to empty rather than deleted: the CLI loads .env.local itself, and
    // dotenv only fills keys that are absent.
    const env = { ...process.env, CONVEX_DEPLOYMENT: '' };
    run('npx', ['convex', 'deploy', '--url', url, '--admin-key', adminKey, '-y', '--typecheck', 'disable', '--write-push-request', target], {
      env,
    });
    const file = `${target}.json`;
    const request = JSON.parse(fs.readFileSync(file, 'utf8'));
    // The recorded key belongs to the throwaway backend. The launcher fills in
    // its own.
    request.adminKey = '';
    const body = JSON.stringify(request);
    fs.writeFileSync(file, body);
    return createHash('sha256').update(body).digest('hex');
  } finally {
    backend.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Stage the worker by copying the repo paths `bundle-files.json` lists to the
// same relative paths, so the worker's imports that reach out of its package
// (convex/_generated, scripts/, src/adapters) resolve as they do in the repo.
// scripts/check-worker-image-files.mjs checks the list covers them.
function buildWorker({ os: workerOs = targetOs, cpu: workerCpu = targetCpu } = {}) {
  const crossPlatform = workerOs !== process.platform || workerCpu !== process.arch;
  step(`Staging the agent worker (${workerOs}-${workerCpu})`);
  const listed = JSON.parse(
    fs.readFileSync(path.join(repo, 'services/journey-worker/bundle-files.json'), 'utf8'),
  ).paths;
  const root = path.join(out, 'worker');
  fs.rmSync(root, { recursive: true, force: true });
  for (const rel of listed) {
    const from = path.join(repo, rel);
    const to = path.join(root, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (fs.statSync(from).isDirectory()) copyDir(from, to);
    else fs.copyFileSync(from, to);
  }
  // Install at the bundle root rather than inside the package, with no
  // symlinks: the desktop app copies this tree as a Tauri resource, which
  // does not keep symlinks. Node resolves by walking up, so the worker package and
  // the shared files beside it (convex/_generated, scripts/, src/adapters)
  // all reach worker/node_modules.
  for (const f of ['package.json', 'package-lock.json']) {
    const src = path.join(repo, 'services/journey-worker', f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(root, f));
      fs.copyFileSync(src, path.join(root, 'services/journey-worker', f));
    }
  }
  // Optional deps are kept: they carry the platform binaries (esbuild's, for
  // one). Playwright's own browser is not installed. In Local mode Trace's URL
  // capture uses the Google Chrome installed on the Mac, and the Docker image
  // installs Chromium only when built with WITH_CHROMIUM=1. Pasted HTML works
  // through jsdom either way. PATH drops every node_modules/.bin, because
  // `npm run` puts the repo's own (different) esbuild first and esbuild's
  // install script validates whichever binary it finds.
  // When cross-staging for another OS or CPU, `--os`/`--cpu` select the target
  // optional dependencies and `--ignore-scripts` skips host-arch postinstall
  // checks in esbuild.
  const cleanPath = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter((d) => !d.includes(`${path.sep}node_modules${path.sep}.bin`))
    .join(path.delimiter);
  const npmArgs = ['ci', '--no-audit', '--no-fund'];
  if (explicitOs || explicitCpu || crossPlatform) {
    npmArgs.push(`--os=${workerOs}`, `--cpu=${workerCpu}`);
  }
  if (crossPlatform) {
    npmArgs.push('--ignore-scripts');
  }
  run('npm', npmArgs, {
    cwd: root,
    env: { ...process.env, PATH: cleanPath, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' },
  });
  const expectedEsbuild = path.join(root, 'node_modules', '@esbuild', `${workerOs}-${workerCpu}`);
  if (!fs.existsSync(expectedEsbuild)) {
    throw new Error(`Expected target esbuild package missing after npm ci: ${expectedEsbuild}`);
  }
  // npm's `.bin` folders are the only symlinks left, and nothing uses them:
  // the launcher starts the worker with `node --import tsx`, which resolves
  // the package, not the shim. Also ensure native `@esbuild/*/bin/esbuild`
  // binaries carry executable permissions when `--ignore-scripts` is used.
  const finalizeModules = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === '.bin') {
        fs.rmSync(full, { recursive: true, force: true });
      } else if (workerOs !== 'win32' && path.basename(dir) === '@esbuild') {
        const bin = path.join(full, 'bin', 'esbuild');
        if (fs.existsSync(bin)) fs.chmodSync(bin, 0o755);
      } else if (entry.name === 'node_modules' || full.includes(`${path.sep}node_modules${path.sep}`)) {
        finalizeModules(full);
      }
    }
  };
  finalizeModules(path.join(root, 'node_modules'));
}

async function buildRelay() {
  step('Bundling the folder relay');
  await esbuild({
    entryPoints: [path.join(repo, 'services/relay/src/index.ts')],
    outfile: path.join(out, 'relay', 'relay.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // ws loads these native speed-ups if present and works without them.
    external: ['bufferutil', 'utf-8-validate'],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'warning',
  });
}

async function buildLauncher() {
  step('Bundling the launcher');
  await esbuild({
    entryPoints: [path.join(here, 'stack.mjs')],
    outfile: path.join(out, 'stack.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    logLevel: 'warning',
  });
  fs.copyFileSync(path.join(here, 'backend.lock.json'), path.join(out, 'backend.lock.json'));
  fs.copyFileSync(path.join(here, 'exit-with-parent.mjs'), path.join(out, 'exit-with-parent.mjs'));
}

function version() {
  // The Docker build has no .git, so it passes its version in.
  if (process.env.STATECRAFT_VERSION) return process.env.STATECRAFT_VERSION;
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo }).toString().trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString().trim() ? '-dirty' : '';
    return `${sha}${dirty}`;
  } catch {
    return 'unknown';
  }
}

function copySharedFromBundle(baseDir) {
  if (baseDir === out) {
    throw new Error('--from and --out must point to different directories');
  }
  if (!fs.existsSync(path.join(baseDir, 'stack.mjs')) || !fs.existsSync(path.join(baseDir, 'manifest.json'))) {
    throw new Error(`--from ${baseDir} is not a built local bundle (missing stack.mjs or manifest.json)`);
  }
  step(`Copying platform-independent bundle assets from ${baseDir}`);
  for (const dir of ['editor', 'canvas', 'functions', 'relay']) {
    const src = path.join(baseDir, dir);
    const dst = path.join(out, dir);
    fs.rmSync(dst, { recursive: true, force: true });
    if (fs.existsSync(src)) copyDir(src, dst);
  }
  for (const file of ['stack.mjs', 'backend.lock.json', 'exit-with-parent.mjs', 'manifest.json']) {
    fs.copyFileSync(path.join(baseDir, file), path.join(out, file));
  }
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  if (fromBundle) {
    copySharedFromBundle(fromBundle);
    if (!flag('--skip-worker')) buildWorker();
    step(`Done: ${out}`);
    return;
  }
  if (!flag('--skip-web')) await buildWeb();
  const functionsHash = await buildFunctions();
  if (!flag('--skip-worker')) buildWorker();
  await buildRelay();
  await buildLauncher();
  fs.writeFileSync(
    path.join(out, 'manifest.json'),
    JSON.stringify({ version: version(), functionsHash, builtAt: new Date().toISOString() }, null, 2),
  );
  step(`Done: ${out}`);
}

main().catch((err) => {
  process.stderr.write(`\nbuild:local failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
