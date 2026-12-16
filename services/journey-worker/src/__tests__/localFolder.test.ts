import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  IGNORED_DIR_NAMES,
  NX_PRUNED_SUBDIRS,
  YARN_SERVED_SUBDIRS,
  isPrunedRel,
  isSensitiveRel,
} from '../folderFilter';
import {
  LocalFolderMissingError,
  LocalFolderSource,
  copyFolderToTemp,
  folderPathNotRecorded,
  listFolderFiles,
  localFolderPathFor,
  localBuildDir,
  localPublishRoot,
  localScratchDir,
  ignoreLocalScratch,
  removeLocalBuildDirIfEnded,
  resolveLocalFolder,
  runHasEnded,
} from '../localFolder';
import { localFolderArgs } from '../dsImport/bundlerRunner';

// Temporary folders made by these tests. They are removed when the file's tests end.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(
  readFileSync(path.resolve(here, '../../../../daemon/core/src/folder_filter_cases.json'), 'utf8'),
) as {
  ignoredDirNames: string[];
  yarnServedSubdirs: string[];
  nxPrunedSubdirs: string[];
  sensitive: [string, boolean][];
  pruned: [string, boolean][];
};

test('the folder filter matches the cases the daemon is tested against', () => {
  assert.deepEqual([...IGNORED_DIR_NAMES], cases.ignoredDirNames);
  assert.deepEqual([...YARN_SERVED_SUBDIRS], cases.yarnServedSubdirs);
  assert.deepEqual([...NX_PRUNED_SUBDIRS], cases.nxPrunedSubdirs);
  for (const [rel, want] of cases.sensitive) assert.equal(isSensitiveRel(rel), want, `sensitive ${rel}`);
  for (const [rel, want] of cases.pruned) assert.equal(isPrunedRel(rel), want, `pruned ${rel}`);
});

function makeRepo(): string {
  const root = tempDir('sc-local-folder-');
  const write = (rel: string, body = 'x') => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  };
  write('src/Button.tsx', 'export const Button = () => null; // findme');
  write('.gitignore', 'ignored.txt\n');
  write('ignored.txt');
  write('.env', 'SECRET=1');
  write('node_modules/pkg/index.js');
  write('dist/out.js');
  symlinkSync('/etc/hosts', path.join(root, 'link.txt'));
  execFileSync('git', ['init', '--quiet', root]);
  return root;
}

test('a folder listing skips ignored, secret, built and linked files', async () => {
  const root = makeRepo();
  const rels = (await listFolderFiles(root)).map((e) => e.path).sort();
  assert.deepEqual(rels, ['.gitignore', 'src/Button.tsx']);
});

test('the folder source reads visible files and refuses the rest', async () => {
  const root = makeRepo();
  const src = await LocalFolderSource.open(root);
  assert.match(await src.readFile('src/Button.tsx'), /^--- src\/Button\.tsx/);
  // Refusals come back as text for the agent, as they do over the relay.
  assert.match(await src.readFile('.env'), /denied/);
  assert.match(await src.readFile('ignored.txt'), /denied/);
  assert.doesNotMatch(await src.readFile('../outside.txt'), /---/);
  assert.match(await src.grep({ pattern: 'findme' }), /src\/Button\.tsx/);
  await src.close();
});

test('a copy holds only the visible files, with their hashes', async () => {
  const root = makeRepo();
  const copy = await copyFolderToTemp({ root, runId: 'r1', tmpPrefix: 'test' });
  try {
    assert.deepEqual([...copy.hashes.keys()].sort(), ['.gitignore', 'src/Button.tsx']);
    assert.match(readFileSync(path.join(copy.repoRoot, 'src/Button.tsx'), 'utf8'), /Button/);
  } finally {
    await copy.cleanup();
  }
});

test('a missing folder fails with a message that names it', async () => {
  const gone = path.join(tmpdir(), `sc-no-such-folder-${process.pid}`);
  await assert.rejects(
    () => resolveLocalFolder(gone),
    (err: unknown) => err instanceof LocalFolderMissingError && (err as Error).message.includes(gone),
  );
});

test('only Local mode reads the folder from disk', () => {
  const prev = process.env.LOCAL_SINGLE_USER;
  try {
    process.env.LOCAL_SINGLE_USER = '1';
    assert.equal(localFolderPathFor({ folderLocalPath: '/Users/a/repo' }), '/Users/a/repo');
    assert.equal(localFolderPathFor({}), null);
    delete process.env.LOCAL_SINGLE_USER;
    assert.equal(localFolderPathFor({ folderLocalPath: '/Users/a/repo' }), null);
  } finally {
    if (prev === undefined) delete process.env.LOCAL_SINGLE_USER;
    else process.env.LOCAL_SINGLE_USER = prev;
  }
});

test('in Local mode a folder run with no recorded path cannot run', () => {
  const prev = process.env.LOCAL_SINGLE_USER;
  try {
    process.env.LOCAL_SINGLE_USER = '1';
    assert.equal(folderPathNotRecorded({ repoSource: { kind: 'folder' } }), true);
    assert.equal(folderPathNotRecorded({ repoSource: { kind: 'folder' }, folderLocalPath: ' ' }), true);
    assert.equal(folderPathNotRecorded({ repoSource: { kind: 'folder' }, folderLocalPath: '/Users/a/repo' }), false);
    assert.equal(folderPathNotRecorded({ repoSource: { kind: 'github' } }), false);
    // A team server uses the relay for the same run.
    delete process.env.LOCAL_SINGLE_USER;
    assert.equal(folderPathNotRecorded({ repoSource: { kind: 'folder' } }), false);
  } finally {
    if (prev === undefined) delete process.env.LOCAL_SINGLE_USER;
    else process.env.LOCAL_SINGLE_USER = prev;
  }
});

test('the build scratch sits in the folder, under installCwd when it is inside', () => {
  const root = '/Users/a/repo';
  assert.equal(localScratchDir(root), '/Users/a/repo/.statecraft-live-build/_ds-import');
  assert.equal(localScratchDir(root, 'apps/web'), '/Users/a/repo/apps/web/.statecraft-live-build/_ds-import');
  assert.equal(localScratchDir(root, '../..'), '/Users/a/repo/.statecraft-live-build/_ds-import');
  assert.equal(localScratchDir(root, '.'), '/Users/a/repo/.statecraft-live-build/_ds-import');
  assert.deepEqual(localFolderArgs(root, '/s'), [
    '--repo-root',
    root,
    '--scratch-dir',
    '/s',
    '--leave-repo-unchanged',
  ]);
});

test('a manifest in a package folder resolves its paths from that folder', () => {
  const checkout = '/Users/a/twenty';
  const manifest = path.join(checkout, 'packages/twenty-ui/statecraft.yaml');
  const root = localPublishRoot(checkout, manifest);
  assert.equal(root, '/Users/a/twenty/packages/twenty-ui');
  // `build.entry: ./src/index.ts` is then found in the package, not the checkout root.
  assert.equal(path.resolve(root, './src/index.ts'), '/Users/a/twenty/packages/twenty-ui/src/index.ts');
  assert.equal(localScratchDir(root), '/Users/a/twenty/packages/twenty-ui/.statecraft-live-build/_ds-import');
  assert.deepEqual(localFolderArgs(root, localScratchDir(root)).slice(0, 2), ['--repo-root', root]);
  // A root manifest resolves from the checkout.
  assert.equal(localPublishRoot(checkout, path.join(checkout, 'statecraft.yaml')), checkout);
  // A manifest Statecraft wrote outside the folder resolves from the checkout.
  assert.equal(localPublishRoot(checkout), checkout);
});

test('the build scratch is ignored by git without changing .gitignore', async () => {
  const root = makeRepo();
  const scratch = localScratchDir(root);
  // The CLI creates the scratch after its setup check.
  mkdirSync(scratch, { recursive: true });
  assert.equal(await ignoreLocalScratch(root, scratch), false);
  assert.equal(readFileSync(path.join(root, '.statecraft-live-build/.gitignore'), 'utf8'), '*\n');
  assert.equal(readFileSync(path.join(root, '.gitignore'), 'utf8'), 'ignored.txt\n');
  const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root }).toString();
  assert.doesNotMatch(status, /statecraft-live-build/);
  const exclude = path.join(root, '.git/info/exclude');
  assert.doesNotMatch(readFileSync(exclude, 'utf8'), /statecraft-live-build/);

  // A scratch base whose own ignore file does not cover it goes in the exclude file.
  writeFileSync(path.join(root, '.statecraft-live-build/.gitignore'), '');
  assert.equal(await ignoreLocalScratch(root, scratch), true);
  assert.equal(await ignoreLocalScratch(root, scratch), false);
  const lines = readFileSync(exclude, 'utf8').split('\n').filter((l) => l === '/.statecraft-live-build/');
  assert.equal(lines.length, 1);
  assert.equal(readFileSync(path.join(root, '.gitignore'), 'utf8'), 'ignored.txt\n');
});

test('with no scratch from the CLI, nothing is written to the folder or its git settings', async () => {
  const root = makeRepo();
  const exclude = path.join(root, '.git/info/exclude');
  const before = readFileSync(exclude, 'utf8');
  assert.equal(await ignoreLocalScratch(root, localScratchDir(root, 'src')), false);
  assert.equal(existsSync(path.join(root, '.statecraft-live-build')), false);
  assert.equal(existsSync(path.join(root, 'src/.statecraft-live-build')), false);
  assert.equal(readFileSync(exclude, 'utf8'), before);
});

test('a run that ends removes its build directory, whatever the outcome', async () => {
  const cache = tempDir('sc-cache-');
  const done = await localBuildDir(cache, 'run_done', async () => null);
  writeFileSync(path.join(done, 'bundle.js'), 'x');
  await removeLocalBuildDirIfEnded(cache, 'run_done', async () => 'done');
  assert.equal(existsSync(done), false);

  // A failed run keeps only the manifest its offered command is checked against.
  const failed = await localBuildDir(cache, 'run_failed', async () => null);
  writeFileSync(path.join(failed, 'bundle.js'), 'x');
  writeFileSync(path.join(failed, 'setup-manifest.yaml'), 'build: {}\n');
  await removeLocalBuildDirIfEnded(cache, 'run_failed', async () => 'failed');
  assert.deepEqual(readdirSync(failed), ['setup-manifest.yaml']);

  const failedPlain = await localBuildDir(cache, 'run_failed_plain', async () => null);
  writeFileSync(path.join(failedPlain, 'bundle.js'), 'x');
  await removeLocalBuildDirIfEnded(cache, 'run_failed_plain', async () => 'failed');
  assert.equal(existsSync(failedPlain), false);
});

test('a run that has not ended keeps its build directory', async () => {
  const cache = tempDir('sc-cache-');
  const waiting = await localBuildDir(cache, 'run_idle', async () => null);
  writeFileSync(path.join(waiting, 'bundle.js'), 'x');
  await removeLocalBuildDirIfEnded(cache, 'run_idle', async () => 'idle');
  await removeLocalBuildDirIfEnded(cache, 'run_idle', async () => {
    throw new Error('offline');
  });
  assert.deepEqual(readdirSync(waiting), ['bundle.js']);
  assert.equal(runHasEnded('publishing'), false);
  assert.equal(runHasEnded(null), false);
  assert.equal(runHasEnded('done'), true);
});

test('a run id that is not a plain id removes nothing', async () => {
  const cache = tempDir('sc-cache-');
  const outside = path.join(cache, 'keep');
  mkdirSync(outside);
  await removeLocalBuildDirIfEnded(cache, '../keep', async () => 'done');
  assert.equal(existsSync(outside), true);
});

test('the 7-day sweep keeps the build directory of a run waiting to publish', async () => {
  const cache = tempDir('sc-cache-');
  const statuses: Record<string, string | null> = {
    run_waiting: 'idle',
    run_done: 'done',
    run_gone: null,
  };
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const ids = [...Object.keys(statuses), 'run_unreadable', 'run_recent'];
  for (const id of ids) {
    writeFileSync(path.join(await localBuildDir(cache, id, async () => null), 'manifest.json'), '{}');
  }
  // Aged only once all exist, so making one does not sweep another.
  for (const id of ids) {
    if (id !== 'run_recent') utimesSync(path.join(cache, 'ds-build', id), old, old);
  }
  await localBuildDir(cache, 'run_new', async (id) => {
    if (id === 'run_unreadable') throw new Error('offline');
    if (id === 'run_recent') throw new Error('a recent directory is not looked up');
    return statuses[id] ?? null;
  });
  const left = readdirSync(path.join(cache, 'ds-build')).sort();
  assert.deepEqual(left, ['run_new', 'run_recent', 'run_unreadable', 'run_waiting']);
});

test('an uninitialized git submodule directory does not recurse infinitely in listFolderFiles', async () => {
  const root = makeRepo();
  // Record a submodule gitlink (mode 160000) in the index whose directory on
  // disk is empty (no `.git`), matching `git clone` without `--recurse-submodules`.
  mkdirSync(path.join(root, 'apps/server/src/ee'), { recursive: true });
  execFileSync(
    'git',
    ['update-index', '--add', '--cacheinfo', '160000,0123456789abcdef0123456789abcdef01234567,apps/server/src/ee'],
    { cwd: root },
  );
  const src = await LocalFolderSource.open(await resolveLocalFolder(root));
  const paths = src.entries().map((e) => e.path);
  assert.ok(!paths.some((p) => p.includes('apps/server/src/ee')), `unexpected submodule paths: ${paths.join(', ')}`);
});
