// Fails if the editor shell, the host peer list or a frame names a public CDN.
//
// The editor and its frames must work with no internet access: a team server
// can run on a network that has none. React, every other host peer, fonts and
// the Tailwind script are served from the page's own origin
// (vite.vendor-modules.ts, public/fonts/, public/vendor/). This check stops a
// CDN address coming back into the files that load them.
//
// It checks two things:
//   1. The source files below. Only addresses count (`//esm.sh`,
//      `https://fonts.googleapis.com/...`). A comment that names a host in
//      prose is allowed.
//   2. The srcdoc of a React frame and a Vue frame built from a sample design
//      system (scripts/no-cdn-sample-frames.ts). No CDN address may appear,
//      and every importmap entry must load from the page's own origin.
//
// `kind: npm` design systems and a design system's own `peers:` still load
// from esm.sh, through `src/adapters/resolverShared.ts`. That file is not
// checked.
//
// Run `npm run check-no-cdn`. Part of `npm run check`.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FILES = [
  'index.html',
  'canvas.html',
  'src/ui/Root/global.css',
  'src/adapters/hostPeers.ts',
  'src/adapters/host-peers.json',
  'vite.vendor-modules.ts',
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
  'cdnjs.cloudflare.com',
  'skypack.dev',
  'jspm.io',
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

// The frame builders are TypeScript that imports other modules without file
// extensions, so the sample runs under tsx, like the repo's other scripts.
const sample = JSON.parse(
  execFileSync('npx', ['tsx', 'scripts/no-cdn-sample-frames.ts'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }),
);
for (const [framework, srcdoc] of Object.entries(sample.frames)) {
  const label = `sample ${framework} frame`;
  srcdoc.split('\n').forEach((line, i) => {
    const m = ADDRESS.exec(line);
    if (m) problems.push(`${label}, line ${i + 1}: ${m[0].slice(2)}`);
  });
  const importmap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(srcdoc);
  if (!importmap) {
    problems.push(`${label}: no importmap`);
    continue;
  }
  const { imports } = JSON.parse(importmap[1]);
  for (const [specifier, url] of Object.entries(imports)) {
    if (!url.startsWith(`${sample.origin}/`)) problems.push(`${label}: ${specifier} loads from ${url}`);
  }
}

if (problems.length > 0) {
  console.error('These must not load anything from a public CDN or another site:');
  for (const p of problems) console.error(`  ${p}`);
  console.error(
    'Serve the file from the page origin instead. For a host peer, give it a vendorUrl in ' +
      'src/adapters/hostPeers.ts (see vite.vendor-modules.ts and public/).',
  );
  process.exit(1);
}
console.log(`✓ no CDN addresses in ${FILES.length} editor shell and frame files, or in the sample frames`);
