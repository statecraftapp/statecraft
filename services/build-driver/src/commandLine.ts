// The command line the repo's config sees.
//
// Some configs read `process.argv` themselves, for example with yargs, to pick
// the mode or the target. The driver's own command line is `node
// build_driver.mjs <input.json>`, which says nothing a config understands. So
// before any config loads, the driver sets `process.argv` to the command
// Statecraft runs, such as `webpack --mode production`, followed by
// `build.bundlerArgs`. The function-config arguments each adapter passes say the
// same thing.
//
// While the build runs, reads of `process.argv` from the repo's own files are
// recorded, so a warning can name the file and line. Reads from
// `node_modules` are left out: many packages read the command line for flags
// such as `--color`.

import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BundlerId, DriverInput, DriverWarning } from './types';

const OWN_FILE = (() => {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return '';
  }
})();

/** The command Statecraft runs for a bundler, without `node` and the bin path. */
export function bundlerCommand(bundler: BundlerId, serve: boolean, input: Pick<DriverInput, 'configFile' | 'configRoot'>): string[] {
  switch (bundler) {
    case 'webpack':
      return ['webpack', '--mode', 'production'];
    case 'rspack':
      return ['rspack', 'build', '--mode', 'production'];
    case 'rsbuild':
      return ['rsbuild', 'build'];
    case 'nextjs':
      return ['next', 'build'];
    case 'vite':
      return serve ? ['vite', '--mode', 'development'] : ['vite', 'build', '--mode', 'production'];
    case 'nuxt':
      return serve ? ['nuxt', 'dev'] : ['nuxt', 'build'];
    case 'astro':
      return serve ? ['astro', 'dev'] : ['astro', 'build'];
    case 'rollup': {
      const config = input.configFile ? path.relative(input.configRoot, input.configFile) : 'rollup.config.mjs';
      return ['rollup', '-c', config, ...(serve ? ['--watch'] : [])];
    }
    case 'tsup':
      return ['tsup', ...(serve ? ['--watch'] : [])];
    case 'tsdown':
      return ['tsdown', ...(serve ? ['--watch'] : [])];
  }
}

export interface ArgvRead {
  file: string;
  line: number | null;
}

export interface CommandLine {
  /** The command as shown to the repo owner, such as `webpack --mode production`. */
  shown: string;
  /** Stop recording reads and return them, one per file and line. */
  stop(): ArgvRead[];
}

/**
 * The bundler's command file, found as a package manager finds it: in
 * `node_modules/.bin` of the config's folder or the nearest folder above it.
 * Some packages resolve `process.argv[1]` as a file, such as sass-embedded's
 * package importer, so it must exist. In a workspace the command is often in
 * the root's `node_modules` only.
 */
export function binPath(configRoot: string, bin: string): string {
  let dir = path.resolve(configRoot);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', '.bin', bin);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(path.resolve(configRoot), 'node_modules', '.bin', bin);
    dir = parent;
  }
}

/**
 * Set `process.argv` for the rest of the run, and record reads from files
 * inside `repoRoot` until `stop` is called.
 */
export function setCommandLine(command: string[], extra: string[], configRoot: string, repoRoot: string): CommandLine {
  const [bin, ...rest] = command;
  const args = [process.execPath, binPath(configRoot, bin), ...rest, ...extra];
  const root = realRoot(repoRoot);
  const reads = new Map<string, ArgvRead>();
  let recording = true;
  const record = () => {
    if (!recording) return;
    const read = readerOf(new Error().stack ?? '', root);
    if (read) reads.set(`${read.file}:${read.line}`, read);
  };
  process.argv = new Proxy(args, {
    get(target, key, receiver) {
      record();
      return Reflect.get(target, key, receiver);
    },
  });
  return {
    shown: [...command, ...extra].join(' '),
    stop() {
      recording = false;
      process.argv = [...args];
      return [...reads.values()];
    },
  };
}

/** The first stack frame outside this file, when it is a repo file. */
export function readerOf(stack: string, root: string): ArgvRead | null {
  for (const line of stack.split('\n').slice(1)) {
    const m = line.match(/\(?((?:file:\/\/)?\/[^()]*?):(\d+):\d+\)?\s*$/);
    if (!m) continue;
    const file = m[1].startsWith('file://') ? safePath(m[1]) : m[1];
    if (!file || file === OWN_FILE || file.startsWith('node:')) continue;
    // Vite runs a config from a bundled copy, `vite.config.ts.timestamp-<n>-<hash>.mjs`,
    // beside the config or in `node_modules/.vite-temp`. Its line numbers are
    // the copy's, so only the file is named.
    const copy = path.basename(file).match(/^(.+)\.timestamp-\d+-[0-9a-f]+\.mjs$/);
    if (copy) return { file: copy[1], line: null };
    if (file.split(path.sep).includes('node_modules')) return null;
    const real = realRoot(file);
    if (real !== root && !real.startsWith(`${root}${path.sep}`)) return null;
    return { file: path.relative(root, real), line: Number(m[2]) };
  }
  return null;
}

/** A warning naming the repo files that read the command line. */
export function commandLineWarning(reads: ArgvRead[], shown: string): DriverWarning | null {
  if (reads.length === 0) return null;
  const byFile = new Map<string, number[]>();
  for (const r of reads) {
    const lines = byFile.get(r.file) ?? [];
    if (r.line && !lines.includes(r.line)) lines.push(r.line);
    byFile.set(r.file, lines);
  }
  const places = [...byFile].slice(0, 3).map(([file, lines]) => {
    const sorted = lines.sort((a, b) => a - b).slice(0, 4);
    if (sorted.length === 0) return `\`${file}\``;
    if (sorted.length === 1) return `\`${file}\` line ${sorted[0]}`;
    return `\`${file}\` lines ${sorted.slice(0, -1).join(', ')} and ${sorted[sorted.length - 1]}`;
  });
  const where = places.length > 1 ? `${places.slice(0, -1).join(', ')} and ${places[places.length - 1]}` : places[0];
  return {
    code: 'config_reads_command_line',
    message:
      `${where} ${byFile.size === 1 ? 'reads' : 'read'} the command line. Statecraft runs the config as \`${shown}\`. ` +
      'If the config needs other arguments, add them with `build.bundlerArgs` in statecraft.yaml.',
  };
}

function safePath(url: string): string {
  try {
    return fileURLToPath(url);
  } catch {
    return '';
  }
}

function realRoot(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
