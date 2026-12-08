// Fetch, verify and unpack the pinned Convex backend binary.
//
// Downloaded once per pinned tag into `<dataDir>/bin/<tag>/` and reused after
// that, so only the first start needs a network connection. The zip is checked
// against the digest in `backend.lock.json` before it is unpacked; a mismatch
// deletes the download and refuses to start rather than running an unverified
// binary.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { platformKey } from './paths.mjs';

export async function ensureBackendBinary(binDir, lock, log) {
  const key = platformKey();
  const asset = lock.assets[key];
  if (!asset) {
    throw new Error(
      `No Convex backend build for ${key}. Supported: ${Object.keys(lock.assets).join(', ')}.`,
    );
  }
  const dir = path.join(binDir, lock.tag);
  const exe = path.join(dir, process.platform === 'win32' ? 'convex-local-backend.exe' : 'convex-local-backend');
  if (fs.existsSync(exe)) return exe;

  fs.mkdirSync(dir, { recursive: true });
  const url = `https://github.com/${lock.repo}/releases/download/${lock.tag}/${asset.file}`;
  log(`Downloading the Convex backend (${lock.tag}, about 60 MB). This happens once.`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== asset.sha256) {
    throw new Error(
      `The downloaded backend does not match its pinned checksum (expected ${asset.sha256}, got ${digest}). Not running it.`,
    );
  }
  const zip = path.join(dir, asset.file);
  fs.writeFileSync(zip, bytes);
  const unzip =
    process.platform === 'win32'
      ? spawnSync('tar', ['-xf', zip, '-C', dir], { stdio: 'inherit' })
      : spawnSync('unzip', ['-o', '-q', zip, '-d', dir], { stdio: 'inherit' });
  fs.rmSync(zip, { force: true });
  if (unzip.status !== 0 || !fs.existsSync(exe)) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(`Could not unpack ${asset.file}. Is \`unzip\` installed?`);
  }
  fs.chmodSync(exe, 0o755);
  return exe;
}
