import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  PACKAGE_MANAGER_MISSING_FIX,
  VERIFY_COMMAND_MISSING_FIX,
  declaredVerifyCommands,
  installArgsFor,
  isTemporaryCopy,
  packageManagerCommand,
  resolveDeclaredPackageManager,
  runVerify,
} from '../export/verifyRunner';
import { markWorkerCopy, unmarkWorkerCopy } from '../workerCopies';

const tempDirs: string[] = [];
function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'verify-pm-'));
  tempDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

test('statecraft.yaml install.packageManager comes first', async () => {
  const dir = repo({
    'statecraft.yaml': 'install:\n  packageManager: pnpm@10.4.1\n',
    'package.json': '{"packageManager":"yarn@4.5.0"}',
  });
  const res = await resolveDeclaredPackageManager(dir);
  assert.ok(res.ok);
  assert.equal(res.declared.pm, 'pnpm');
  assert.equal(res.declared.version, '10.4.1');
});

test('the packageManager field in package.json is used when statecraft.yaml names none', async () => {
  const dir = repo({
    'statecraft.yaml': 'build:\n  entry: src/index.ts\n',
    'package.json': '{"packageManager":"yarn@4.5.0+sha512.abc"}',
  });
  const res = await resolveDeclaredPackageManager(dir);
  assert.ok(res.ok);
  assert.equal(res.declared.pm, 'yarn');
  assert.equal(res.declared.version, '4.5.0');
  assert.deepEqual(packageManagerCommand({ ...res.declared, pm: 'yarn' }), { bin: 'corepack', prefix: ['yarn@4.5.0'] });
});

test('install.installCommand is used as written', async () => {
  const dir = repo({ 'statecraft.yaml': 'install:\n  installCommand: corepack yarn install --immutable\n' });
  const res = await resolveDeclaredPackageManager(dir);
  assert.ok(res.ok);
  assert.equal(res.declared.installCommand, 'corepack yarn install --immutable');
  assert.equal(res.declared.pm, 'yarn');
});

test('with nothing declared, verify fails and names the folder', async () => {
  const dir = repo({ 'package.json': '{"name":"x"}' });
  const res = await resolveDeclaredPackageManager(dir);
  assert.ok(!res.ok);
  assert.ok(res.message.includes(dir), res.message);
  assert.ok(res.message.includes(PACKAGE_MANAGER_MISSING_FIX), res.message);
});

test('a lockfile with no declared package manager is still a failure', async () => {
  for (const lockfile of ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lock']) {
    const dir = repo({ 'package.json': '{"name":"x"}', [lockfile]: '' });
    await markWorkerCopy(dir);
    const res = await resolveDeclaredPackageManager(dir);
    assert.ok(!res.ok, lockfile);
    const verify = await runVerify({ repoRoot: dir, overrideCommands: ['true'], allowDependencyChanges: false });
    assert.equal(verify.ok, false);
    assert.equal(verify.classifiedError, 'package_manager_not_set', lockfile);
  }
});

test('Yarn 2 and later skip builds with --mode=skip-build, not --ignore-scripts', () => {
  assert.deepEqual(installArgsFor('yarn', 4), ['install', '--mode=skip-build']);
  assert.deepEqual(installArgsFor('yarn', 2), ['install', '--mode=skip-build']);
  assert.deepEqual(installArgsFor('yarn', 1), ['install', '--ignore-scripts']);
  assert.deepEqual(installArgsFor('pnpm', undefined), ['install', '--ignore-scripts']);
  assert.deepEqual(installArgsFor('npm', undefined), ['install', '--no-audit', '--no-fund', '--ignore-scripts']);
});

test('verify never installs outside a clone or copy the worker made', async () => {
  assert.equal(await isTemporaryCopy(homedir()), false);
  assert.equal(await isTemporaryCopy(tmpdir()), false);
  const res = await runVerify({ repoRoot: homedir(), allowDependencyChanges: false });
  assert.equal(res.ok, false);
  assert.equal(res.classifiedError, 'not_a_copy');
});

test('a folder under the temp folder is not a copy unless the worker made it', async () => {
  // A user's own folder can live under /tmp. Being there is not enough.
  const users = repo({ 'statecraft.yaml': 'install:\n  packageManager: pnpm\n', 'package.json': '{}' });
  assert.equal(await isTemporaryCopy(users), false);
  const res = await runVerify({ repoRoot: users, allowDependencyChanges: false });
  assert.equal(res.classifiedError, 'not_a_copy');

  const copy = repo({ 'packages/ui/package.json': '{}' });
  await markWorkerCopy(copy);
  assert.equal(await isTemporaryCopy(copy), true);
  assert.equal(await isTemporaryCopy(path.join(copy, 'packages/ui')), true);
  unmarkWorkerCopy(copy);
  assert.equal(await isTemporaryCopy(copy), false);
});

test('verify commands come from the handoff, then install.verifyCommand, never from script names', async () => {
  const dir = repo({
    'statecraft.yaml': 'install:\n  packageManager: pnpm\n  verifyCommand: pnpm run check:types\n',
    'package.json': '{"scripts":{"typecheck":"tsc","lint":"eslint ."}}',
  });
  assert.deepEqual(await declaredVerifyCommands(dir), ['pnpm run check:types']);
  assert.deepEqual(await declaredVerifyCommands(dir, ['  npm test  ']), ['npm test']);
  assert.deepEqual(await declaredVerifyCommands(dir, ['  ']), ['pnpm run check:types']);

  const scriptsOnly = repo({
    'package.json': '{"packageManager":"pnpm@10.4.1","scripts":{"typecheck":"tsc","lint":"eslint ."}}',
    'tsconfig.json': '{}',
  });
  assert.deepEqual(await declaredVerifyCommands(scriptsOnly), []);
});

test('with no verify command declared, verify skips, installs nothing and says how to add one', async () => {
  // No package manager is declared either. A skip must not fail on that.
  const dir = repo({
    'package.json': '{"scripts":{"typecheck":"exit 1","lint":"exit 1"}}',
    'tsconfig.json': '{}',
  });
  await markWorkerCopy(dir);
  const res = await runVerify({ repoRoot: dir, allowDependencyChanges: false });
  assert.equal(res.ok, true);
  assert.equal(res.phase, 'none');
  assert.ok(res.hint?.includes(VERIFY_COMMAND_MISSING_FIX), res.hint);
  unmarkWorkerCopy(dir);
});

test('verify never installs outside its copy through install.installCwd', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'verify-outside-'));
  tempDirs.push(outside);
  for (const cwd of ['..', outside, 'linked', 'linked/deeper']) {
    const dir = repo({ 'statecraft.yaml': `install:\n  installCwd: ${JSON.stringify(cwd)}\n  installCommand: touch ran-here\n` });
    symlinkSync(outside, path.join(dir, 'linked'));
    await markWorkerCopy(dir);
    const res = await runVerify({ repoRoot: dir, overrideCommands: ['true'], allowDependencyChanges: false });
    assert.equal(res.ok, false, cwd);
    assert.equal(res.classifiedError, 'not_a_copy', cwd);
    assert.match(res.hint ?? '', /not a folder inside/, cwd);
    assert.ok(!existsSync(path.join(outside, 'ran-here')), cwd);
    assert.ok(!existsSync(path.join(path.dirname(dir), 'ran-here')), cwd);
    unmarkWorkerCopy(dir);
  }
});

test('verify installs in an install.installCwd inside its copy', async () => {
  const dir = repo({
    'statecraft.yaml': 'install:\n  installCwd: apps/web\n  installCommand: touch ran-here\n',
    'apps/web/package.json': '{"name":"web"}',
  });
  await markWorkerCopy(dir);
  const res = await runVerify({ repoRoot: dir, overrideCommands: ['true'], allowDependencyChanges: false });
  assert.equal(res.ok, true, res.hint);
  assert.ok(existsSync(path.join(dir, 'apps/web/ran-here')));
  unmarkWorkerCopy(dir);
});
