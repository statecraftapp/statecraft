#!/usr/bin/env node
// Generates Tauri v2's `latest.json` updater manifest dynamically from
// whichever signed desktop updater artifacts + `.sig` files exist in a
// release directory.
//
// Usage:
//   node scripts/release/build-latest-json.mjs \
//     --tag v3.6.0 \
//     --dir dist-release \
//     --out dist-release/latest.json \
//     [--notes "Release notes"]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TARGET_SPECS = [
  {
    target: 'darwin-aarch64',
    asset: 'Statecraft-macos-arm64.app.tar.gz',
    sig: 'Statecraft-macos-arm64.app.tar.gz.sig',
  },
  {
    target: 'darwin-x86_64',
    asset: 'Statecraft-macos-x64.app.tar.gz',
    sig: 'Statecraft-macos-x64.app.tar.gz.sig',
  },
  {
    target: 'linux-x86_64',
    asset: 'Statecraft-linux-x86_64.AppImage',
    sig: 'Statecraft-linux-x86_64.AppImage.sig',
  },
  {
    target: 'windows-x86_64',
    asset: 'Statecraft-windows-x86_64-setup.exe',
    sig: 'Statecraft-windows-x86_64-setup.exe.sig',
  },
];

export function buildLatestManifest({
  tag,
  dir,
  repo = 'statecraftapp/statecraft',
  notes = '',
  pubDate = new Date().toISOString(),
}) {
  const version = String(tag ?? '').replace(/^v/, '');
  if (!/^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$/.test(version)) {
    throw new Error(`Invalid release tag: ${JSON.stringify(tag)}`);
  }

  const platforms = {};
  for (const spec of TARGET_SPECS) {
    const assetPath = path.join(dir, spec.asset);
    const sigPath = path.join(dir, spec.sig);
    if (!fs.existsSync(sigPath)) continue;
    if (!fs.existsSync(assetPath)) {
      throw new Error(`Found signature ${spec.sig} but missing asset ${spec.asset} in ${dir}`);
    }
    const signature = fs.readFileSync(sigPath, 'utf8').trim();
    if (!signature) {
      throw new Error(`Signature file ${spec.sig} is empty`);
    }
    platforms[spec.target] = {
      signature,
      url: `https://github.com/${repo}/releases/download/v${version}/${spec.asset}`,
    };
  }

  if (Object.keys(platforms).length === 0) {
    return null;
  }

  return {
    version,
    notes,
    pub_date: pubDate,
    platforms,
  };
}

function main(argv) {
  const getArg = (flag) => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const tag = getArg('--tag');
  const dir = getArg('--dir');
  const out = getArg('--out');
  const notes = getArg('--notes') ?? '';

  if (!tag || !dir || !out) {
    console.error(
      'Usage: node scripts/release/build-latest-json.mjs --tag vX.Y.Z --dir <dir> --out <latest.json>',
    );
    process.exit(2);
  }

  const manifest = buildLatestManifest({ tag, dir, notes });
  if (!manifest) {
    console.log('No updater .sig artifacts found — skipping latest.json generation.');
    return;
  }
  fs.writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(
    `Wrote ${out} for v${manifest.version} with targets: ${Object.keys(manifest.platforms).join(', ')}`,
  );
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main(process.argv.slice(2));
}
