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

/** Candidate files for a resolved module path (with or without extension). */
function candidatesFor(base: string): string[] {
  const out: string[] = [];
  if (COMPONENT_EXTENSIONS.some((ext) => base.endsWith(`.${ext}`))) {
    out.push(base);
  }
  for (const ext of COMPONENT_EXTENSIONS) out.push(`${base}.${ext}`);
  for (const ext of COMPONENT_EXTENSIONS) out.push(`${base}/index.${ext}`);
  return out;
}

function toKebabCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}

interface ManifestEntryHint {
  entryPath?: string;
  entrySource?: string;
  aliases: Array<{ name: string; path: string }>;
}

function parseManifestHint(yamlText: string): ManifestEntryHint {
  const aliases: Array<{ name: string; path: string }> = [];
  const aliasBlock = /^aliases:\s*\n((?:[ \t]+.*\n?)*)/m.exec(yamlText)?.[1] ?? '';
  const aliasItems = aliasBlock.split(/\n[ \t]*-[ \t]+/);
  for (const item of aliasItems) {
    const n = /(?:^|\n)[ \t]*(?:-[ \t]+)?name:\s*['"]?([^'"\n#]+)['"]?/.exec(item)?.[1]?.trim();
    const p = /(?:^|\n)[ \t]*(?:-[ \t]+)?path:\s*['"]?([^'"\n#]+)['"]?/.exec(item)?.[1]?.trim();
    if (n && p) aliases.push({ name: n, path: p });
  }
  const entryMatch = /^\s+entry:\s*['"]?([^'"\n#]+)['"]?/m.exec(yamlText)?.[1]?.trim();
  let entrySource: string | undefined;
  const esHeader = /^([ \t]+)entrySource:\s*[|>][-+]?\s*\n/m.exec(yamlText);
  if (esHeader) {
    const indent = esHeader[1].length;
    const rest = yamlText.slice(esHeader.index + esHeader[0].length).split('\n');
    const lines: string[] = [];
    for (const line of rest) {
      if (line.trim() === '') {
        lines.push('');
        continue;
      }
      const lead = /^([ \t]*)/.exec(line)?.[1]?.length ?? 0;
      if (lead <= indent) break;
      lines.push(line);
    }
    entrySource = lines.join('\n');
  }
  return { entryPath: entryMatch, entrySource, aliases };
}

function applyPathAliases(aliases: Array<{ name: string; path: string }>, spec: string): string | null {
  let best: { len: number; out: string } | null = null;
  for (const { name, path: target } of aliases) {
    let rest: string | null = null;
    if (spec === name) rest = '';
    else if (name.endsWith('/') && spec.startsWith(name)) rest = spec.slice(name.length);
    else if (spec.startsWith(`${name}/`)) rest = spec.slice(name.length + 1);
    if (rest === null) continue;
    const base = target.replace(/\/+$/, '');
    const out = rest ? `${base}/${rest}` : base;
    if (!best || name.length > best.len) best = { len: name.length, out };
  }
  return best?.out ?? null;
}

/** Direct re-export match for `exportedName` in a barrel (`export { X }`, `export { A as X }`, `export { default as X }`). */
function directReExportOf(barrelText: string, exportedName: string): { spec: string; inner: string } | null {
  const re = /export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(barrelText)) !== null) {
    const list = m[1];
    const spec = m[2];
    for (const raw of list.split(',')) {
      const cleaned = raw.replace(/\btype\s+/, '').trim();
      if (!cleaned) continue;
      const asMatch = /^([A-Za-z_$][\w$]*|default)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(cleaned);
      if (asMatch) {
        if (asMatch[2] === exportedName) return { spec, inner: asMatch[1] };
      } else if (cleaned === exportedName) {
        return { spec, inner: exportedName };
      }
    }
  }
  return null;
}

async function locateFromManifestEntry(
  source: FileSource,
  name: string,
): Promise<{ result: LocatedComponent | null; fromPackage: boolean }> {
  const yaml = (await source.readRaw('statecraft.yaml')) ?? (await source.readRaw('statecraft.yml'));
  if (!yaml) return { result: null, fromPackage: false };
  const hint = parseManifestHint(yaml);
  let barrelText = hint.entrySource ?? null;
  let fromRel = 'statecraft.yaml';
  if (!barrelText && hint.entryPath) {
    const cleanEntry = hint.entryPath.replace(/^\.\//, '');
    barrelText = await source.readRaw(cleanEntry);
    fromRel = cleanEntry;
  }
  if (!barrelText) return { result: null, fromPackage: false };

  const direct = directReExportOf(barrelText, name);
  if (!direct) return { result: null, fromPackage: false };
  const aliased = applyPathAliases(hint.aliases, direct.spec);
  const resolvedSpec = aliased ? (aliased.startsWith('.') ? aliased : `./${aliased.replace(/^\/+/, '')}`) : direct.spec;
  const base = aliased ? resolveSpecifier('statecraft.yaml', resolvedSpec) : resolveSpecifier(fromRel, resolvedSpec);
  if (!base) {
    // Bare package specifier (e.g. `@mantine/core`), not a local file.
    return { result: null, fromPackage: true };
  }
  for (const cand of candidatesFor(base)) {
    if (isNonSource(cand)) continue;
    const text = await source.readRaw(cand);
    if (!text) continue;
    if (direct.inner !== 'default') {
      const followed = await followBarrel(source, cand, text, direct.inner);
      if (followed) return { result: followed, fromPackage: false };
    }
    return { result: { path: cand, source: text, via: 'barrel' }, fromPackage: false };
  }
  return { result: null, fromPackage: false };
}

/**
 * Find the file that defines `componentName`.
 *
 * Four strategies, cheapest and most-certain first:
 *
 * 0. From `statecraft.yaml`'s `build.entrySource` or `build.entry`: follows the
 *    exact re-export specifier (including `default as Alias` and kebab-case
 *    files) and stops immediately when the export comes from an npm package.
 * 1. By filename: `Button.tsx`, `button.tsx` / `status-pill.tsx`,
 *    `Button/Button.tsx`, `Button/index.tsx`.
 * 2. By declaration: read the remaining candidates and keep one that declares
 *    the name. Catches `primitives.tsx` holding several.
 * 3. Through a barrel: if what we found only re-exports the name, follow the
 *    specifier one hop.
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

  const fromManifest = await locateFromManifestEntry(source, name);
  if (fromManifest.fromPackage) return null;
  if (fromManifest.result) return fromManifest.result;

  const exts = `{${COMPONENT_EXTENSIONS.join(',')}}`;
  const sourcesOnly = (paths: string[]) => paths.filter((p) => !isNonSource(p));

  const basename = (p: string) => p.split('/').pop() ?? p;
  const stem = (p: string) => basename(p).replace(/\.[^.]+$/, '');
  const kebab = toKebabCase(name);

  // -- 1. by filename --------------------------------------------------------
  // Listed by name, not filtered from a listing of every file: one listing
  // stops at a fixed number of matches, and a large repository has more
  // source files than that.
  // `**/Button.tsx` also matches `IconButton.tsx`, so check the name again.
  const byName = sourcesOnly(await source.listPaths(`**/${name}.${exts}`)).filter((p) => stem(p) === name);
  const byKebab =
    kebab !== name
      ? sourcesOnly(await source.listPaths(`**/${kebab}.${exts}`)).filter((p) => stem(p) === kebab)
      : [];
  // Preference order is `Button/Button.tsx`, then `Button.tsx`, then
  // `status-pill.tsx`, then `Button/index.tsx`.
  const dirMatch = sourcesOnly(
    await source.listPaths(`**/${name}/{${[...BARREL_BASENAMES].join(',')}}.${exts}`),
  ).filter((p) => p.split('/').slice(-2, -1)[0] === name);
  for (const cand of [...byName, ...byKebab, ...dirMatch]) {
    const text = await source.readRaw(cand);
    if (!text) continue;
    if (declaresComponent(text, name)) {
      const followed = await followBarrel(source, cand, text, name);
      return followed ?? { path: cand, source: text, via: 'filename' };
    }
  }

  // -- 2. by declaration -----------------------------------------------------
  // Bounded, because reading a whole monorepo is slow over the relay, where
  // every miss is a home-internet round-trip. Files whose normalized stem
  // contains the component name come first, then the rest of the tree.
  const all = sourcesOnly(await source.listPaths(`**/*.${exts}`));
  const seenFirst = new Set([...byName, ...byKebab, ...dirMatch]);
  const rest = all.filter((p) => !seenFirst.has(p));
  const normName = name.toLowerCase();
  const likely = rest.filter((p) => stem(p).replace(/[-_]/g, '').toLowerCase().includes(normName));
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
