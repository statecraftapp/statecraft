// Download a published bundle and the chunks it imports, so the render
// harness can load them from disk.
//
// A code-split bundle's entry imports its chunks by relative address, such as
// `./assets/rolldown-runtime-X.js`. The canvas and Play load the entry by URL,
// so the browser resolves each chunk against the entry's own address. The
// harness evaluates modules synchronously from files, so the chunks are
// fetched first, resolved the same way, and written into a folder that keeps
// their paths.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Most files fetched for one bundle. A bundle with more fails to load. */
const MAX_FILES = 2_000;
/** Most bytes fetched for one bundle, entry included. */
const MAX_BYTES = 200 * 1024 * 1024;

/**
 * The relative module addresses a module's text imports: static `import` and
 * `export … from`, side-effect `import "./x"`, and dynamic `import("./x")`.
 * Bare package names are not included.
 */
export function relativeImports(source: string): string[] {
  const found = new Set<string>();
  const pattern = /(?:\bimport|\bfrom)\s*\(?\s*(["'`])(\.\.?\/[^"'`\s]+)\1/g;
  for (const m of source.matchAll(pattern)) found.add(m[2]);
  return [...found];
}

type FetchText = (url: string) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/**
 * Write the entry and every chunk it reaches into `destDir`, each at its URL
 * path under the folder. Only chunks on the entry's own origin are fetched.
 * Returns the entry's path on disk.
 *
 * A chunk that cannot be fetched is skipped, so the harness reports the
 * missing file when the bundle asks for it.
 *
 * `alsoFetch` lists more files, by address relative to the entry, that the
 * entry does not import, such as the bundle's own React under `peers/`. Each
 * one the server has is written with the chunks it imports. One the server
 * does not have is left out.
 */
export async function saveBundleTree(args: {
  entryUrl: string;
  entryText: string;
  destDir: string;
  fetchText?: FetchText;
  alsoFetch?: string[];
}): Promise<string> {
  const fetchText: FetchText = args.fetchText ?? ((url) => fetch(url));
  const entry = new URL(args.entryUrl);
  // The path stays URL-encoded, so an encoded `/` cannot climb out of `destDir`.
  const pathOnDisk = (url: URL) => {
    const file = join(args.destDir, url.pathname);
    if (!file.startsWith(join(args.destDir, '/'))) throw new Error(`Chunk address ${url.href} is outside the bundle.`);
    return file;
  };

  let bytes = args.entryText.length;
  let files = 1;
  const seen = new Set<string>([entry.origin + entry.pathname]);
  const entryPath = pathOnDisk(entry);
  await mkdir(dirname(entryPath), { recursive: true });
  await writeFile(entryPath, args.entryText);

  const queue: Array<{ from: URL; text: string }> = [{ from: entry, text: args.entryText }];
  // The extra files are read as if the entry imported them.
  const extra = (args.alsoFetch ?? []).filter((spec) => spec.startsWith('./') || spec.startsWith('../'));
  let first = true;
  while (queue.length > 0) {
    const { from, text } = queue.shift()!;
    const specs = first ? [...relativeImports(text), ...extra] : relativeImports(text);
    first = false;
    for (const spec of specs) {
      const url = new URL(spec, from);
      url.search = '';
      url.hash = '';
      const key = url.origin + url.pathname;
      if (url.origin !== entry.origin || seen.has(key)) continue;
      seen.add(key);
      if (++files > MAX_FILES) {
        throw new Error(`Bundle has more than ${MAX_FILES} chunks. The render check cannot load it.`);
      }
      const res = await fetchText(url.href);
      if (!res.ok) continue;
      const body = await res.text();
      bytes += body.length;
      if (bytes > MAX_BYTES) {
        throw new Error(`Bundle and its chunks are larger than ${MAX_BYTES} bytes. The render check cannot load it.`);
      }
      const file = pathOnDisk(url);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, body);
      queue.push({ from: url, text: body });
    }
  }
  return entryPath;
}
