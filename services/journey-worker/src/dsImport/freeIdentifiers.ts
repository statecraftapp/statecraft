// Static "what does this bundle reference that nothing defines?" check.
//
// The render check (`renderHarness.renderDsComponents`) runs the bundle, so it
// only sees a missing name when the code path that touches it executes. A
// design system whose broken component is behind a tab, a route or a click
// renders green there and then throws `X is not defined` on the canvas. Reading
// the code instead of running it finds those.
//
// This exists because our bundler emits its own Vite config and never reads the
// repo's. Every transform the repo's build applied and ours did not leaves its
// identifiers behind as free variables: `unplugin-auto-import`'s `defineStore`,
// `ElMessage` and `useRoute`, a `define:` we didn't declare, a global the app's
// own `index.html` supplied via a script tag. The build goes green either way,
// because Rollup does not resolve free variables, it emits them.
//
// The check knows nothing about Vite, Quasar, Element Plus or any library. It
// reads the artifact we produced, which stays under our control whatever the
// repo's own build system is. See `.claude/docs/design-system-import.md`.
//
// Deliberately not a finalize gate yet. Blocking needs a false-positive rate
// measured across the design systems that already publish cleanly (bazaar,
// northwind, sakai, halo, vikunja, baserow, vben), and that data does not exist
// until this has run on real imports. It reports, and the agent decides.

import { readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import type * as t from '@babel/types';
import { originalPositionFor, type EncodedSourceMap, type TraceMap } from '@jridgewell/trace-mapping';
import { readSourceMap, toTraceMap } from '../moduleAttribution.js';
import { PLATFORM_GLOBAL_NAMES } from '../realmGlobals.js';

// `@babel/traverse` is CommonJS; under Node ESM the namespace lands on
// `.default`. Bundlers sometimes unwrap it, so accept either shape.
const traverse = ((_traverse as unknown as { default?: typeof _traverse }).default ??
  _traverse) as typeof _traverse;

/**
 * Where this module's own warnings go.
 *
 * Deliberately not a static import of `../log.js`. Since issue #275 this file
 * is also built into the bundle the daemon embeds and spawns
 * (`vite.bundle-load-check.config.ts`), which should carry nothing but the
 * parser. The worker passes its real `log`; the CLI adapter passes a
 * stderr-only one.
 */
export interface ScanLogger {
  warn(msg: string, fields?: Record<string, unknown>): void;
}

const SILENT_LOGGER: ScanLogger = { warn: () => {} };

/** One name the bundle references and nothing in it defines. */
export interface FreeIdentifier {
  name: string;
  /** Total references across every chunk. */
  count: number;
  /**
   * At least one unguarded reference is evaluated at module scope, with no
   * enclosing function between it and `Program`.
   *
   * Issue #275 rests on this distinction. A module-scope read throws the moment
   * the chunk evaluates; a read inside a function body throws only if that
   * function is called. Measured across 35 real bundles, six report free
   * identifiers and all six build and render, because in all six every
   * reference is inside a function. Vuetify's `export const version =
   * __VUETIFY_VERSION__` is not, and it kills the bundle at load.
   */
  moduleScope?: boolean;
  /**
   * At least one unguarded module-scope reference sits in a chunk reachable
   * from the entry through static imports, so it throws the moment the canvas
   * loads the bundle, before any component evaluates. This is the fatal tier.
   *
   * A module-scope reference in a chunk reachable only through a dynamic
   * `import()` is `moduleScope` without `loadFatal`: it throws when that chunk
   * is pulled in, which may be never.
   */
  loadFatal?: boolean;
}

/**
 * One bare (non-relative) specifier the bundle imports, and the names it takes
 * from it.
 *
 * Every such specifier is an external: the bundler left it alone and the
 * canvas importmap resolves it at load. A name the pinned module does not
 * export gives a bundle that cannot evaluate, because the browser refuses the
 * whole module with "'vue' does not provide an export named 'useState'". That
 * is the second cause issue #275 covers. This does not decide whether a name
 * exists; it reports what was asked for, and the caller diffs that against the
 * recorded export table.
 */
export interface ExternalImport {
  /** The bare specifier, e.g. `vue` or `@vue/shared`. */
  module: string;
  /**
   * Names taken from it. `default` for a default import, `*` for a namespace
   * import or an `export * from`, otherwise the imported (not local) name.
   */
  names: string[];
  /** True when at least one of those imports is in the static entry closure. */
  loadFatal: boolean;
  /**
   * Where the first static import of it sits, for a specifier the caller
   * asked about through `locateExternal`. A static import in the entry
   * closure is preferred over one in a lazily loaded chunk.
   */
  site?: ExternalImportSite;
}

/** The chunk, and the source file when the bundle says, that imports a bare specifier. */
export interface ExternalImportSite {
  /** The chunk that holds the import, relative to the entry's folder. */
  chunk: string;
  /** The source file that brought the import in, when the bundle says. */
  source?: string;
  /** True when the chunk is in the entry's static import closure. */
  loadFatal: boolean;
}

/**
 * One import of a Node built-in module, such as `node:http` or `fs`.
 *
 * A browser cannot load a Node built-in. A static import of one at the top of
 * a chunk the entry loads makes the browser refuse the whole bundle, so no
 * component renders. Node can load it, so a check that renders in Node passes.
 */
export interface NodeBuiltinImport {
  /** The specifier as the bundle wrote it, for example `node:http`. */
  module: string;
  /** The chunk that holds the import, relative to the entry's folder. */
  chunk: string;
  /**
   * The source file that brought the import in, when the bundle says. Read
   * from the chunk's source map, or from the `//#region <file>` comments that
   * Rolldown and tsdown write. Unset when neither is there.
   */
  source?: string;
  /** True for an `import()` call, which loads only when the code runs. */
  dynamic: boolean;
  /**
   * True for a static import in a chunk the entry reaches through static
   * imports. The bundle cannot load in a browser.
   */
  loadFatal: boolean;
}

export interface FreeIdentifierScan {
  /**
   * Names referenced outright, and the actionable ones: the code runs
   * `ElMessage(...)`, and if nothing supplies `ElMessage` that line throws.
   * Sorted by reference count, descending.
   */
  free: FreeIdentifier[];
  /**
   * Names only ever read behind `typeof X === 'undefined'`. Feature detection
   * is legal on an undefined name, so these are noise unless something else
   * points at them. They are reported separately rather than hidden. A name in
   * both lists appears in `free`, because at least one read is unguarded.
   */
  guardedOnly: string[];
  /**
   * Every bare specifier the bundle imports, with the names taken from it.
   * Sorted by specifier. Empty for a bundle that externalises nothing.
   */
  externalImports: ExternalImport[];
  /** Every import of a Node built-in module. See `NodeBuiltinImport`. */
  nodeImports: NodeBuiltinImport[];
  /** How many chunks were parsed (a code-split build has many). */
  chunksScanned: number;
  /**
   * Chunks the entry imports that were not on disk. Non-zero means the scan
   * saw only part of the bundle, so a clean result proves nothing. Measured
   * against a CLI predating the multi-asset `--emit-bundle` fix, a 128-chunk
   * design system emitted a 168-byte entry stub and nothing else, which would
   * otherwise have reported a confident zero.
   */
  missingChunks: number;
  durationMs: number;
  /** Set when the scan did not run. This is not the same as "found nothing". */
  skipped?: string;
  /**
   * True once the runtime probe has run against this result. A static-only
   * result lists suspects; a verified one lists confirmed missing names.
   */
  runtimeVerified?: boolean;
  /**
   * Names the static scan flagged that turned out to exist once the bundle
   * had run, because the bundle defines them itself. Kept rather than
   * discarded so the reason a name vanished is visible in the logs.
   */
  clearedByRuntime?: string[];
}

/**
 * Fold the render harness's runtime probe into a static scan result.
 *
 * The static pass cannot see a name the bundle assigns to the global object as
 * it evaluates, and that happens in practice: on a real element-admin bundle the
 * loudest result was `Prism`, with 67 references, because the vendored copy
 * inside `@wangeditor-next/code-highlight` ends with `global.Prism = Prism`.
 * Reported unfiltered, it is the check's noisiest false alarm.
 *
 * `definedGlobals` comes back from `renderDsComponents`; `undefined` means no
 * probe ran (no components to render, no emitted bundle, or the bundle failed
 * to load), in which case the result stays unverified rather than silently
 * passing as clean.
 */
export function applyRuntimeProbe(
  scan: FreeIdentifierScan,
  definedGlobals: string[] | undefined,
): FreeIdentifierScan {
  if (!definedGlobals) return { ...scan, runtimeVerified: false };
  const defined = new Set(definedGlobals);
  return {
    ...scan,
    runtimeVerified: true,
    clearedByRuntime: scan.free.filter((f) => defined.has(f.name)).map((f) => f.name),
    free: scan.free.filter((f) => !defined.has(f.name)),
  };
}

// Everything the browser or the language itself already provides. The `globals`
// package maintains these lists, and they describe the platform rather than
// anybody's libraries, so they do not go stale the way a hand-written table
// would.
//
// The set is `realmGlobals.ts`'s `PLATFORM_GLOBAL_NAMES`, the same one the
// render harness forwards from, so what the harness provides is what this scan
// forgives, by construction rather than by anyone remembering to edit both
// files.
//
// It deliberately excludes `globals.node`. The scratch's shim supplies
// `process` and nothing else, while `globals.node` forgives nine more names.
// Four of those are real: `Buffer`, `global`, `setImmediate` and
// `clearImmediate` are absent from every browser, absent from the shim, and
// throw on the canvas. The other five are covered by `WRAPPER_NAMES` below, and
// `process` is re-added by hand in `realmGlobals`.
const PLATFORM_GLOBALS = PLATFORM_GLOBAL_NAMES;

// Names a module wrapper introduces rather than the source, in two groups with
// two different justifications.
const WRAPPER_NAMES = new Set([
  // A UMD prelude tests these to decide which module system it is in, and
  // `arguments` is bound by the language, not by a declaration Babel can see.
  'define',
  'exports',
  'module',
  'require',
  'arguments',
  // Nothing in our Vite browser build binds these, but `@rollup/plugin-commonjs`,
  // which Vite uses for CJS dependencies, rewrites them inside CJS modules.
  // Reporting them would be a standing false positive on any design system with
  // a CJS dep, costing the agent an attempt chasing a non-bug.
  '__dirname',
  '__filename',
]);

// Bounds. A code-split design system can emit hundreds of chunks; the worst
// case so far is vue3-element-admin at 129 chunks behind a 168-byte entry,
// 17 MB in total, measured at 3.2s to parse and walk. These caps let a
// pathological build degrade to a partial scan instead of eating the build
// timeout.
const MAX_CHUNKS = 400;
// How far up from a reference we look for its `typeof` guard. A guard is
// always a few nodes away (`typeof X !== 'undefined' && X.y.z`); anything
// further is a different expression.
const GUARD_ANCESTOR_LIMIT = 8;
// What `'X' in <here>` has to be tested against for the test to count as a
// feature detection rather than an ordinary property check.
const GLOBAL_OBJECT_NAMES = new Set(['window', 'globalThis', 'self', 'global']);
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

/**
 * Walk the emitted bundle and report identifiers nothing defines.
 *
 * `entryJsAbs` is the file `--emit-bundle` wrote. For a code-split build the
 * daemon mirrors the whole `dist/` tree beside it, so we follow the entry's
 * relative imports, static and dynamic, to reach the other chunks rather than
 * scanning the directory. The entry is inside the user's repo, and a directory
 * scan would pick up their files too.
 *
 * Never throws: a parse failure, a missing chunk, or any other fault resolves
 * to a skipped scan. A successful build must never be downgraded because this
 * check fell over.
 *
 * Since issue #275 it also classifies each free name by evaluation position
 * (`moduleScope` / `loadFatal`) and reports every bare specifier the bundle
 * imports (`externalImports`). Both exist so the daemon can run this on the
 * plain build path (`statecraft live register`, the tray, `statecraft
 * publish`), where there is no agent and no render harness. Until then the only
 * check there was an eight-name lexical scan that `__VUETIFY_VERSION__` walked
 * straight through.
 */
export async function scanFreeIdentifiers(
  entryJsAbs: string,
  opts: {
    defineKeys?: string[];
    log?: ScanLogger;
    /**
     * Bare specifiers whose static import site should be recorded on
     * `ExternalImport.site`. Finding the source file can read a source map,
     * so only the specifiers the caller needs are located.
     */
    locateExternal?: (spec: string) => boolean;
  } = {},
): Promise<FreeIdentifierScan> {
  const startedAt = Date.now();
  const log = opts.log ?? SILENT_LOGGER;
  const done = (partial: Partial<FreeIdentifierScan>): FreeIdentifierScan => ({
    free: [],
    guardedOnly: [],
    externalImports: [],
    nodeImports: [],
    chunksScanned: 0,
    missingChunks: 0,
    durationMs: Date.now() - startedAt,
    ...partial,
  });

  // Names the agent declared as build-time constants. Vite replaces these at
  // build time, so they are bound by construction, but only in our build and
  // only for the keys we were told about.
  const declaredDefines = new Set(opts.defineKeys ?? []);

  // name -> { unguarded, total, moduleScope, loadFatal }
  const seen = new Map<
    string,
    { unguarded: number; total: number; moduleScope: boolean; loadFatal: boolean }
  >();
  // specifier -> { names, loadFatal, site }
  const externals = new Map<string, { names: Set<string>; loadFatal: boolean; site?: ExternalImportSite }>();
  // Property names the bundle assigns somewhere: `globalThis.Prism = Prism`,
  // `Eo().__INTLIFY_PROD_DEVTOOLS__ = !1`. See `selfAssigned` below.
  const selfAssigned = new Set<string>();
  const visited = new Set<string>();
  const nodeImports: NodeBuiltinImport[] = [];
  const entryDir = path.dirname(entryJsAbs);

  // Two queues rather than one, and the static queue is drained completely
  // first.
  //
  // Reachability from the entry by static import separates a name that throws
  // the moment the canvas loads the bundle from one that throws when a lazy
  // route is opened, and the two get different verdicts. Draining static first
  // makes the classification independent of discovery order. A chunk in the
  // static closure is always visited as static, even when a dynamic edge to it
  // was queued earlier.
  const staticQueue: string[] = [entryJsAbs];
  const dynamicQueue: string[] = [];
  let bytesRead = 0;
  let chunksScanned = 0;
  let missingChunks = 0;

  try {
    while (staticQueue.length > 0 || dynamicQueue.length > 0) {
      const staticFromEntry = staticQueue.length > 0;
      const file = (staticFromEntry ? staticQueue : dynamicQueue).shift()!;
      if (visited.has(file)) continue;
      visited.add(file);
      if (chunksScanned >= MAX_CHUNKS || bytesRead >= MAX_TOTAL_BYTES) {
        log.warn('ds: free-identifier scan hit its cap — partial result', {
          chunksScanned,
          bytesRead,
        });
        break;
      }

      let code: string;
      try {
        code = await readFile(file, 'utf8');
      } catch {
        // No entry file at all means `--emit-bundle` didn't run (an old CLI).
        // Report that as skipped: an empty result here must never be read as
        // "scanned it, found nothing".
        if (file === entryJsAbs) return done({ skipped: 'no_bundle_emitted' });
        // A chunk the entry imports but the daemon didn't mirror. Count it:
        // a partial scan that reports no free identifiers is not a clean
        // bundle, and the caller has to be able to tell those apart.
        missingChunks += 1;
        continue;
      }
      bytesRead += code.length;
      chunksScanned += 1;

      // `unambiguous` rather than `module`: the daemon builds `format: 'es'`,
      // but a scan that silently mis-scopes a CJS chunk would report the
      // wrapper's own names as free. `errorRecovery` so one odd chunk yields a
      // partial AST rather than taking the whole scan down.
      const ast = parse(code, {
        sourceType: 'unambiguous',
        errorRecovery: true,
        plugins: ['importAttributes'],
      });

      // A chunk reached only through `import()` cannot make anything fatal at
      // load, so all of its edges, static or dynamic, stay in the dynamic
      // queue.
      const followStatic = staticFromEntry ? staticQueue : dynamicQueue;


      let rawMap: EncodedSourceMap | null | undefined;
      let traceMap: TraceMap | null | undefined;
      const sourceOf = (loc: t.SourceLocation | null | undefined, offset: number | null | undefined) => {
        if (rawMap === undefined) rawMap = readSourceMap(file, code);
        if (traceMap === undefined) traceMap = toTraceMap(rawMap);
        return importOrigin(traceMap, ast.comments ?? [], loc, offset);
      };
      const noteExternal = (
        spec: string,
        names: string[],
        sites?: Array<{ loc?: t.SourceLocation | null; start?: number | null }>,
      ): void => {
        if (spec.startsWith('./') || spec.startsWith('../')) return;
        const entry = externals.get(spec) ?? { names: new Set<string>(), loadFatal: false };
        for (const n of names) entry.names.add(n);
        if (staticFromEntry) entry.loadFatal = true;
        // `sites` is passed only for a static import. A site in the entry
        // closure replaces one found earlier in a lazy chunk.
        if (sites && (!entry.site || (staticFromEntry && !entry.site.loadFatal)) && opts.locateExternal?.(spec)) {
          let source: string | undefined;
          for (const site of sites) {
            source = sourceOf(site.loc, site.start);
            if (source) break;
          }
          if (!source && rawMap) source = sourceThatImports(rawMap, path.dirname(file), spec);
          entry.site = {
            chunk: path.relative(entryDir, file).split(path.sep).join('/'),
            ...(source ? { source } : {}),
            loadFatal: staticFromEntry,
          };
        }
        externals.set(spec, entry);
      };
      const noteNodeImport = (
        spec: string,
        dynamic: boolean,
        sites: Array<{ loc?: t.SourceLocation | null; start?: number | null }>,
      ): void => {
        if (!isNodeBuiltin(spec)) return;
        let source: string | undefined;
        for (const site of sites) {
          source = sourceOf(site.loc, site.start);
          if (source) break;
        }
        // A bare `import "node:http"` has no use site. Rolldown and tsdown
        // keep one when the code that used the module was removed but the
        // package may have side effects. The import sits above every
        // `//#region`, where the source map has no entry, so the source
        // files listed in the map are searched for the import instead.
        if (!source && rawMap) source = sourceThatImports(rawMap, path.dirname(file), spec);
        nodeImports.push({
          module: spec,
          chunk: path.relative(entryDir, file).split(path.sep).join('/'),
          ...(source ? { source } : {}),
          dynamic,
          loadFatal: staticFromEntry && !dynamic,
        });
      };

      traverse(ast, {
        // Babel's virtual type: identifiers in value position. Excludes
        // property keys, member-expression properties, and declaration names,
        // which is exactly the set we want.
        ReferencedIdentifier(p: NodePath<t.Identifier | t.JSXIdentifier>) {
          const name = (p.node as t.Identifier).name;
          if (!name) return;
          if (p.scope.getBinding(name)) return; // declared somewhere up the chain
          const guarded = isTypeofGuarded(p, name);
          const entry = seen.get(name) ?? {
            unguarded: 0,
            total: 0,
            moduleScope: false,
            loadFatal: false,
          };
          entry.total += 1;
          if (!guarded) {
            entry.unguarded += 1;
            // Only an unguarded module-scope read is fatal. A
            // `typeof X !== 'undefined' && X` at module scope is legal on a
            // name nothing defines, and is what most of a minified bundle's
            // feature detection looks like.
            if (isModuleScopeEvaluated(p)) {
              entry.moduleScope = true;
              if (staticFromEntry) entry.loadFatal = true;
            }
          }
          seen.set(name, entry);
        },
        // Names the bundle plants on an object as it evaluates.
        //
        // This is the static half of `applyRuntimeProbe`, and the plain build
        // path needs it because it has no render harness to run the probe.
        // Two real bundles proved it necessary: element-admin's vendored
        // Prism ends `global.Prism = Prism`, and vue-i18n writes
        // `typeof __INTLIFY_PROD_DEVTOOLS__ != "boolean" &&
        // (Eo().__INTLIFY_PROD_DEVTOOLS__ = !1)`, after which the bare reads
        // that follow are reading a global the bundle itself just defined.
        //
        // The receiver may be any object, not just `globalThis`/`window`/
        // `self`: it is routinely a minified global-getter call (`Eo()`), so
        // requiring a literal global object would miss the case that motivated
        // this. It errs towards forgiving, and forgives what the runtime probe
        // would have cleared anyway.
        AssignmentExpression(p: NodePath<t.AssignmentExpression>) {
          const left = p.node.left;
          if (left.type !== 'MemberExpression') return;
          if (!left.computed && left.property.type === 'Identifier') {
            selfAssigned.add(left.property.name);
          } else if (left.computed && left.property.type === 'StringLiteral') {
            selfAssigned.add(left.property.value);
          }
        },
        // Follow the chunk graph. Static imports/re-exports…
        ImportDeclaration(p: NodePath<t.ImportDeclaration>) {
          const spec = p.node.source.value;
          enqueueRelative(spec, file, followStatic);
          // A bundler moves every import to the top of the chunk, outside the
          // code of the file that wrote it. The first use of an imported name
          // is still inside that file's code, so it is tried after the import.
          const importSites = [
            p.node,
            ...p.node.specifiers.map((sp) => p.scope.getBinding(sp.local.name)?.referencePaths[0]?.node ?? {}),
          ];
          noteNodeImport(spec, false, importSites);
          noteExternal(
            spec,
            p.node.specifiers.map((sp) =>
              sp.type === 'ImportDefaultSpecifier'
                ? 'default'
                : sp.type === 'ImportNamespaceSpecifier'
                  ? '*'
                  : sp.imported.type === 'Identifier'
                    ? sp.imported.name
                    : sp.imported.value,
            ),
            importSites,
          );
        },
        ExportNamedDeclaration(p: NodePath<t.ExportNamedDeclaration>) {
          if (!p.node.source) return;
          enqueueRelative(p.node.source.value, file, followStatic);
          noteNodeImport(p.node.source.value, false, [p.node]);
          noteExternal(
            p.node.source.value,
            p.node.specifiers.flatMap((sp) =>
              // `local` is the name in the source module, which is what
              // `vue` has to provide for `export { ref } from 'vue'`.
              sp.type === 'ExportSpecifier' ? [sp.local.name] : ['*'],
            ),
            [p.node],
          );
        },
        ExportAllDeclaration(p: NodePath<t.ExportAllDeclaration>) {
          enqueueRelative(p.node.source.value, file, followStatic);
          noteNodeImport(p.node.source.value, false, [p.node]);
          // `export * from 'vue'` asks for no name in particular, so there is
          // nothing here that a module can fail to provide.
          noteExternal(p.node.source.value, ['*'], [p.node]);
        },
        // …and `import('./chunk.js')`, which is how most of a code-split
        // build's chunks are actually reached.
        Import(p: NodePath<t.Import>) {
          const call = p.parentPath;
          if (!call?.isCallExpression()) return;
          const arg = call.node.arguments[0];
          if (arg && arg.type === 'StringLiteral') {
            enqueueRelative(arg.value, file, dynamicQueue);
            noteNodeImport(arg.value, true, [call.node]);
            // A dynamic import binds no names at parse time. Whatever the
            // caller destructures off the namespace is an ordinary property
            // read, which the browser does not refuse. Recorded as `*`.
            noteExternal(arg.value, ['*']);
          }
        },
      });
    }
  } catch (err) {
    log.warn('ds: free-identifier scan threw — treating as skipped', {
      error: err instanceof Error ? err.message : String(err),
    });
    return done({ skipped: 'scan_failed' });
  }

  const free: FreeIdentifier[] = [];
  const guardedOnly: string[] = [];
  for (const [name, counts] of seen) {
    if (PLATFORM_GLOBALS.has(name)) continue;
    if (WRAPPER_NAMES.has(name)) continue;
    if (declaredDefines.has(name)) continue;
    if (counts.unguarded === 0) guardedOnly.push(name);
    else {
      // A name the bundle assigns to a property somewhere is defined by the
      // time anything reads it bare, so it is never load-fatal. It stays in
      // `free`: only the agent's runtime probe removes it entirely, and this
      // must not do the probe's job on a weaker signal.
      const planted = selfAssigned.has(name);
      free.push({
        name,
        count: counts.unguarded,
        moduleScope: counts.moduleScope && !planted,
        loadFatal: counts.loadFatal && !planted,
      });
    }
  }
  free.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  guardedOnly.sort();

  const externalImports: ExternalImport[] = [...externals.entries()]
    .map(([module, e]) => ({
      module,
      names: [...e.names].sort(),
      loadFatal: e.loadFatal,
      ...(e.site ? { site: e.site } : {}),
    }))
    .sort((a, b) => a.module.localeCompare(b.module));

  return done({ free, guardedOnly, externalImports, nodeImports, chunksScanned, missingChunks });
}

const NODE_BUILTINS = new Set(builtinModules);

/** Whether a specifier names a Node built-in module: `node:http`, `fs`, `fs/promises`. */
export function isNodeBuiltin(spec: string): boolean {
  return spec.startsWith('node:') || NODE_BUILTINS.has(spec);
}

const REGION_START_RE = /^#region\s+(\S.*?)\s*$/;
const REGION_END_RE = /^#endregion\b/;

/**
 * The source file a position in a built chunk came from, or `undefined`.
 *
 * Tries the chunk's source map first, then the `//#region <file>` comments
 * Rolldown writes around each module's code. Leading `./` and `../` are
 * dropped, because they are relative to a build folder the reader never sees.
 */
export function importOrigin(
  map: TraceMap | null,
  comments: readonly t.Comment[],
  loc: t.SourceLocation | null | undefined,
  offset: number | null | undefined,
): string | undefined {
  if (map && loc) {
    try {
      const pos = originalPositionFor(map, { line: loc.start.line, column: loc.start.column });
      if (pos.source) return tidySource(pos.source);
    } catch {
      // A malformed map gives no answer. The region comments may still.
    }
  }
  if (typeof offset !== 'number') return undefined;
  const open: string[] = [];
  for (const c of comments) {
    if (c.start == null || c.start > offset) break;
    if (c.type !== 'CommentLine') continue;
    const text = c.value.trim();
    const start = REGION_START_RE.exec(text);
    if (start) open.push(start[1]);
    else if (REGION_END_RE.test(text)) open.pop();
  }
  const region = open.at(-1);
  return region ? tidySource(region) : undefined;
}

/** How many source files without `sourcesContent` are read from disk, at most. */
const MAX_SOURCES_READ = 2000;
/** Source files larger than this are not read from disk. */
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

/**
 * The first source file in a chunk's source map that imports `spec`, or
 * `undefined`.
 *
 * Reads each source's text from the map's `sourcesContent`, or from disk next
 * to the chunk when the map leaves it out. `node:http` and `http` count as the
 * same module. A file outside `node_modules` is preferred, because that is
 * code the design system's owners can change.
 */
export function sourceThatImports(
  map: Pick<EncodedSourceMap, 'sources' | 'sourcesContent' | 'sourceRoot'>,
  chunkDir: string,
  spec: string,
): string | undefined {
  const bare = spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
  const names = [bare, `node:${bare}`].map((n) => n.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')).join('|');
  // `from 'x'`, `import 'x'` and `require('x')`. Not `import('x')`, which
  // loads only when the code runs.
  const importRe = new RegExp(`(?:\\bfrom\\s*|\\bimport\\s*|\\brequire\\s*\\(\\s*)['"](?:${names})['"]`);
  const sources = map.sources ?? [];
  let inNodeModules: string | undefined;
  let read = 0;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i];
    if (!source) continue;
    let text = map.sourcesContent?.[i] ?? null;
    if (text == null && read < MAX_SOURCES_READ) {
      read += 1;
      text = readSourceFile(path.resolve(chunkDir, map.sourceRoot ?? '', source));
    }
    if (text == null || !importRe.test(text)) continue;
    if (!/(?:^|\/)node_modules\//.test(source)) return tidySource(source);
    inNodeModules ??= tidySource(source);
  }
  return inNodeModules;
}

function readSourceFile(file: string): string | null {
  try {
    if (statSync(file).size > MAX_SOURCE_BYTES) return null;
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function tidySource(source: string): string {
  return source.replace(/^(?:\.\.?\/)+/, '');
}

/**
 * Is this reference guaranteed to run when its module is evaluated?
 *
 * Issue #275 rests on this question. `export const version =
 * __VUETIFY_VERSION__` runs the instant the chunk loads, so an undefined name
 * there takes the whole design system down before a component exists. The same
 * name inside a function body is inert until something calls it, and measured
 * across 35 real bundles that is where free identifiers live: six bundles report
 * them and all six render.
 *
 * Being at module scope is not the same as being evaluated. Assuming otherwise
 * produced a false positive on the first real bundle it met: `vue3-element-admin`
 * ends a global-object ladder with `typeof window < "u" ? window : global` at
 * module scope, a bare `global` never reached in a browser because `globalThis`
 * answers the first rung. A ternary branch, a `&&` right-hand side, an `if` body
 * and a loop body are all module-scope positions that may never execute, so each
 * ends the walk the way a function does.
 *
 * Two carve-outs, both preferring a missed catch over a manufactured false
 * failure, as the render harness's deny-list note argues:
 *
 * - A class field initialiser or static block reads as conditional. A
 *   non-static field runs at construction; a static one really does run at
 *   class-definition time, but separating them buys one rare case at the risk
 *   of a false hard failure.
 * - An IIFE invoked at module scope reads as conditional, because the
 *   reference does sit inside a function. It lands in the warn tier.
 */
function isModuleScopeEvaluated(p: NodePath): boolean {
  let child: NodePath = p;
  for (let cur = p.parentPath; cur; child = cur, cur = cur.parentPath) {
    const node = cur.node;
    switch (node.type) {
      // Not evaluated at load at all.
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
      case 'ObjectMethod':
      case 'ClassMethod':
      case 'ClassPrivateMethod':
      case 'ClassProperty':
      case 'ClassPrivateProperty':
      case 'StaticBlock':
        return false;
      // Evaluated only on one branch. The test itself always runs, so a
      // reference in the test position keeps walking.
      case 'ConditionalExpression':
      case 'IfStatement':
        if (child.node !== node.test) return false;
        break;
      // In `a && b`, `a || b` and `a ?? b` the right side is conditional.
      case 'LogicalExpression':
        if (child.node === node.right) return false;
        break;
      // So is the right side of `x &&= y` and friends.
      case 'AssignmentExpression':
        if (
          child.node === node.right &&
          (node.operator === '&&=' || node.operator === '||=' || node.operator === '??=')
        ) {
          return false;
        }
        break;
      case 'SwitchCase':
        if (child.node !== node.test) return false;
        break;
      // Only reached on a throw.
      case 'CatchClause':
        return false;
      // A body that may run zero times.
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      case 'WhileStatement':
      case 'DoWhileStatement':
        if (child.node === node.body) return false;
        break;
      case 'Program':
        return true;
      default:
        break;
    }
  }
  return false;
}

/**
 * Is this reference protected by a `typeof` test on the same name?
 *
 * The direct form (`typeof X`) is straightforward. The form that matters is
 * the one minifiers emit constantly:
 *
 *   typeof Deno !== 'undefined' && Deno.env
 *   typeof msCrypto === 'undefined' ? crypto : msCrypto
 *   if (typeof WorkerGlobalScope !== 'undefined') { … WorkerGlobalScope … }
 *
 * Every `X` after the test is a bare unbound reference and every one of them is
 * safe. Measured on a clean element-admin build, missing this pattern accounted
 * for the check's entire false-positive rate: `Deno`, `msCrypto`,
 * `WorkerGlobalScope`, `ActiveXObject`, `WebKitCSSMatrix` and `wx` were all
 * reported, and all six are feature detection.
 *
 * We walk up a bounded number of ancestors looking for a conditional whose test
 * mentions `typeof <name>`, and stop at the enclosing function, because a guard
 * in a different function tells us nothing about this reference.
 */
function isTypeofGuarded(p: NodePath, name: string): boolean {
  if (p.parent.type === 'UnaryExpression' && p.parent.operator === 'typeof') return true;

  let child: NodePath = p;
  let parent = p.parentPath;
  for (let depth = 0; parent && depth < GUARD_ANCESTOR_LIMIT; depth += 1) {
    const node = parent.node;
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression' ||
      node.type === 'Program'
    ) {
      return false;
    }
    // In `test ? … : …` and `if (test) …`, a reference in either branch is
    // covered.
    if (
      (node.type === 'ConditionalExpression' || node.type === 'IfStatement') &&
      child.node !== node.test &&
      testsTypeof(node.test, name)
    ) {
      return true;
    }
    // In `test && …` and `test || …`, only the right-hand side is covered.
    if (
      node.type === 'LogicalExpression' &&
      child.node === node.right &&
      testsTypeof(node.left, name)
    ) {
      return true;
    }
    child = parent;
    parent = parent.parentPath;
  }
  return false;
}

/**
 * Does this subtree test whether `name` exists? Two spellings, both common in
 * shipped library code:
 *
 *   typeof WebKitCSSMatrix !== 'undefined'
 *   'WebKitCSSMatrix' in window
 */
function testsTypeof(node: t.Node | null | undefined, name: string): boolean {
  if (!node || typeof node !== 'object') return false;
  if (
    node.type === 'UnaryExpression' &&
    node.operator === 'typeof' &&
    node.argument.type === 'Identifier' &&
    node.argument.name === name
  ) {
    return true;
  }
  if (
    node.type === 'BinaryExpression' &&
    node.operator === 'in' &&
    node.left.type === 'StringLiteral' &&
    node.left.value === name &&
    node.right.type === 'Identifier' &&
    GLOBAL_OBJECT_NAMES.has(node.right.name)
  ) {
    return true;
  }
  for (const key of Object.keys(node) as Array<keyof typeof node>) {
    if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments') continue;
    const value = node[key] as unknown;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && testsTypeof(item as t.Node, name)) return true;
      }
    } else if (value && typeof value === 'object' && 'type' in (value as object)) {
      if (testsTypeof(value as t.Node, name)) return true;
    }
  }
  return false;
}

/** Queue a sibling chunk if the specifier is a relative path. */
function enqueueRelative(spec: string, fromFile: string, queue: string[]): void {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return;
  queue.push(path.resolve(path.dirname(fromFile), spec));
}
