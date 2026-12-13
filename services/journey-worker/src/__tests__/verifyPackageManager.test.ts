import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import {
  COREPACK_INSTALL,
  PACKAGE_MANAGER_MISSING_FIX,
  VERIFY_COMMAND_MISSING_FIX,
  choosePackageManagerRunner,
  chooseVerifyNode,
  declaredVerifyCommands,
  installArgsFor,
  isTemporaryCopy,
  nodeVersionsMatch,
  readNodeBlock,
  resolveDeclaredPackageManager,
  runVerify,
  withSetupFolder,
  wrapForNode,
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
  assert.equal(res.declared.source, 'package.json');
  assert.deepEqual(await choosePackageManagerRunner({ ...res.declared, pm: 'yarn' }, async () => true), {
    ok: true,
    bin: 'corepack',
    prefix: ['yarn@4.5.0'],
  });
});

const declaredPm = (
  pm: 'npm' | 'pnpm' | 'yarn' | 'bun',
  source: 'statecraft.yaml' | 'package.json',
  version?: string,
) => ({ pm, version, source, installCwd: '/copy' });

/** A probe that says only the named binaries run, and records what it was asked. */
function onlyRuns(...bins: string[]) {
  const asked: string[] = [];
  const runs = async (bin: string) => {
    asked.push(bin);
    return bins.includes(bin);
  };
  return { asked, runs };
}

test('a package.json pin runs the system binary when Corepack is missing', async () => {
  const { runs } = onlyRuns('pnpm');
  assert.deepEqual(await choosePackageManagerRunner(declaredPm('pnpm', 'package.json', '10.4.1'), runs), {
    ok: true,
    bin: 'pnpm',
    prefix: [],
  });
});

test('install.packageManager with no version runs the binary, and Corepack only when the binary is missing', async () => {
  const bare = onlyRuns('pnpm', 'corepack');
  assert.deepEqual(await choosePackageManagerRunner(declaredPm('pnpm', 'statecraft.yaml'), bare.runs), {
    ok: true,
    bin: 'pnpm',
    prefix: [],
  });
  assert.deepEqual(bare.asked, ['pnpm'], 'Corepack is not asked when pnpm runs');
  const viaCorepack = onlyRuns('corepack');
  assert.deepEqual(await choosePackageManagerRunner(declaredPm('yarn', 'statecraft.yaml'), viaCorepack.runs), {
    ok: true,
    bin: 'corepack',
    prefix: ['yarn'],
  });
});

test('install.packageManager with a version runs through Corepack', async () => {
  assert.deepEqual(
    await choosePackageManagerRunner(declaredPm('npm', 'statecraft.yaml', '10.9.0'), onlyRuns('corepack').runs),
    { ok: true, bin: 'corepack', prefix: ['npm@10.9.0'] },
  );
});

test('npm with no version and Bun never go through Corepack', async () => {
  const npm = onlyRuns();
  assert.deepEqual(await choosePackageManagerRunner(declaredPm('npm', 'package.json', '10.9.0'), npm.runs), {
    ok: true,
    bin: 'npm',
    prefix: [],
  });
  assert.deepEqual(npm.asked, []);
  assert.deepEqual(await choosePackageManagerRunner(declaredPm('bun', 'statecraft.yaml', '1.2.9'), onlyRuns('bun').runs), {
    ok: true,
    bin: 'bun',
    prefix: [],
  });
  const noBun = await choosePackageManagerRunner(declaredPm('bun', 'package.json'), onlyRuns('corepack').runs);
  assert.equal(noBun.ok, false);
  if (!noBun.ok) assert.equal(noBun.result.classifiedError, 'pm_missing');
});

test('when Corepack is needed and missing, verify offers the command that installs it', async () => {
  for (const declared of [declaredPm('pnpm', 'statecraft.yaml', '10.4.1'), declaredPm('yarn', 'package.json', '4.5.0')]) {
    const res = await choosePackageManagerRunner(declared, onlyRuns().runs);
    assert.equal(res.ok, false);
    if (res.ok) continue;
    assert.equal(res.result.classifiedError, 'corepack_missing');
    assert.deepEqual(res.result.setupCommand?.command, COREPACK_INSTALL);
    assert.match(res.result.hint ?? '', /npm install -g corepack/);
  }
});

test('the node: block is read with the daemon rules', async () => {
  const read = (body: string) => readNodeBlock(repo({ 'statecraft.yaml': body }));
  assert.deepEqual(await read('build:\n  entry: x\n'), { ok: true });
  assert.deepEqual(await read('node:\n  version: "22"\n'), { ok: true, node: { version: '22' } });
  assert.deepEqual(await read("node:\n  version: '22.10'\n"), { ok: true, node: { version: '22.10' } });
  // YAML reads an unquoted version as a number, so 22.10 would become 22.1.
  for (const unquoted of ['22.10', '22']) {
    const result = await read(`node:\n  version: ${unquoted}\n`);
    assert.equal(result.ok, false, unquoted);
    if (!result.ok) assert.match(result.message, /in quotes/);
  }
  assert.deepEqual(await read('node:\n  manager: fnm\n  version: 22.12.0\n'), {
    ok: true,
    node: { manager: 'fnm', version: '22.12.0' },
  });
  assert.equal((await read('node:\n  manager: fnm\n  version: "22"\n')).ok, false);
  assert.equal((await read('node:\n  manager: asdf\n  version: 22.12.0\n')).ok, false);
  assert.equal((await read('node:\n  manager: nvm\n')).ok, false);
});

const neverAsked = async (): Promise<boolean> => {
  throw new Error('the manager must not be asked');
};

test('verify uses the Node on PATH when it is the node: version, or when there is no node: block', async () => {
  assert.deepEqual(await chooseVerifyNode(undefined, '20.11.1', neverAsked), { ok: true });
  assert.deepEqual(await chooseVerifyNode({ version: '22' }, '22.14.0', neverAsked), { ok: true });
  assert.deepEqual(await chooseVerifyNode({ manager: 'fnm', version: '22.12.0' }, '22.12.0', neverAsked), { ok: true });
});

test('a node: block with no manager stops verify when the Node on PATH differs', async () => {
  const res = await chooseVerifyNode({ version: '22.12.0' }, '20.11.1', neverAsked);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.result.classifiedError, 'node_version_mismatch');
  assert.match(res.result.hint ?? '', /Node 20\.11\.1/);
  assert.equal(res.result.setupCommand, undefined, 'nothing is offered that would install Node');
});

test('a node: block with a manager runs an installed version and offers the install command for a missing one', async () => {
  const fnm = { manager: 'fnm' as const, version: '22.12.0' };
  const used = await chooseVerifyNode(fnm, '20.11.1', async () => true);
  assert.deepEqual(used, { ok: true, manager: 'fnm', version: '22.12.0' });
  assert.deepEqual(wrapForNode(used.ok ? used : {}, 'pnpm', ['install']), {
    bin: 'fnm',
    args: ['exec', '--using', '22.12.0', '--', 'pnpm', 'install'],
  });

  const missing = await chooseVerifyNode(fnm, '20.11.1', async () => false);
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.result.classifiedError, 'node_not_installed');
    assert.equal(missing.result.setupCommand?.command, 'fnm install 22.12.0');
    // The run page names the install folder relative to the repository,
    // because the copy verify ran in is gone by then.
    const root = path.join(tmpdir(), 'clone');
    assert.equal(withSetupFolder(missing.result, root, root).setupCommand?.folder, '.');
    assert.equal(
      withSetupFolder(missing.result, root, path.join(root, 'apps', 'web')).setupCommand?.folder,
      'apps/web',
    );
  }
  // A result with no command is left as it is.
  const plain = { ok: false, phase: 'install' as const };
  assert.equal(withSetupFolder(plain, '/a', '/a/b'), plain);

  const broken = await chooseVerifyNode(fnm, '20.11.1', async () => ({ error: '`fnm list` could not start' }));
  assert.equal(broken.ok, false);
  if (!broken.ok) assert.equal(broken.result.classifiedError, 'node_manager_missing');
});

test('commands run as they are with no manager', () => {
  assert.deepEqual(wrapForNode({}, 'sh', ['-c', 'pnpm build']), { bin: 'sh', args: ['-c', 'pnpm build'] });
  assert.equal(nodeVersionsMatch('22', '22.12.0'), true);
  assert.equal(nodeVersionsMatch('2', '22.12.0'), false);
});

test('verify stops before installing when the Node on PATH is not the node: version', async () => {
  const dir = repo({
    'statecraft.yaml': 'node:\n  version: 1.0.0\ninstall:\n  installCommand: touch ran-here\n',
    'package.json': '{}',
  });
  await markWorkerCopy(dir);
  const res = await runVerify({ repoRoot: dir, overrideCommands: ['true'], allowDependencyChanges: false });
  assert.equal(res.ok, false);
  assert.equal(res.classifiedError, 'node_version_mismatch');
  assert.ok(!existsSync(path.join(dir, 'ran-here')));
  unmarkWorkerCopy(dir);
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
