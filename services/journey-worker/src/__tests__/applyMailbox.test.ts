import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { applyViaMailbox, collectChangedFiles, collectNewImages, type LocalApplyFile } from '../export/applyLocal';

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

// 70 files of 3 MB each: over every cap the relay path has.
const big = Buffer.alloc(3_000_000, 97);
const files: LocalApplyFile[] = Array.from({ length: 70 }, (_, i) => ({
  rel: `src/f${i}.ts`,
  sha256Before: '',
  sha256After: 'h',
  bytes: big.byteLength,
  contents: big,
}));
const fast = { pairMs: 2000, confirmMs: 2000, commitMs: 5000, pollMs: 20 };

/** Stands in for the daemon: answers the plan, then the commit. */
function fakeDaemon(dir: string, answer: 'accepted' | 'rejected'): () => void {
  const beat = () => writeFileSync(path.join(dir, 'daemon.json'), JSON.stringify({ pid: 1, updatedAt: Date.now() }));
  beat();
  const timer = setInterval(() => {
    beat();
    const plan = path.join(dir, 'plan.json');
    if (existsSync(plan)) {
      renameSync(plan, path.join(dir, 'plan.claimed.json'));
      writeFileSync(
        path.join(dir, 'plan-result.json'),
        JSON.stringify(answer === 'accepted' ? { status: 'accepted' } : { status: 'rejected', reason: 'Declined.' }),
      );
    }
    const commit = path.join(dir, 'commit.json');
    if (existsSync(commit)) {
      renameSync(commit, path.join(dir, 'commit.claimed.json'));
      const written = files.filter((f) => existsSync(path.join(dir, 'staging', f.rel))).map((f) => f.rel);
      writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ status: 'applied', written }));
    }
  }, 20);
  return () => clearInterval(timer);
}

test('an approved change of any size is staged and applied', async () => {
  const dir = tempDir('sc-mailbox-');
  const stop = fakeDaemon(dir, 'accepted');
  try {
    const res = await applyViaMailbox({ applyDir: dir, runId: 'r', files, summary: 's', timeouts: fast });
    assert.equal(res.ok, true);
    assert.equal(res.written.length, 70);
  } finally {
    stop();
  }
});

test('a declined change writes nothing', async () => {
  const dir = tempDir('sc-mailbox-');
  const stop = fakeDaemon(dir, 'rejected');
  try {
    const res = await applyViaMailbox({ applyDir: dir, runId: 'r', files, summary: 's', timeouts: fast });
    assert.equal(res.ok, false);
    assert.equal(res.message, 'Declined.');
    assert.equal(existsSync(path.join(dir, 'staging')), false);
  } finally {
    stop();
  }
});

test('with no app watching, the change fails without writing', async () => {
  const dir = tempDir('sc-mailbox-');
  const res = await applyViaMailbox({
    applyDir: dir,
    runId: 'r',
    files,
    summary: 's',
    timeouts: { ...fast, pairMs: 100 },
  });
  assert.equal(res.ok, false);
  assert.match(res.message ?? '', /Nothing was written/);
});

test('copied images go in the plan as new files, next to the changed files', async () => {
  const repo = tempDir('sc-apply-repo-');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(path.join(repo, 'public/images'), { recursive: true });
  writeFileSync(path.join(repo, 'src/App.tsx'), 'after');
  writeFileSync(path.join(repo, 'public/images/logo-abc.png'), 'png');
  writeFileSync(path.join(repo, 'public/images/old-def.png'), 'same');
  const hashes = new Map([
    ['src/App.tsx', 'hash-before'],
    // Already in the folder with the same bytes, so it is neither new nor changed.
    ['public/images/old-def.png', createHash('sha256').update('same').digest('hex')],
  ]);
  const changed = await collectChangedFiles(repo, hashes, { maxFileBytes: null });
  const images = await collectNewImages(
    repo,
    ['public/images/logo-abc.png', 'public/images/old-def.png', 'public/images/gone.png'],
    hashes,
    { maxFileBytes: null },
  );
  assert.deepEqual(
    images.files.map((f) => [f.rel, f.create, f.sha256Before]),
    [['public/images/logo-abc.png', true, '']],
  );
  assert.equal((await collectNewImages(repo, ['public/images/logo-abc.png'], hashes, { maxFileBytes: 1 })).skipped.length, 1);

  const dir = tempDir('sc-mailbox-');
  const stop = fakeDaemon(dir, 'rejected');
  try {
    await applyViaMailbox({
      applyDir: dir,
      runId: 'r',
      files: [...changed.files, ...images.files],
      summary: 's',
      timeouts: fast,
    });
    const plan = JSON.parse(readFileSync(path.join(dir, 'plan.claimed.json'), 'utf8')) as {
      files: Array<{ rel: string; create?: boolean }>;
    };
    assert.deepEqual(
      plan.files.map((f) => [f.rel, f.create ?? false]),
      [
        ['src/App.tsx', false],
        ['public/images/logo-abc.png', true],
      ],
    );
  } finally {
    stop();
  }
});
