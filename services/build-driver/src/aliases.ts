// `aliases` from statecraft.yaml, for every bundler.
//
// Each alias maps an import name to a file or folder. A `path` alias points
// at the repo's own files, such as a design system's `src` folder in place of
// its built `dist`. A `source` alias is inline module code, written to the
// scratch folder.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { DriverInput } from './types';

/* eslint-disable @typescript-eslint/no-explicit-any */

export interface ResolvedAlias {
  name: string;
  /** Absolute path of the file or folder the name maps to. */
  target: string;
}

export function resolveAliases(input: DriverInput): ResolvedAlias[] {
  const out: ResolvedAlias[] = [];
  (input.aliases ?? []).forEach((a, i) => {
    if (a.path) {
      out.push({ name: a.name, target: a.path });
    } else if (a.source !== undefined) {
      const dir = path.join(input.scratch, 'aliases');
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${i}.ts`);
      writeFileSync(file, a.source);
      out.push({ name: a.name, target: file });
    }
  });
  return out;
}

/**
 * Vite's `resolve.alias` with the manifest's aliases first. An alias matches
 * the name itself and anything under it (`name/...`).
 */
export function viteAliases(aliases: ResolvedAlias[], user: unknown): unknown {
  if (aliases.length === 0) return user;
  const ours = aliases.map((a) => ({
    find: new RegExp(`^${a.name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?=/|$)`),
    replacement: a.target,
  }));
  const theirs = Array.isArray(user)
    ? user
    : user && typeof user === 'object'
      ? Object.entries(user as Record<string, string>).map(([find, replacement]) => ({ find, replacement }))
      : [];
  return [...ours, ...theirs];
}

/** webpack's `resolve.alias` with the manifest's aliases taking precedence. */
export function webpackAliases(aliases: ResolvedAlias[], user: unknown): unknown {
  if (aliases.length === 0) return user;
  const ours = Object.fromEntries(aliases.map((a) => [a.name, a.target]));
  if (Array.isArray(user)) return [...aliases.map((a) => ({ name: a.name, alias: a.target })), ...user];
  return { ...((user as Record<string, unknown>) ?? {}), ...ours };
}

/** `source` with an alias applied, or `null` when no alias matches. */
export function applyAlias(aliases: ResolvedAlias[], source: string): string | null {
  for (const a of aliases) {
    if (source === a.name) return a.target;
    if (source.startsWith(`${a.name}/`)) return `${a.target}${source.slice(a.name.length)}`;
  }
  return null;
}

/** An esbuild plugin that applies the manifest's aliases, for tsup. */
export function esbuildAliasPlugins(aliases: ResolvedAlias[]): unknown[] {
  if (aliases.length === 0) return [];
  return [
    {
      name: 'statecraft:aliases',
      setup(build: any) {
        build.onResolve({ filter: /.*/ }, (args: any) => {
          if (args.pluginData?.statecraftAliased) return undefined;
          const aliased = applyAlias(aliases, args.path);
          if (aliased === null) return undefined;
          return build.resolve(aliased, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            importer: args.importer,
            pluginData: { statecraftAliased: true },
          });
        });
      },
    },
  ];
}
