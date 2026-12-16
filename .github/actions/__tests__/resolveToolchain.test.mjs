// Tests for the toolchain step of the publish and pr-review actions. The
// step runs `scripts/resolve-toolchain.sh`, which runs `read-toolchain.cjs`.
// Each action keeps its own copy of both files, so the tests run each copy.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const actions = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COPIES = ['publish', 'pr-review'];

function repo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-toolchain-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

function resolve(action, dir, env = {}) {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-gh-out-'));
  const output = path.join(outDir, 'github-output');
  try {
    fs.writeFileSync(output, '');
    const res = spawnSync('bash', [path.join(actions, action, 'scripts', 'resolve-toolchain.sh')], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        STATECRAFT_REPO_ROOT: dir,
        GITHUB_OUTPUT: output,
        ...env,
      },
    });
    const outputs = Object.fromEntries(
      fs
        .readFileSync(output, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs };
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

const MANIFEST = 'build:\n  entry: src/index.ts\n  framework: react\n';

test('each action has the same copy of the toolchain and CLI install scripts', () => {
  for (const file of ['resolve-toolchain.sh', 'read-toolchain.cjs', 'install-cli.sh']) {
    const [a, b] = COPIES.map((c) => fs.readFileSync(path.join(actions, c, 'scripts', file), 'utf8'));
    assert.equal(a, b, `${file} differs between the actions`);
  }
});

for (const action of COPIES) {
  test(`${action}: Node and package manager come from statecraft.yaml`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': `${MANIFEST}node:\n  manager: fnm # on laptops\n  version: "22.12.0"\ninstall:\n  packageManager: pnpm@9.15.0\n`,
      'package.json': { name: 'x', packageManager: 'pnpm@10.4.1' },
    });
    const res = resolve(action, dir);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.deepEqual(res.outputs, { 'node-version': '22.12.0', 'pkg-manager': 'pnpm', 'pnpm-version': '9.15.0' });
  });

  test(`${action}: .nvmrc, engines.node and lockfiles are never read`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': MANIFEST,
      '.nvmrc': '18\n',
      '.node-version': '18\n',
      'pnpm-lock.yaml': '',
      'package.json': { name: 'x', engines: { node: '>=18' } },
    });
    const res = resolve(action, dir);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /::error title=Package manager not set::Statecraft does not know which package manager .* uses\. It does not guess from lockfiles\./);
    assert.match(res.stdout, /Add `install\.packageManager: pnpm` \(or npm, yarn, bun\) to statecraft\.yaml, or set `packageManager` in package\.json\./);
    assert.deepEqual(res.outputs, {});
  });

  test(`${action}: with no node: block the runner's Node is used`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': MANIFEST,
      '.nvmrc': '18\n',
      'package.json': { name: 'x', packageManager: 'npm@10.9.0', engines: { node: '18' } },
    });
    const res = resolve(action, dir);
    assert.equal(res.status, 0, res.stdout);
    assert.match(res.stdout, /no `node:` block, so the build uses the runner's Node/);
    assert.deepEqual(res.outputs, { 'node-version': '', 'pkg-manager': 'npm', 'pnpm-version': '' });
  });

  test(`${action}: the package manager comes from package.json in the install folder`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': `${MANIFEST}node: { version: '22' }\ninstall:\n  installCwd: client\n`,
      'package.json': { name: 'root', packageManager: 'yarn@4.1.0' },
      'client/package.json': { name: 'client', packageManager: 'pnpm@10.4.1+sha512.abc' },
    });
    const res = resolve(action, dir);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.outputs, { 'node-version': '22', 'pkg-manager': 'pnpm', 'pnpm-version': '10.4.1' });
  });

  test(`${action}: the manifest input points at a statecraft.yaml in a subfolder`, (t) => {
    const dir = repo(t, {
      'packages/ui/statecraft.yaml': `${MANIFEST}install:\n  packageManager: yarn\n`,
    });
    const res = resolve(action, dir, { INPUT_MANIFEST: 'packages/ui/statecraft.yaml' });
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.outputs, { 'node-version': '', 'pkg-manager': 'yarn', 'pnpm-version': '' });
  });

  test(`${action}: an install command with no package manager sets none up`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': `${MANIFEST}install:\n  installCommand: make deps\n  packageManager: pnpm\n`,
      'package.json': { name: 'x' },
    });
    const res = resolve(action, dir);
    assert.equal(res.status, 0, res.stdout);
    assert.deepEqual(res.outputs, { 'node-version': '', 'pkg-manager': '', 'pnpm-version': '' });
  });

  test(`${action}: the node: block is checked as the desktop app checks it`, (t) => {
    const cases = [
      ['node:\n  version: 22.10\n', /must be in quotes.*This one was read as 22\.1\./],
      ['node:\n  manager: fnm\n', /`node:` needs `version`/],
      ['node:\n  manager: asdf\n  version: "22.12.0"\n', /`node\.manager` must be nvm, fnm or volta\. Got `asdf`\./],
      ['node:\n  manager: fnm\n  version: "22"\n', /must have all 3 parts\. Got `22`\./],
      ['node:\n  version: "lts/*"\n', /must be a version such as `22\.12\.0`/],
      ['node:\n  version: &v "22.12.0"\n', /cannot read `node\.version`/],
    ];
    for (const [block, message] of cases) {
      const dir = repo(t, {
        'statecraft.yaml': `${MANIFEST}${block}`,
        'package.json': { name: 'x', packageManager: 'npm@10.9.0' },
      });
      const res = resolve(action, dir);
      assert.equal(res.status, 1, block);
      assert.match(res.stdout, message, block);
    }
  });

  test(`${action}: pnpm without a version, bun and a bad packageManager fail with a reason`, (t) => {
    const cases = [
      ['pnpm', /::error title=pnpm version not set::/],
      ['bun@1.1.0', /::error title=Bun is not supported here::/],
      ['pip', /`install\.packageManager` must be npm, pnpm, yarn or bun.*Got `pip`\./],
    ];
    for (const [pm, message] of cases) {
      const dir = repo(t, { 'statecraft.yaml': `${MANIFEST}install:\n  packageManager: ${pm}\n` });
      const res = resolve(action, dir);
      assert.equal(res.status, 1, pm);
      assert.match(res.stdout, message, pm);
    }
  });

  test(`${action}: the node-version and package-manager inputs are refused`, (t) => {
    const dir = repo(t, {
      'statecraft.yaml': MANIFEST,
      'package.json': { name: 'x', packageManager: 'npm@10.9.0' },
    });
    for (const [env, input] of [
      ['INPUT_NODE_VERSION', 'node-version'],
      ['INPUT_PACKAGE_MANAGER', 'package-manager'],
    ]) {
      const res = resolve(action, dir, { [env]: 'x' });
      assert.equal(res.status, 1);
      assert.match(res.stdout, new RegExp(`Remove the \`${input}\` input`));
    }
  });

  test(`${action}: a missing statecraft.yaml fails with its path`, (t) => {
    const dir = repo(t, { 'package.json': { name: 'x', packageManager: 'npm@10.9.0' } });
    const res = resolve(action, dir);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /There is no statecraft\.yaml at .*statecraft\.yaml\./);
  });
}

test('the repository dogfood statecraft.yaml resolves its declared toolchain cleanly', () => {
  const repoRoot = path.resolve(actions, '..', '..');
  for (const action of COPIES) {
    const res = resolve(action, repoRoot);
    assert.equal(res.status, 0, `${action}: ${res.stdout}${res.stderr}`);
    assert.deepEqual(res.outputs, { 'node-version': '', 'pkg-manager': 'npm', 'pnpm-version': '' });
  }
});

test('pr-review diff-check resolves entry paths relative to a subfolder manifest', (t) => {
  const dir = repo(t, {
    'packages/ui/statecraft.yaml': 'build:\n  entry: ./src/index.ts\n  framework: react\n',
    'packages/ui/src/Button.tsx': 'export const Button = () => null;\n',
    'apps/web/src/Page.tsx': 'export const Page = () => null;\n',
  });
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');

  // App-only change outside `packages/ui/src/`: no DS rebuild needed.
  fs.writeFileSync(path.join(dir, 'apps/web/src/Page.tsx'), 'export const Page = () => "v2";\n');
  git('commit', '-q', '-am', 'app-only');
  const appHead = git('rev-parse', 'HEAD');
  const diffScript = path.join(actions, 'pr-review', 'scripts', 'diff-check.js');

  const appCheck = spawnSync(process.execPath, [diffScript, base, appHead, dir, 'packages/ui/statecraft.yaml'], {
    encoding: 'utf8',
  });
  assert.equal(appCheck.status, 0, appCheck.stderr);
  assert.match(appCheck.stdout, /^needs_build=false$/m);

  // DS change inside `packages/ui/src/`: rebuild required.
  fs.writeFileSync(path.join(dir, 'packages/ui/src/Button.tsx'), 'export const Button = () => "v2";\n');
  git('commit', '-q', '-am', 'ds-change');
  const dsHead = git('rev-parse', 'HEAD');
  const dsCheck = spawnSync(process.execPath, [diffScript, appHead, dsHead, dir, 'packages/ui/statecraft.yaml'], {
    encoding: 'utf8',
  });
  assert.equal(dsCheck.status, 0, dsCheck.stderr);
  assert.match(dsCheck.stdout, /^needs_build=true$/m);
});
