#!/usr/bin/env node
// Builds `dist-local/`, everything `stack.mjs` needs to run Statecraft on one
// machine or a team server with no source tree and no external database download:
//
//   editor/              vite build, with no deployment URL baked in
//   canvas/              vite build of the cross-origin canvas
//   backend/backend.mjs  the MIT Statecraft SQLite + HTTP/WS backend, bundled
//   worker/              services/journey-worker plus the shared files it imports
//   relay/relay.mjs      services/relay, bundled
//   stack.mjs            the launcher, bundled with its dependencies
//   exit-with-parent.mjs preloaded into the worker and relay
//   manifest.json        version + functionsHash
//
// Usage: node scripts/local/build.mjs [--out DIR] [--from DIR] [--os OS] [--cpu CPU] [--skip-web] [--skip-worker]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';
import { generateBackendBindings } from '../../server/runtime/codegen.mjs';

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
  const isWinShim = process.platform === 'win32' && (cmd === 'npm' || cmd === 'npx');
  execFileSync(cmd, cmdArgs, { cwd: repo, stdio: 'inherit', ...(isWinShim ? { shell: true } : {}), ...opts });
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

async function buildBackend() {
  step('Generating backend bindings and bundling the MIT SQLite runtime');
  generateBackendBindings(repo);
  const outfile = path.join(out, 'backend', 'backend.mjs');
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  await esbuild({
    entryPoints: [path.join(repo, 'server/entry.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: ['node:sqlite', 'bufferutil', 'utf-8-validate'],
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); if (typeof process !== 'undefined' && process.versions?.node) { Object.defineProperty(globalThis, 'localStorage', { value: undefined, configurable: true, writable: true }); }",
    },
    logLevel: 'warning',
  });
  const body = fs.readFileSync(outfile);
  return createHash('sha256').update(body).digest('hex');
}

// Stage the worker by copying the repo paths `bundle-files.json` lists to the
// same relative paths, so the worker's imports that reach out of its package
// (backend/_generated, server/runtime, scripts/, src/adapters) resolve as they
// do in the repo. scripts/check-worker-image-files.mjs checks the list covers them.
async function buildWorker({ os: workerOs = targetOs, cpu: workerCpu = targetCpu } = {}) {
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
    if (fs.statSync(from).isDirectory()) {
      fs.cpSync(from, to, {
        recursive: true,
        dereference: false,
        filter: (src) => {
          const base = path.basename(src);
          return base !== '__tests__' && !base.includes('.test.') && base !== '__loc_check.ts';
        },
      });
    } else {
      fs.copyFileSync(from, to);
    }
  }
  // Pre-bundle child-process entrypoints so `buildTasks/index.ts` and
  // `buildHost/runnerServer.ts` can spawn plain `node` without `tsx` (avoiding
  // per-spawn esbuild IPC inside restricted `build-<uid>` accounts).
  const workerDist = path.join(root, 'services/journey-worker/dist');
  fs.mkdirSync(workerDist, { recursive: true });
  await Promise.all([
    esbuild({
      entryPoints: [path.join(repo, 'services/journey-worker/src/buildTasks/child.ts')],
      outfile: path.join(workerDist, 'buildTasks-child.mjs'),
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'warning',
    }),
    esbuild({
      entryPoints: [path.join(repo, 'services/journey-worker/src/buildHost/treeHelper.ts')],
      outfile: path.join(workerDist, 'treeHelper.mjs'),
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'warning',
    }),
  ]);
  // Install at the bundle root rather than inside the package, with no
  // symlinks: the desktop app copies this tree as a Tauri resource, which
  // does not keep symlinks. Node resolves by walking up, so the worker package and
  // the shared files beside it all reach worker/node_modules.
  for (const f of ['package.json', 'package-lock.json']) {
    const src = path.join(repo, 'services/journey-worker', f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(root, f));
      fs.copyFileSync(src, path.join(root, 'services/journey-worker', f));
    }
  }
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
  // npm may nest esbuild under the package that needs it (for example
  // node_modules/tsx/node_modules/@esbuild), so search every node_modules level.
  const esbuildTarget = `${workerOs}-${workerCpu}`;
  const findEsbuild = (dir) => {
    const candidate = path.join(dir, '@esbuild', esbuildTarget);
    if (fs.existsSync(candidate)) return candidate;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.bin') continue;
      const pkgDirs = entry.name.startsWith('@')
        ? fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true })
            .filter((e) => e.isDirectory())
            .map((e) => path.join(dir, entry.name, e.name))
        : [path.join(dir, entry.name)];
      for (const pkgDir of pkgDirs) {
        const nested = path.join(pkgDir, 'node_modules');
        if (fs.existsSync(nested)) {
          const found = findEsbuild(nested);
          if (found) return found;
        }
      }
    }
    return null;
  };
  if (!findEsbuild(path.join(root, 'node_modules'))) {
    throw new Error(
      `Expected target esbuild package @esbuild/${esbuildTarget} missing under ${path.join(root, 'node_modules')} after npm ci`,
    );
  }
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
    external: ['node:sqlite'],
    logLevel: 'warning',
  });
  fs.copyFileSync(path.join(here, 'exit-with-parent.mjs'), path.join(out, 'exit-with-parent.mjs'));
}

function version() {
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
  for (const dir of ['editor', 'canvas', 'backend', 'relay']) {
    const src = path.join(baseDir, dir);
    const dst = path.join(out, dir);
    fs.rmSync(dst, { recursive: true, force: true });
    if (fs.existsSync(src)) copyDir(src, dst);
  }
  for (const file of ['stack.mjs', 'exit-with-parent.mjs', 'manifest.json']) {
    fs.copyFileSync(path.join(baseDir, file), path.join(out, file));
  }
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  if (fromBundle) {
    copySharedFromBundle(fromBundle);
    if (!flag('--skip-worker')) await buildWorker();
    step(`Done: ${out}`);
    return;
  }
  const functionsHash = await buildBackend();
  if (!flag('--skip-web')) await buildWeb();
  if (!flag('--skip-worker')) await buildWorker();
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
