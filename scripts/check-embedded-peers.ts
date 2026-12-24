// `embeddedPeers.ts` must carry every specifier a `kind: live` bundle can emit
// as a bare import (issue #285).
//
// The render check the CLI ships is one self-contained `.mjs` inside a binary,
// so it has no `node_modules` to resolve from: every peer is compiled in, and
// `embeddedPeers.ts` is the list of what got compiled. The authority for what a
// bundle actually emits is `REACT_IDENTITY_EXTERNALS` / `VUE_IDENTITY_EXTERNALS`
// in `daemon/core/src/importer/bundler.rs`.
//
// A specifier added there and missed here fails at check time with a message
// about the worker's `node_modules` — which cannot be true of a binary that has
// none, so the reader is sent somewhere that does not exist. That is the whole
// reason this guard is worth its cost.
//
// It compares in one direction only. The embedded table may hold MORE than the
// externals list (`react/jsx-dev-runtime` is there because a development build
// emits it, and `@vue/runtime-core` is answered ahead of the table by
// `requireShim`), and carrying a peer nothing asks for costs bundle size and
// nothing else. Carrying one short is what breaks.

import { readFileSync } from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');

/** Pull a `const NAME: &[&str] = &[ "a", "b" ];` list out of the Rust source. */
function rustStringList(source: string, name: string): string[] {
  const start = source.indexOf(`const ${name}: &[&str] = &[`);
  if (start === -1) throw new Error(`could not find ${name} in bundler.rs`);
  const end = source.indexOf('];', start);
  if (end === -1) throw new Error(`unterminated ${name} in bundler.rs`);
  const body = source.slice(start, end);
  // Strip line comments first: the lists carry long rationale blocks, and a
  // comment mentioning a package in quotes would otherwise read as an entry.
  const code = body
    .split('\n')
    .map((l) => (l.trimStart().startsWith('//') ? '' : l))
    .join('\n');
  return [...code.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

const bundlerRs = readFileSync(
  path.join(repoRoot, 'daemon/core/src/importer/bundler.rs'),
  'utf8',
);
const identity = [
  ...rustStringList(bundlerRs, 'REACT_IDENTITY_EXTERNALS'),
  ...rustStringList(bundlerRs, 'VUE_IDENTITY_EXTERNALS'),
];

// Specifiers `requireShim` answers before it ever consults the table.
//
//   - `next/*` goes to `resolveNextShim` in `peerShims.ts`. The real Next
//     packages only work inside `next dev` / `next build`, so there is nothing
//     to embed.
//   - The Vue runtime trio goes to the harness's single `vueRuntime`, and has
//     to: Vue's vnode markers are `Symbol()` rather than `Symbol.for()`, so
//     vnodes minted by one runtime copy are silently refused by another. A
//     table entry for these would be dead weight at best and a second instance
//     at worst.
const answeredElsewhere = new Set([
  ...identity.filter((s) => s.startsWith('next/')),
  'vue',
  '@vue/runtime-dom',
  '@vue/runtime-core',
]);

const { EMBEDDED_PEER_SPECIFIERS } = (await import(
  path.join(repoRoot, 'services/journey-worker/src/embeddedPeers.ts')
)) as { EMBEDDED_PEER_SPECIFIERS: readonly string[] };
const embedded = new Set(EMBEDDED_PEER_SPECIFIERS);

const missing = identity.filter(
  (s) => !embedded.has(s) && !answeredElsewhere.has(s),
);

if (missing.length > 0) {
  console.error(
    `✗ embeddedPeers.ts is short ${missing.length} specifier(s) the build externalises:`,
  );
  for (const m of missing) console.error(`    ${m}`);
  console.error(
    '\n  Add each to TABLE in services/journey-worker/src/embeddedPeers.ts, then\n' +
      '  `npm run build:render-check` and commit the .mjs.',
  );
  process.exit(1);
}

console.log(
  `check-embedded-peers: ok (${identity.length} externalised, ${embedded.size} embedded, ` +
    `${answeredElsewhere.size} answered by peerShims)`,
);
