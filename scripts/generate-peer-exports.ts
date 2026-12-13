// Record what each pinned peer URL actually exports.
//
// Issue #275, second cause. A bundle that writes `import { useState } from
// 'vue'` builds green and is dead at load: the browser refuses the whole module
// with "'vue' does not provide an export named 'useState'", and nothing between
// the build and that console line used to report it. Deciding whether a name
// exists needs the pin's export list, which has to be read and written down.
// A `/vendor/` pin is built here from node_modules, the same way the editor
// build makes it. A pin on another site is fetched.
//
// Output: `src/adapters/peerExports.json`, read by the bundle-load check
// (`scripts/bundleLoadCheck.ts`) and verified against the pins by
// `scripts/check-peer-parity.ts`. Regenerate with
// `npm run generate:peer-exports` whenever a pin in `src/adapters/hostPeers.ts`
// moves.
//
// It follows `export *`, deliberately diverging from `bodyHasDefaultExport` in
// check-peer-parity.ts, which must not follow it. A star re-export never
// carries `default`, which is the mechanism of issue #262 and why the default
// question stops at the first module. Named exports do propagate through a
// star, so the name question keeps going.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';
import { HOST_PEERS, buildImportmapEntries } from '../src/adapters/hostPeers';
import { buildVendorModules } from '../vite.vendor-modules';

/** Browser importmap resolution: exact key wins, else longest `/` prefix. */
function resolveInImportmap(spec: string, imports: Record<string, string>): string | null {
  if (spec in imports) return imports[spec];
  const prefix = Object.keys(imports)
    .filter((k) => k.endsWith('/') && spec.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return prefix === undefined ? null : imports[prefix] + spec.slice(prefix.length);
}

/** How many `export *` hops we will follow before giving up. */
const MAX_STAR_HOPS = 4;

interface ModuleExports {
  names: Set<string>;
  stars: string[];
}

/** Parse one module body for the names it exports and the stars it re-exports. */
function readExports(body: string, url: string): ModuleExports {
  const names = new Set<string>();
  const stars: string[] = [];
  const ast = parse(body, { sourceType: 'module', errorRecovery: true });
  for (const node of ast.program.body) {
    if (node.type === 'ExportDefaultDeclaration') {
      names.add('default');
    } else if (node.type === 'ExportAllDeclaration') {
      stars.push(new URL(node.source.value, url).toString());
    } else if (node.type === 'ExportNamedDeclaration') {
      for (const sp of node.specifiers) {
        if (sp.type === 'ExportSpecifier') {
          names.add(sp.exported.type === 'Identifier' ? sp.exported.name : sp.exported.value);
        } else if (sp.type === 'ExportDefaultSpecifier') {
          names.add('default');
        } else if (sp.type === 'ExportNamespaceSpecifier') {
          names.add(sp.exported.name);
        }
      }
      const decl = node.declaration;
      if (decl) {
        if (decl.type === 'VariableDeclaration') {
          for (const d of decl.declarations) {
            if (d.id.type === 'Identifier') names.add(d.id.name);
          }
        } else if ('id' in decl && decl.id && decl.id.type === 'Identifier') {
          names.add(decl.id.name);
        }
      }
    }
  }
  return { names, stars };
}

async function exportsOf(url: string): Promise<string[]> {
  const collected = new Set<string>();
  const seen = new Set<string>();
  let frontier = [url];
  for (let hop = 0; hop <= MAX_STAR_HOPS && frontier.length > 0; hop += 1) {
    const next: string[] = [];
    for (const u of frontier) {
      if (seen.has(u)) continue;
      seen.add(u);
      const res = await fetch(u);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${u}`);
      const { names, stars } = readExports(await res.text(), u);
      for (const n of names) collected.add(n);
      next.push(...stars);
    }
    frontier = next;
  }
  if (frontier.length > 0) {
    throw new Error(`${url}: still had star re-exports after ${MAX_STAR_HOPS} hops`);
  }
  return [...collected].sort();
}

/**
 * Names a /vendor/ file exports. The file is built here from node_modules, the
 * same way the editor build makes it. A star re-export names a bare
 * specifier, which resolves through the importmap to another vendor file.
 */
function vendorExportsOf(
  url: string,
  files: Map<string, string>,
  imports: Record<string, string>,
  seen = new Set<string>(),
): string[] {
  if (seen.has(url)) return [];
  seen.add(url);
  const body = files.get(url);
  if (body === undefined) throw new Error(`${url}: no such /vendor/ file`);
  const { names, stars } = readExports(body, `http://vendor.invalid${url}`);
  const out = new Set(names);
  for (const star of stars) {
    const spec = star.startsWith('http://vendor.invalid/') ? star.slice('http://vendor.invalid'.length) : star;
    const next = resolveInImportmap(spec, imports) ?? spec;
    for (const n of vendorExportsOf(next, files, imports, seen)) if (n !== 'default') out.add(n);
  }
  return [...out].sort();
}

async function main(): Promise<void> {
  const table: Record<string, string[]> = {};
  const seen = new Set<string>();
  const vendor = await buildVendorModules();
  for (const framework of ['react', 'vue'] as const) {
    const imports = buildImportmapEntries(framework);
    for (const entry of HOST_PEERS[framework]) {
      const spec = entry.externalSpec;
      if (spec === null || seen.has(spec)) continue;
      const url = resolveInImportmap(spec, imports);
      if (url === null) continue;
      seen.add(spec);
      if (url.startsWith('/vendor/')) {
        const names = vendorExportsOf(url, vendor, imports);
        process.stderr.write(`building ${spec} … ${names.length} exports\n`);
        table[spec] = names;
        continue;
      }
      // A shim is served from our own origin (`/canvas-shims/next-*.js`) and
      // lives in this repo, so it is read off disk rather than fetched, the same
      // split check-peer-parity's 6b/6c makes.
      if (!url.startsWith('http')) {
        const file = path.resolve(import.meta.dirname, '../public', url.replace(/^\//, ''));
        const { names } = readExports(readFileSync(file, 'utf8'), url);
        process.stderr.write(`reading ${spec} … ${names.size} exports\n`);
        table[spec] = [...names].sort();
        continue;
      }
      process.stderr.write(`fetching ${spec} … `);
      const names = await exportsOf(url);
      process.stderr.write(`${names.length} exports\n`);
      table[spec] = names;
    }
  }
  const out = path.resolve(import.meta.dirname, '../src/adapters/peerExports.json');
  writeFileSync(out, JSON.stringify(table, null, 2) + '\n');
  console.log(`wrote ${out} — ${Object.keys(table).length} specifiers`);
}

await main();
