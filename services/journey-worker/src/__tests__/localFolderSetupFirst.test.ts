// A Local folder import must not write into the user's folder before the
// CLI's check for a folder that needs setting up. A fake `statecraft` stands
// in for the CLI: it records whether the build scratch existed when it
// started, then stops with "Folder needs setting up" as the real CLI does for
// a folder with no installed packages.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const bin = tempDir('fake-statecraft-');
const fake = path.join(bin, 'statecraft');
const seen = path.join(bin, 'seen.txt');
writeFileSync(
  fake,
  `#!/bin/sh
if [ "$1" = "--version" ]; then echo "statecraft 99.0.0"; exit 0; fi
if [ -e "$PWD/.statecraft-live-build" ]; then echo present > "${seen}"; else echo absent > "${seen}"; fi
echo "Error: Folder needs setting up" >&2
exit 1
`,
);
chmodSync(fake, 0o755);
process.env.STATECRAFT_BIN = fake;

test('a Local folder build that needs setting up writes nothing into the folder', async () => {
  const { runDryBuild } = await import('../dsImport/bundlerRunner');
  const folder = tempDir('sc-user-folder-');
  mkdirSync(path.join(folder, 'src'));
  writeFileSync(path.join(folder, 'src/index.ts'), 'export {};\n');
  execFileSync('git', ['init', '--quiet', folder]);
  const exclude = path.join(folder, '.git/info/exclude');
  const excludeBefore = readFileSync(exclude, 'utf8');
  const buildDir = tempDir('sc-build-dir-');

  const outcome = await runDryBuild({
    repoRoot: folder,
    buildDir,
    proposedConfig: { framework: 'react' },
    proposedComponents: [],
    attemptId: 'attempt-1',
  });

  assert.equal(outcome.attempt.ok, false);
  assert.equal(readFileSync(seen, 'utf8').trim(), 'absent');
  assert.equal(existsSync(path.join(folder, '.statecraft-live-build')), false);
  assert.equal(readFileSync(exclude, 'utf8'), excludeBefore);
});
