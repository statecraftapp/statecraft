import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  listFolderFiles,
  localFolderPathFor,
  resolveLocalFolder,
} from '../localFolder';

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
