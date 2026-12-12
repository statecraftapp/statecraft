// Fails if the editor shell or the frame srcdoc builders name a public CDN.
//
// The editor must start with no internet access: a team server can run on a
// network that has none. React, the routing libraries, fonts and the Tailwind
// script are served from the page's own origin (vite.vendor-modules.ts,
// public/fonts/, public/vendor/). This check stops a CDN address coming back
// into the files that load them.
//
// Design-system peers still load from esm.sh, through `src/adapters/hostPeers.ts`
// and `src/adapters/resolverShared.ts`. Those files are not checked.
//
// Only addresses count (`//esm.sh`, `https://fonts.googleapis.com/...`).
// A comment that names a host in prose is allowed.
//
// Run `npm run check-no-cdn`. Part of `npm run check`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILES = [
  'index.html',
  'canvas.html',
  'src/ui/Root/global.css',
  ...fs
    .readdirSync(path.join(ROOT, 'src/components/frameHost'))
    .filter((f) => /^build\w*FrameSrcdoc\.ts$/.test(f))
    .map((f) => `src/components/frameHost/${f}`),
];

const HOSTS = [
  'esm.sh',
  'unpkg.com',
  'jsdelivr.net',
  'jsdelivr.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'fontshare.com',
  'cdn.tailwindcss.com',
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `//` then any subdomains then one of the hosts, ending at a host boundary.
const ADDRESS = new RegExp(
  `//(?:[a-z0-9-]+\\.)*(?:${HOSTS.map(escape).join('|')})(?![a-z0-9.-])`,
  'i',
);

const problems = [];
for (const rel of FILES) {
  const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
  lines.forEach((line, i) => {
    const m = ADDRESS.exec(line);
    if (m) problems.push(`${rel}:${i + 1}: ${m[0].slice(2)}`);
  });
}

if (problems.length > 0) {
  console.error('These files must not load anything from a public CDN:');
  for (const p of problems) console.error(`  ${p}`);
  console.error('Serve the file from the page origin instead (see vite.vendor-modules.ts and public/).');
  process.exit(1);
}
console.log(`✓ no CDN addresses in ${FILES.length} editor shell and frame files`);
