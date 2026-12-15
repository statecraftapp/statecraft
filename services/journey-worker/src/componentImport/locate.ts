// Locate a design-system component's real source file (issue #164).
//
// The inline prompt takes `sourcePath` + `source` as inputs: the worker finds
// and reads the file, the agent restructures it. That split is deliberate. The
// file we read is also what lands in `baseSource`, the "before" the export agent
// later patches against, so it has to be a fact we recorded rather than
// something a model reported about itself.
//
// Everything here goes through the `FileSource` seam, so it behaves identically
// for a GitHub clone (`LocalFsSource`) and for a folder-imported system served
// off the user's own machine over the #223 relay (`RemoteSocketSource`). That
// is why issue #244's inline half needs no separate code path.

import { readFileSync } from 'node:fs';
import type { FileSource } from '../fileSource.js';

// Extensions a React or Vue component can be written in, most likely first.
// The daemon's search by name reads the same file, so the worker and the
// computer agree on which files can be a component.
const COMPONENT_EXTENSIONS: string[] = JSON.parse(
  readFileSync(new URL('./componentExtensions.json', import.meta.url), 'utf8'),
);

// Files that are a component's neighbours rather than the component: a barrel
// re-export, or a test/story that mentions the name far more often than the
// implementation does.
const BARREL_BASENAMES = new Set(['index', 'main']);
const NON_SOURCE_MARKERS = [
  '.test.', '.spec.', '.stories.', '.story.', '__tests__/', '__mocks__/', '.d.ts',
];

export interface LocatedComponent {
  path: string;
  source: string;
  /** How we found it, recorded on the run so a bad locate is diagnosable. */
  via: 'filename' | 'declaration' | 'barrel';
}

function isNonSource(rel: string): boolean {
  const lower = rel.toLowerCase();
  return NON_SOURCE_MARKERS.some((m) => lower.includes(m));
}

/**
 * True if `source` declares `name`, rather than merely mentioning it.
 *
 * Deliberately not a parse. We are choosing between a handful of candidate
 * files we already have in hand, and the worst a regex can do here is pick the
 * wrong file, which the caller surfaces to the user. Nothing is executed. A
 * real parse would need per-framework ASTs for a decision this coarse.
 */
function declaresComponent(source: string, name: string): boolean {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [
    // export const Button = / export function Button( / export class Button
    new RegExp(`export\\s+(const|let|var|function|class|abstract\\s+class)\\s+${n}\\b`),
    // const Button = styled.button`` / function Button(
    new RegExp(`(const|let|var|function|class)\\s+${n}\\s*[=(:<]`),
    // export default function Button(
    new RegExp(`export\\s+default\\s+(function|class)\\s+${n}\\b`),
    // export { Button }: a barrel, but a positive signal when nothing better exists
    new RegExp(`export\\s*\\{[^}]*\\b${n}\\b[^}]*\\}`),
  ].some((re) => re.test(source));
}

/** `export { Button } from './Button'` / `export * from './Button'` targets. */
function reExportTargets(source: string, name: string): string[] {
  const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const out: string[] = [];
  const named = new RegExp(
    `export\\s*\\{[^}]*\\b${n}\\b[^}]*\\}\\s*from\\s*['"]([^'"]+)['"]`,
    'g',
  );
  const star = /export\s*\*\s*(?:as\s+\w+\s*)?from\s*['"]([^'"]+)['"]/g;
  for (const re of [named, star]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) out.push(m[1]);
  }
  return out;
}

/** Resolve a relative import specifier against the importing file's directory. */
function resolveSpecifier(fromRel: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null; // package import; not ours to follow
  const dir = fromRel.split('/').slice(0, -1);
  for (const part of spec.split('/')) {
    if (part === '.' || part === '') continue;
    if (part === '..') dir.pop();
    else dir.push(part);
  }
  return dir.join('/');
}

/** Candidate files for a resolved, extensionless module path. */
function candidatesFor(base: string): string[] {
  const out: string[] = [];
  for (const ext of COMPONENT_EXTENSIONS) out.push(`${base}.${ext}`);
  for (const ext of COMPONENT_EXTENSIONS) out.push(`${base}/index.${ext}`);
  return out;
}

/**
 * Find the file that defines `componentName`.
 *
 * Three strategies, cheapest and most-certain first:
 *
 * 1. By filename: `Button.tsx`, `Button/Button.tsx`, `Button/index.tsx`. This
 *    is the common case in a component library, and it costs one glob over the
 *    manifest.
 * 2. By declaration: read the remaining candidates and keep one that declares
 *    the name. Catches `primitives.tsx` holding several.
 * 3. Through a barrel: if what we found only re-exports the name, follow the
 *    specifier one hop. A DS entry point is usually `index.ts`, so without this
 *    the "source" would be a single `export {} from` line and the export
 *    agent's `baseSource` would be worthless.
 *
 * Returns null rather than guessing. The caller fails the run with a message
 * naming the component, so a designer never ends up editing the wrong file.
 */
export async function locateComponentSource(
  source: FileSource,
  componentName: string,
): Promise<LocatedComponent | null> {
  const name = componentName.trim();
  if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) return null;

  const exts = `{${COMPONENT_EXTENSIONS.join(',')}}`;
  const sourcesOnly = (paths: string[]) => paths.filter((p) => !isNonSource(p));

  const basename = (p: string) => p.split('/').pop() ?? p;
  const stem = (p: string) => basename(p).replace(/\.[^.]+$/, '');

  // -- 1. by filename --------------------------------------------------------
  // Listed by name, not filtered from a listing of every file: one listing
  // stops at a fixed number of matches, and a large repository has more
  // source files than that.
  // `**/Button.tsx` also matches `IconButton.tsx`, so check the name again.
  const byName = sourcesOnly(await source.listPaths(`**/${name}.${exts}`)).filter((p) => stem(p) === name);
  // Preference order is `Button/Button.tsx`, then `Button.tsx`, then
  // `Button/index.tsx`. A directory named after the component is the strongest
  // signal a library gives us, and index files are barrels more often than
  // implementations.
  const dirMatch = sourcesOnly(
    await source.listPaths(`**/${name}/{${[...BARREL_BASENAMES].join(',')}}.${exts}`),
  ).filter((p) => p.split('/').slice(-2, -1)[0] === name);
  for (const cand of [...byName, ...dirMatch]) {
    const text = await source.readRaw(cand);
    if (!text) continue;
    if (declaresComponent(text, name)) {
      const followed = await followBarrel(source, cand, text, name);
      return followed ?? { path: cand, source: text, via: 'filename' };
    }
  }

  // -- 2. by declaration -----------------------------------------------------
  // Bounded, because reading a whole monorepo is slow over the relay, where
  // every miss is a home-internet round-trip. Files whose name is at least a
  // prefix of the component come first, then the rest of the tree.
  const all = sourcesOnly(await source.listPaths(`**/*.${exts}`));
  const rest = all.filter((p) => !byName.includes(p) && !dirMatch.includes(p));
  const likely = rest.filter((p) => stem(p).toLowerCase().includes(name.toLowerCase()));
  const ordered = [...likely, ...rest.filter((p) => !likely.includes(p))].slice(0, 400);
  for (const cand of ordered) {
    const text = await source.readRaw(cand);
    if (!text) continue;
    if (declaresComponent(text, name)) {
      const followed = await followBarrel(source, cand, text, name);
      return followed ?? { path: cand, source: text, via: 'declaration' };
    }
  }

  return null;
}

/**
 * If `text` only re-exports `name`, follow it one hop and return the real file.
 * Returns null when `text` is already the implementation (the common case), so
 * callers can treat null as "keep what you have".
 *
 * One hop only. Barrels chain, but each extra hop is another round-trip over
 * the relay for a diminishing chance of being right, and a wrong deep-follow is
 * harder to diagnose than a shallow miss.
 */
async function followBarrel(
  source: FileSource,
  fromRel: string,
  text: string,
  name: string,
): Promise<LocatedComponent | null> {
  // A file that both declares the component and re-exports it is the
  // implementation.
  const declaresLocally = new RegExp(
    `(export\\s+)?(const|let|var|function|class)\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[=(:<]`,
  ).test(text);
  if (declaresLocally) return null;

  for (const spec of reExportTargets(text, name)) {
    const base = resolveSpecifier(fromRel, spec);
    if (!base) continue;
    for (const cand of candidatesFor(base)) {
      if (isNonSource(cand)) continue;
      const inner = await source.readRaw(cand);
      if (inner && declaresComponent(inner, name)) {
        return { path: cand, source: inner, via: 'barrel' };
      }
    }
  }
  return null;
}
