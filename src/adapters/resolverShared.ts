// Pure-JS helpers shared between the browser resolver and the Node-side CLI
// validator. Extracted from `resolver.ts` so the validator bundle doesn't
// need to pull in React (resolver.ts's React import would otherwise land in
// the validator output via tree-shaking fallout).
//
// Nothing in this file may import from `react`, `react-dom`, `./hostModules`
// (which is a `.tsx` / React file), or any DOM API. Everything here must run
// unchanged in Node, Bun, and the browser.

import { HOST_PEERS } from './hostPeers';
import type { DesignSystemYaml } from './yamlSchema';

export class ResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResolveError';
  }
}

/**
 * Hint surfaced next to an adapter resolve error to give the user a concrete
 * thing to try. The `title` is a one-line diagnosis; `suggestion` is the
 * YAML/infra recipe. Returns `undefined` when no pattern matches — callers
 * should fall back to just the raw error message.
 */
export interface ResolveErrorHint {
  title: string;
  suggestion: string;
}

// Known esm.sh failure shapes. Each produces a short diagnosis + an
// actionable recipe. Order matters only for overlapping patterns: keep the
// most specific first.
const RESOLVE_ERROR_HINTS: Array<{
  pattern: RegExp;
  build: (match: RegExpExecArray) => ResolveErrorHint;
}> = [
  {
    // Example: "The requested module 'https://esm.sh/@ant-design/fast-color…'
    // doesn't provide an export named: 'FastColor'"
    pattern: /doesn't provide an export named:\s*['"]?([\w$]+)['"]?/,
    build: (m) => ({
      title: `esm.sh cannot see a named export for \`${m[1]}\` on one of your transitive dependencies.`,
      suggestion:
        `This is the CJS→ESM conversion gap where dynamic re-exports are invisible to static analysis. ` +
        `Add the owning package to \`source.external\` in your YAML, then register an importmap entry for it ` +
        `in \`index.html\` with \`?exports=${m[1]}\` appended — esm.sh will synthesize the named export from ` +
        `the default. (See \`convex/builtin/antDesign.ts\` for a working example.)`,
    }),
  },
  {
    // Must be matched ahead of the generic "Not Found" pattern. Otherwise the
    // case-insensitive "not found" there swallows this more specific
    // scope-miss message and emits a misleading 404 hint.
    pattern: /Named exports? not found in[^:]+:\s*(.+)$/,
    build: (m) => ({
      title: `The package you loaded does not export \`${m[1].trim()}\`.`,
      suggestion:
        "Check the name against the package's public API. If the name only exists on the default " +
        'export, try `scope: ["default as <Name>"]` to alias the default.',
    }),
  },
  {
    pattern: /\b404\b|Not Found/,
    build: () => ({
      title: 'esm.sh returned 404 for a package URL.',
      suggestion:
        "Check `source.version` against what's published on npm. If a transitive dep is the issue, " +
        'pin its version via `source.deps: { "<pkg>": "<range>" }`.',
    }),
  },
  {
    pattern: /Failed to fetch|NetworkError|ERR_NETWORK/i,
    build: () => ({
      title: 'Network error reaching esm.sh.',
      suggestion: 'Retry, or check connectivity to https://esm.sh.',
    }),
  },
  {
    // React's "invalid hook call" almost always means the loaded bundle
    // contains its own copy of React, so its hooks see a different dispatcher
    // than the host's React renderer. The fix is to externalize react /
    // react-dom in the bundle's build config so the iframe importmap resolves
    // both sides to the same singleton (same trick we use for emotion / antd
    // cssinjs / griffel — see EMOTION_PINNED_VERSION below).
    pattern:
      /Invalid hook call|Cannot read propert(?:y|ies) of null \(reading 'use(?:State|Reducer|Effect|Context|Ref|Memo|Callback)'\)/i,
    build: () => ({
      title: 'The loaded bundle appears to have its own copy of React.',
      suggestion:
        "Mark `react` and `react-dom` as externals in the bundle's build config so the iframe " +
        'importmap resolves both sides to the same singleton. For Vite library mode that\'s ' +
        '`build.rollupOptions.external: ["react", "react-dom", "react/jsx-runtime"]`. Same trick we use ' +
        'for emotion / antd-cssinjs — without it, hooks see a different dispatcher and crash.',
    }),
  },
];

export function formatResolveErrorHint(message: string): ResolveErrorHint | undefined {
  for (const { pattern, build } of RESOLVE_ERROR_HINTS) {
    const match = pattern.exec(message);
    if (match) return build(match);
  }
  return undefined;
}

export const ESM_SH_BASE = 'https://esm.sh';

type EsmShDeps = Record<string, string>;

export function buildEsmShUrl(
  pkg: string,
  version: string,
  opts: { subpath?: string; external?: string[]; deps?: EsmShDeps } = {},
): string {
  const params = new URLSearchParams();
  const external = opts.external ?? ['react', 'react-dom'];
  params.set('external', external.join(','));
  if (opts.deps && Object.keys(opts.deps).length > 0) {
    const depsStr = Object.entries(opts.deps)
      .map(([name, v]) => `${name}@${v}`)
      .join(',');
    params.set('deps', depsStr);
  }
  const subpath = opts.subpath ?? '';
  return `${ESM_SH_BASE}/${pkg}@${version}${subpath}?${params.toString()}`;
}

/**
 * Specifiers an esm.sh-built npm DS bundle must externalise, so its bare
 * imports resolve through the host's peer importmap (and the canvas's
 * router/CSS-in-JS wrappers) instead of inlining a private copy.
 *
 * Derived from `HOST_PEERS` so it cannot drift from the daemon's Rust
 * `REACT_BASELINE_EXTERNALS` list (issue #74). The baseline is unconditional
 * (it includes every CSS-in-JS peer), which matches what the daemon already
 * does; the earlier per-`styleCache.kind` branching was itself a drift bug. A
 * DS that does not import (say) styled-components passes the spec to esm.sh
 * harmlessly, because esm.sh ignores externals for packages the bundle does
 * not use.
 *
 * Declared peers are appended on top. They need the same external treatment,
 * or the frame importmap built by `buildFrameImportmapEntries` never gets a
 * chance to resolve them.
 */
export function computeBaseExternals(
  peers: DesignSystemYaml['peers'] = [],
): string[] {
  const ext: string[] = HOST_PEERS.react
    .filter((entry) => entry.externalSpec !== null)
    .map((entry) => entry.externalSpec as string);
  for (const p of peers) {
    if (!ext.includes(p.specifier)) ext.push(p.specifier);
  }
  return ext;
}

// Scope entries accept three forms:
//   "Button"                 — named export
//   "default as Button"      — default export bound under an alias
//   "TextField as Field"     — named export renamed
// Aliasing is cheap to support and unblocks packages that only expose a
// default export (common with older libs and some CommonJS-interop builds).
export const SCOPE_ALIAS_RE = /^([\w$]+)\s+as\s+([A-Za-z_$][\w$]*)$/;

export function buildScope(
  mod: Record<string, unknown>,
  names: string[],
  pkgLabel: string,
  namespaceAlias?: string,
): Record<string, unknown> {
  const scope: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const entry of names) {
    const aliasMatch = SCOPE_ALIAS_RE.exec(entry);
    if (aliasMatch) {
      const [, source, alias] = aliasMatch;
      if (source in mod) {
        scope[alias] = mod[source];
      } else {
        missing.push(entry);
      }
      continue;
    }
    if (entry in mod) {
      scope[entry] = mod[entry];
    } else {
      missing.push(entry);
    }
  }
  if (missing.length > 0) {
    throw new ResolveError(
      `Named export${missing.length === 1 ? '' : 's'} not found in ${pkgLabel}: ${missing.join(', ')}`,
    );
  }
  if (namespaceAlias) {
    // Bind the entire module object under this name so JSX like
    // `<RadixUI.Callout.Root>` or `<MUI.Box>` resolves without listing each
    // nested path in `scope`.
    scope[namespaceAlias] = mod;
  }
  return scope;
}
