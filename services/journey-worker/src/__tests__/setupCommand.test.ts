import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IMPORT_SETUP_MANIFEST,
  keepOfferedCommand,
  offeredSetupCommand,
} from '../dsImport/setupCommand.js';

const INSTALL = {
  command: 'pnpm install',
  cwd: '/Users/me/LibreChat/client',
  reason: 'The packages in this folder are not installed.',
  source: 'packageManager',
};

test('the offered command is read from the CLI error', () => {
  assert.deepEqual(offeredSetupCommand({ title: 'Folder needs setting up', command: INSTALL }), INSTALL);
});

test('a missing or malformed command is ignored', () => {
  assert.equal(offeredSetupCommand({ title: 'Build failed' }), undefined);
  assert.equal(offeredSetupCommand(undefined), undefined);
  assert.equal(offeredSetupCommand({ command: null }), undefined);
  assert.equal(offeredSetupCommand({ command: 'pnpm install' }), undefined);
  assert.equal(offeredSetupCommand({ command: { ...INSTALL, command: '  ' } }), undefined);
  assert.equal(offeredSetupCommand({ command: { ...INSTALL, source: 'script' } }), undefined);
  assert.equal(offeredSetupCommand({ command: { ...INSTALL, cwd: 3 } }), undefined);
});

test('the build manifest is kept beside an offered command', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-setup-manifest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const manifest = path.join(dir, '_statecraft_publish.yaml');
  await fs.writeFile(manifest, 'install:\n  packageManager: pnpm\n');

  const offered = await keepOfferedCommand(dir, manifest, { command: INSTALL });
  assert.deepEqual(offered, INSTALL);
  assert.equal(
    await fs.readFile(path.join(dir, IMPORT_SETUP_MANIFEST), 'utf8'),
    'install:\n  packageManager: pnpm\n',
  );
});

test('nothing is kept when the error offers no command', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-setup-manifest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const manifest = path.join(dir, '_statecraft_publish.yaml');
  await fs.writeFile(manifest, 'name: x\n');
  assert.equal(await keepOfferedCommand(dir, manifest, { title: 'Build failed' }), undefined);
  await assert.rejects(fs.access(path.join(dir, IMPORT_SETUP_MANIFEST)));
});

test('the command is still returned when the manifest cannot be copied', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-setup-manifest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const offered = await keepOfferedCommand(dir, path.join(dir, 'missing.yaml'), { command: INSTALL });
  assert.deepEqual(offered, INSTALL);
});
