import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildLatestManifest } from '../build-latest-json.mjs';

test('returns null when no updater .sig files exist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-latest-empty-'));
  try {
    fs.writeFileSync(path.join(dir, 'Statecraft-macos-arm64.dmg'), 'dmg');
    const manifest = buildLatestManifest({ tag: 'v3.6.0', dir });
    assert.equal(manifest, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('builds latest.json dynamically for all present signed targets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-latest-full-'));
  try {
    fs.writeFileSync(path.join(dir, 'Statecraft-macos-arm64.app.tar.gz'), 'tar-arm64');
    fs.writeFileSync(path.join(dir, 'Statecraft-macos-arm64.app.tar.gz.sig'), 'SIG-ARM64\n');
    fs.writeFileSync(path.join(dir, 'Statecraft-macos-x64.app.tar.gz'), 'tar-x64');
    fs.writeFileSync(path.join(dir, 'Statecraft-macos-x64.app.tar.gz.sig'), 'SIG-X64\n');
    fs.writeFileSync(path.join(dir, 'Statecraft-linux-x86_64.AppImage'), 'appimage');
    fs.writeFileSync(path.join(dir, 'Statecraft-linux-x86_64.AppImage.sig'), 'SIG-LINUX\n');

    const manifest = buildLatestManifest({
      tag: 'v3.6.0',
      dir,
      pubDate: '2026-12-29T00:00:00.000Z',
    });
    assert.equal(manifest.version, '3.6.0');
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-x86_64',
    ]);
    assert.equal(manifest.platforms['darwin-aarch64'].signature, 'SIG-ARM64');
    assert.equal(
      manifest.platforms['darwin-x86_64'].url,
      'https://github.com/statecraftapp/statecraft/releases/download/v3.6.0/Statecraft-macos-x64.app.tar.gz',
    );
    assert.equal(
      manifest.platforms['linux-x86_64'].url,
      'https://github.com/statecraftapp/statecraft/releases/download/v3.6.0/Statecraft-linux-x86_64.AppImage',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('throws when a .sig file exists without its matching binary asset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-latest-missing-'));
  try {
    fs.writeFileSync(path.join(dir, 'Statecraft-linux-x86_64.AppImage.sig'), 'SIG-LINUX');
    assert.throws(
      () => buildLatestManifest({ tag: 'v3.6.0', dir }),
      /missing asset Statecraft-linux-x86_64\.AppImage/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
