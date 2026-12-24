#!/usr/bin/env node
// Downloads the pinned Node.js runtime (node.lock.json) for the desktop app to
// carry, verifies it, and unpacks it to `--out` (default
// daemon/tray/node-runtime). Keeps bin/ and lib/ — npm and corepack included,
// since design-system builds install packages — and drops headers and docs.
//
// Usage: node scripts/local/fetch-node.mjs [--out DIR] [--platform darwin-arm64]
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
const out = path.resolve(arg('--out', path.join(here, '../../daemon/tray/node-runtime')));
const platform = arg('--platform', `${process.platform}-${process.arch}`);

const lock = JSON.parse(fs.readFileSync(path.join(here, 'node.lock.json'), 'utf8'));
const asset = lock.assets[platform];
if (!asset) {
  console.error(`No pinned Node build for ${platform}.`);
  process.exit(1);
}
const marker = path.join(out, '.version');
if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === `${lock.version} ${platform}`) {
  console.error(`Node ${lock.version} (${platform}) already in ${out}`);
  process.exit(0);
}

const url = `https://nodejs.org/dist/${lock.version}/${asset.file}`;
console.error(`Downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`${res.status} ${url}`);
const bytes = Buffer.from(await res.arrayBuffer());
const digest = createHash('sha256').update(bytes).digest('hex');
if (digest !== asset.sha256) throw new Error(`Checksum mismatch for ${asset.file}: ${digest}`);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'statecraft-node-'));
const tarball = path.join(tmp, asset.file);
fs.writeFileSync(tarball, bytes);
execFileSync('tar', ['-xzf', tarball, '-C', tmp]);
const unpacked = path.join(tmp, asset.file.replace(/\.tar\.gz$/, ''));
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const keep of ['bin', 'lib', 'LICENSE']) {
  fs.cpSync(path.join(unpacked, keep), path.join(out, keep), { recursive: true, verbatimSymlinks: true });
}
// The desktop app copies this tree as a Tauri resource, which does not keep
// symlinks, and npm / npx ship as symlinks into lib/. Replace each with a
// two-line script that runs the same entry point with the bundled node.
for (const name of fs.readdirSync(path.join(out, 'bin'))) {
  const p = path.join(out, 'bin', name);
  if (!fs.lstatSync(p).isSymbolicLink()) continue;
  const target = path.relative(path.join(out, 'bin'), path.resolve(path.join(out, 'bin'), fs.readlinkSync(p)));
  fs.rmSync(p);
  fs.writeFileSync(p, `#!/bin/sh\nexec "$(dirname "$0")/node" "$(dirname "$0")/${target}" "$@"\n`, { mode: 0o755 });
}
fs.writeFileSync(marker, `${lock.version} ${platform}`);
fs.rmSync(tmp, { recursive: true, force: true });
console.error(`Node ${lock.version} → ${out}`);
