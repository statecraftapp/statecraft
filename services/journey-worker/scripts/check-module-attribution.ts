/**
 * Pin the render harness's ability to name the module that threw (issue #257).
 *
 * A brownfield app routinely calls a store or builds a router in a module
 * body. That is safe in the app, where `main.ts` installs the plugin before
 * the module is first imported, and fatal in a bundle, which evaluates its
 * whole module graph on import. The throw lands at bundle load, before any
 * component renders, and the message on its own
 * (`Cannot read properties of undefined (reading '_s')`) names neither a file
 * nor a library. The offending call is routinely several imports away from any
 * component the manifest lists, so "which module" is the entire question.
 *
 * Three things have to hold at once for the harness to answer it, and each is
 * a one-line edit away from silently disappearing:
 *
 *   1. Modules are compiled with `vm.compileFunction` under their real path.
 *      `new Function` reports `<anonymous>` at a line offset by its own
 *      wrapper, giving no filename and the wrong line.
 *   2. Babel is handed the build's map as `inputSourceMap`, so its ESM→CJS
 *      output map composes through to the repo's own sources. Without it a
 *      frame maps only as far as a column in an emitted chunk.
 *   3. The daemon builds `--build-only --emit-bundle` with `build.sourcemap`,
 *      which puts the map on disk in the first place. This script cannot see
 *      the daemon, so it supplies its own maps; the Rust side is covered by
 *      `cargo test -p statecraft-sync-core`.
 *
 * The fixtures are Babel-transformed sources with their own maps, which is the
 * same shape Vite emits: an entry, a sibling chunk, a throw raised inside a
 * vendored library but caused by the repo's own module scope, and a healthy
 * control that must still load. The vendored case decides whether the report
 * is usable. A module-scope Pinia call throws inside Pinia, so the top frame
 * names `node_modules/…/pinia.mjs` while the line anyone can act on is the
 * caller's. The control covers the last case: attribution must not break
 * ordinary bundles.
 *
 * Run `npx tsx services/journey-worker/scripts/check-module-attribution.ts`.
 * Part of `npm run check`.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import babel from '@babel/standalone';
import { renderDsComponents } from '../src/renderHarness';

const failures: string[] = [];
const fail = (msg: string) => failures.push(msg);

/** Emit one built file plus its sibling `.map`, the way a Vite lib build does. */
function emit(path: string, source: string, originalFilename: string): void {
  const out = babel.transform(source, {
    presets: [['env', { targets: { node: '20' }, modules: false }]],
    filename: originalFilename,
    sourceMaps: true,
  });
  if (!out.code) throw new Error(`fixture ${path} produced no code`);
  writeFileSync(path, `${out.code}\n//# sourceMappingURL=${basename(path)}.map\n`);
  // Babel records `sources` as a basename; Vite writes the whole path it
  // resolved the module from (`../src/foo.ts`, `node_modules/.pnpm/…`).
  // Restate it, or the fixtures cannot exercise the node_modules rule that an
  // actual bundle depends on.
  writeFileSync(`${path}.map`, JSON.stringify({ ...out.map, sources: [originalFilename] }));
}

const root = mkdtempSync(join(tmpdir(), 'sc-module-attribution-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

// 1. Entry throws in its own module body: v3-admin-vite's `useDevice.ts:4`.
const entryDir = join(root, 'entry');
mkdirSync(entryDir);
emit(
  join(entryDir, 'bundle.js'),
  'const store = undefined;\nexport const device = store.width;\nexport const Thing = () => null;\n',
  'src/common/composables/useDevice.ts',
);

// 2. A sibling chunk throws: vue3-element-admin's router, reached through a
//    store barrel. The entry's own frame is innocent and must not be blamed.
const chunkDir = join(root, 'chunk');
mkdirSync(join(chunkDir, 'assets'), { recursive: true });
emit(
  join(chunkDir, 'assets', 'permission-abc123.js'),
  'const pinia = undefined;\nexport const perms = pinia.state;\n',
  'src/stores/permission.ts',
);
emit(
  join(chunkDir, 'bundle.js'),
  "export { perms } from './assets/permission-abc123.js';\nexport const Thing = () => null;\n",
  'src/index.ts',
);

// 3. The throw happens inside a vendored library, called from the repo's own
//    module scope, which is the shape of a Pinia store call. The top frame is
//    Pinia's; the useful one is the caller's.
const vendorDir = join(root, 'vendor');
mkdirSync(join(vendorDir, 'assets'), { recursive: true });
emit(
  join(vendorDir, 'assets', 'pinia-abc123.js'),
  'export function useAppStore() {\n  const active = undefined;\n  return active._s;\n}\n',
  'node_modules/.pnpm/pinia@3.0.4/node_modules/pinia/dist/pinia.mjs',
);
emit(
  join(vendorDir, 'bundle.js'),
  "import { useAppStore } from './assets/pinia-abc123.js';\nconst store = useAppStore();\nexport const Thing = () => store;\n",
  'src/common/composables/useDevice.ts',
);

// 4. Control: a bundle that is simply fine.
const okDir = join(root, 'ok');
mkdirSync(okDir);
emit(join(okDir, 'bundle.js'), 'export const Thing = () => null;\n', 'src/index.ts');

const render = (dir: string) =>
  renderDsComponents({
    framework: 'react',
    bundleJsPath: join(dir, 'bundle.js'),
    components: [{ name: 'Thing', snippet: '<Thing />' }],
  });

const entryRun = await render(entryDir);
// Check file and line only. The column is the mapped position of the failing
// expression and is not worth pinning to the byte.
if (!entryRun.fatal?.module?.startsWith('src/common/composables/useDevice.ts:2:')) {
  fail(
    'a throw in the entry module body must be attributed to the original source, got ' +
      `${entryRun.fatal?.module ?? '(nothing)'} — message: ${entryRun.fatal?.message ?? '(none)'}`,
  );
}
if (!entryRun.results.every((r) => r.error?.category === 'bundle_load_failed')) {
  fail('a module-evaluation throw must be categorised bundle_load_failed for every component');
}
if (!entryRun.results.every((r) => r.error?.module === entryRun.fatal?.module)) {
  fail('the fanned-out per-component errors must carry the same attribution as `fatal`');
}

const chunkRun = await render(chunkDir);
if (!chunkRun.fatal?.module?.startsWith('src/stores/permission.ts:2:')) {
  fail(
    'a throw in a lazily-resolved sibling chunk must name that chunk\'s original source, got ' +
      `${chunkRun.fatal?.module ?? '(nothing)'} — message: ${chunkRun.fatal?.message ?? '(none)'}`,
  );
}

const vendorRun = await render(vendorDir);
if (!vendorRun.fatal?.module?.startsWith('src/common/composables/useDevice.ts:2:')) {
  fail(
    'the first frame OUTSIDE node_modules must win — naming the library that threw is accurate and ' +
      `useless. Got ${vendorRun.fatal?.module ?? '(nothing)'}`,
  );
}

const okRun = await render(okDir);
if (!okRun.ok) {
  fail(
    'a healthy bundle must still load and render — attribution must not cost ordinary bundles ' +
      `anything. Got: ${JSON.stringify(okRun.results)}`,
  );
}

if (failures.length > 0) {
  console.error('check-module-attribution FAILED:\n');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('check-module-attribution: 4 fixtures OK');
