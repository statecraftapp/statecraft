import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseChecksums,
  renderCask,
  renderFormula,
  updateTapDirectory,
} from '../render-homebrew.mjs';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);
const SHA_D = 'd'.repeat(64);
const SHA_E = 'e'.repeat(64);
const SHA_F = 'f'.repeat(64);

const BASE_CHECKSUMS = [
  `${SHA_A}  Statecraft-macos-arm64.dmg`,
  `${SHA_B}  statecraft-darwin-arm64.tar.gz`,
  `${SHA_C}  statecraft-darwin-x64.tar.gz`,
  `${SHA_D}  statecraft-linux-x86_64.tar.gz`,
  `${SHA_E}  statecraft-linux-arm64.tar.gz`,
].join('\n');

test('renders arm64-only cask when Intel DMG is absent and never zaps ~/.statecraft', () => {
  const cask = renderCask('3.5.0', parseChecksums(BASE_CHECKSUMS));
  assert.match(cask, /depends_on arch: :arm64/);
  assert.match(cask, /uninstall quit: "app\.statecraft\.sync"/);
  assert.match(cask, /conflicts_with formula: "statecraft"/);
  assert.doesNotMatch(cask, /"~\/\.statecraft"/);
});

test('renders dual-arch cask when Statecraft-macos-x64.dmg is present', () => {
  const checksums = parseChecksums(`${BASE_CHECKSUMS}\n${SHA_F}  Statecraft-macos-x64.dmg`);
  const cask = renderCask('3.6.0', checksums);
  assert.match(cask, /arch arm: "arm64", intel: "x64"/);
  assert.match(cask, new RegExp(`arm:\\s+"${SHA_A}"`));
  assert.match(cask, new RegExp(`intel:\\s+"${SHA_F}"`));
  assert.doesNotMatch(cask, /depends_on arch: :arm64/);
});

test('renders formula with all four archives and local/ test assertions', () => {
  const formula = renderFormula('3.5.0', parseChecksums(BASE_CHECKSUMS));
  assert.match(formula, /libexec\.install "statecraft", "local"/);
  assert.match(formula, /bin\.install_symlink libexec\/"statecraft"/);
  assert.match(formula, /conflicts_with cask: "statecraft"/);
  assert.match(formula, /assert_predicate libexec\/"local\/stack\.mjs", :exist\?/);
});

test('rejects prereleases and Ruby injection payloads in version or checksums', () => {
  const checksums = parseChecksums(BASE_CHECKSUMS);
  assert.throws(() => renderCask('3.6.0-rc.1', checksums), /Invalid stable release version/);
  assert.throws(() => renderCask('3.6.0"; system("id") #', checksums), /Invalid stable release version/);
  assert.throws(() => parseChecksums('not-a-sha  Statecraft-macos-arm64.dmg'), /Unrecognized SHA256SUMS/);
});

test('refuses to downgrade an existing tap directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-tap-test-'));
  try {
    updateTapDirectory({ version: '3.6.0', checksumsText: BASE_CHECKSUMS, tapDir: dir });
    assert.throws(
      () => updateTapDirectory({ version: '3.5.0', checksumsText: BASE_CHECKSUMS, tapDir: dir }),
      /Refusing to downgrade tap from 3\.6\.0 to 3\.5\.0/,
    );
    // Also refuses downgrade when only Formula/statecraft.rb is ahead.
    fs.rmSync(path.join(dir, 'Casks', 'statecraft.rb'));
    assert.throws(
      () => updateTapDirectory({ version: '3.5.0', checksumsText: BASE_CHECKSUMS, tapDir: dir }),
      /Refusing to downgrade tap from 3\.6\.0 to 3\.5\.0/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
