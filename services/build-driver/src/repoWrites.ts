// Files that bundler plugins write into the repo while the dev server runs.
//
// During a one-shot build, the daemon compares the repo tree before and after
// the driver runs. A dev server stays running while the author edits files in
// the repo, so a tree scan after start-up would mix the author's own saves
// with a plugin's output.
//
// Inside the dev server's Node process, only Statecraft, the bundler and the
// repo's bundler plugins write files. Statecraft writes only inside `scratch`,
// and bundler caches live in `node_modules` or `scratch`, so any `node:fs`
// write targeting another path inside the git checkout comes from one of the
// repo's plugins, such as a `.d.ts` generator.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { userPluginNames } from './failure';
import type { DriverInput, DriverWarning } from './types';

const REPO_WRITE_REPORT_MAX = 10;

const IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.nuxt',
  '.astro',
  '.next',
  '.svelte-kit',
  '.turbo',
  '.cache',
  '.parcel-cache',
]);

/** Vite's temporary bundled config file (`vite.config.ts.timestamp-<ms>-<hex>.mjs`). */
const VITE_TEMP_CONFIG = /\.timestamp-\d+-[0-9a-f]+\.[cm]?js$/i;

function realDir(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Resolve `target` through the deepest existing parent directory so platform
 * symlinks (such as `/var` -> `/private/var` on macOS) match `realDir`.
 */
function resolveThroughExistingParent(target: string): string {
  const abs = path.resolve(target);
  const parts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const base = realDir(cur);
  return parts.length > 0 ? path.join(base, ...parts) : base;
}

function gitTopLevel(dir: string): string | null {
  try {
    const out = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out ? realDir(out) : null;
  } catch {
    return null;
  }
}

function pathString(target: unknown): string | null {
  if (typeof target === 'string') return target;
  if (Buffer.isBuffer(target)) return target.toString('utf8');
  if (target instanceof URL) {
    try {
      return fileURLToPath(target);
    } catch {
      return null;
    }
  }
  return null;
}

function repoRelativeWritePathResolved(target: unknown, realTop: string, realScratch: string): string | null {
  const raw = pathString(target);
  if (!raw) return null;
  if (VITE_TEMP_CONFIG.test(path.basename(raw))) return null;
  const resolved = resolveThroughExistingParent(raw);
  if (resolved === realScratch || resolved.startsWith(`${realScratch}${path.sep}`)) return null;
  const rel = path.relative(realTop, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]/);
  if (segments.some((s) => IGNORED_SEGMENTS.has(s) || s.startsWith('.statecraft'))) {
    return null;
  }
  return segments.join('/');
}

/**
 * Repo-relative `/`-separated path when `target` is inside `topLevel` and
 * outside `scratch`, `node_modules`, `.git`, framework cache folders and
 * `.statecraft*` folders.
 */
export function repoRelativeWritePath(target: unknown, topLevel: string, scratch: string): string | null {
  return repoRelativeWritePathResolved(
    target,
    resolveThroughExistingParent(topLevel),
    resolveThroughExistingParent(scratch),
  );
}

export function isWriteOpenFlags(flags: unknown): boolean {
  if (typeof flags === 'string') return /[wa+]/.test(flags);
  if (typeof flags === 'number') {
    const mask =
      fs.constants.O_WRONLY |
      fs.constants.O_RDWR |
      fs.constants.O_CREAT |
      fs.constants.O_TRUNC |
      fs.constants.O_APPEND;
    return (flags & mask) !== 0;
  }
  return false;
}

/** Format a warning naming the paths a dev-server plugin wrote into the repo. */
export function devServerRepoWriteWarning(paths: Iterable<string>, plugins: readonly string[] = []): DriverWarning | null {
  const sorted = [...new Set(paths)].sort();
  if (sorted.length === 0) return null;
  const named = sorted.slice(0, REPO_WRITE_REPORT_MAX);
  const more = sorted.length - named.length;
  const list = more > 0 ? `${named.join(', ')}, +${more} more` : named.join(', ');
  const which =
    plugins.length === 0
      ? 'If that plugin is only needed by the app, add its name to `build.pluginFilter.exclude` in statecraft.yaml.'
      : `The dev server ran these plugins from your config: ${plugins.join(', ')}. Add the one that wrote the files to \`build.pluginFilter.exclude\` in statecraft.yaml.`;
  return {
    code: 'repo_modified_by_dev_server',
    message: `The dev server wrote ${sorted.length} path(s) into your repo: ${list}. Statecraft writes only to its own build folder, so one of the repo's plugins wrote them. ${which}`,
  };
}

export interface ServeRepoWriteWatcher {
  /** Paths recorded so far, relative to the git top-level or repo root. */
  paths(): string[];
  /**
   * Every path written so far, absolute, including files removed again. The
   * daemon's folder watcher sees each of these writes, and must not start
   * another build because of them.
   */
  absolutePaths(): string[];
  /**
   * Switch from startup collection to live reporting, returning any warning
   * collected before the server became ready.
   */
  takeInitialWarning(plugins?: readonly string[]): DriverWarning | null;
  /** Restore `node:fs` and `node:fs/promises` methods. */
  stop(): void;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Watch `node:fs` and `node:fs/promises` writes inside this process. Writes
 * before `takeInitialWarning` go into `ServeReady.warnings`; writes after it
 * call `onLiveWarning` once the current burst settles.
 */
export function watchServeRepoWrites(
  input: Pick<DriverInput, 'repoRoot' | 'scratch'>,
  onLiveWarning: (warning: DriverWarning) => void,
): ServeRepoWriteWatcher {
  const topLevel = gitTopLevel(input.repoRoot) ?? realDir(input.repoRoot);
  const scratch = resolveThroughExistingParent(input.scratch);
  const written = new Set<string>();
  let live = false;
  let lastReportedKey = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  // Drop transient temp files that were already unlinked before reporting.
  const survivingPaths = (): string[] =>
    [...written].filter((rel) => orig.existsSync.call(fs, path.join(topLevel, rel))).sort();

  const flushLive = () => {
    timer = null;
    if (stopped) return;
    const active = survivingPaths();
    const key = active.join('\0');
    if (active.length === 0 || key === lastReportedKey) return;
    lastReportedKey = key;
    const warning = devServerRepoWriteWarning(active, userPluginNames() ?? []);
    if (warning) onLiveWarning(warning);
  };

  const note = (target: unknown) => {
    if (stopped) return;
    const rel = repoRelativeWritePathResolved(target, topLevel, scratch);
    if (!rel || written.has(rel)) return;
    written.add(rel);
    if (live) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(flushLive, 150);
    }
  };

  const orig = {
    existsSync: fs.existsSync,
    writeFileSync: fs.writeFileSync,
    writeFile: fs.writeFile,
    appendFileSync: fs.appendFileSync,
    appendFile: fs.appendFile,
    copyFileSync: fs.copyFileSync,
    copyFile: fs.copyFile,
    cpSync: fs.cpSync,
    cp: fs.cp,
    renameSync: fs.renameSync,
    rename: fs.rename,
    createWriteStream: fs.createWriteStream,
    openSync: fs.openSync,
    open: fs.open,
    pWriteFile: fsPromises.writeFile,
    pAppendFile: fsPromises.appendFile,
    pCopyFile: fsPromises.copyFile,
    pCp: fsPromises.cp,
    pRename: fsPromises.rename,
    pOpen: fsPromises.open,
  };

  fs.writeFileSync = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.writeFileSync as any).call(fs, file, ...rest);
  }) as typeof fs.writeFileSync;

  fs.writeFile = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.writeFile as any).call(fs, file, ...rest);
  }) as typeof fs.writeFile;

  fs.appendFileSync = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.appendFileSync as any).call(fs, file, ...rest);
  }) as typeof fs.appendFileSync;

  fs.appendFile = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.appendFile as any).call(fs, file, ...rest);
  }) as typeof fs.appendFile;

  fs.copyFileSync = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.copyFileSync as any).call(fs, src, dest, ...rest);
  }) as typeof fs.copyFileSync;

  fs.copyFile = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.copyFile as any).call(fs, src, dest, ...rest);
  }) as typeof fs.copyFile;

  fs.cpSync = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.cpSync as any).call(fs, src, dest, ...rest);
  }) as typeof fs.cpSync;

  fs.cp = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.cp as any).call(fs, src, dest, ...rest);
  }) as typeof fs.cp;

  fs.renameSync = ((oldPath: any, newPath: any) => {
    note(newPath);
    return orig.renameSync.call(fs, oldPath, newPath);
  }) as typeof fs.renameSync;

  fs.rename = ((oldPath: any, newPath: any, ...rest: any[]) => {
    note(newPath);
    return (orig.rename as any).call(fs, oldPath, newPath, ...rest);
  }) as typeof fs.rename;

  fs.createWriteStream = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.createWriteStream as any).call(fs, file, ...rest);
  }) as typeof fs.createWriteStream;

  fs.openSync = ((file: any, flags?: any, ...rest: any[]) => {
    if (isWriteOpenFlags(flags)) note(file);
    return (orig.openSync as any).call(fs, file, flags, ...rest);
  }) as typeof fs.openSync;

  fs.open = ((file: any, flags?: any, ...rest: any[]) => {
    if (typeof flags !== 'function' && isWriteOpenFlags(flags)) note(file);
    return (orig.open as any).call(fs, file, flags, ...rest);
  }) as typeof fs.open;

  fsPromises.writeFile = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.pWriteFile as any).call(fsPromises, file, ...rest);
  }) as typeof fsPromises.writeFile;

  fsPromises.appendFile = ((file: any, ...rest: any[]) => {
    note(file);
    return (orig.pAppendFile as any).call(fsPromises, file, ...rest);
  }) as typeof fsPromises.appendFile;

  fsPromises.copyFile = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.pCopyFile as any).call(fsPromises, src, dest, ...rest);
  }) as typeof fsPromises.copyFile;

  fsPromises.cp = ((src: any, dest: any, ...rest: any[]) => {
    note(dest);
    return (orig.pCp as any).call(fsPromises, src, dest, ...rest);
  }) as typeof fsPromises.cp;

  fsPromises.rename = ((oldPath: any, newPath: any) => {
    note(newPath);
    return orig.pRename.call(fsPromises, oldPath, newPath);
  }) as typeof fsPromises.rename;

  fsPromises.open = ((file: any, flags?: any, ...rest: any[]) => {
    if (isWriteOpenFlags(flags)) note(file);
    return (orig.pOpen as any).call(fsPromises, file, flags, ...rest);
  }) as typeof fsPromises.open;

  syncBuiltinESMExports();

  return {
    paths() {
      return survivingPaths();
    },
    absolutePaths() {
      return [...written].sort().map((rel) => path.join(topLevel, rel));
    },
    takeInitialWarning(plugins) {
      live = true;
      const active = survivingPaths();
      lastReportedKey = active.join('\0');
      return devServerRepoWriteWarning(active, plugins ?? userPluginNames() ?? []);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      fs.writeFileSync = orig.writeFileSync;
      fs.writeFile = orig.writeFile;
      fs.appendFileSync = orig.appendFileSync;
      fs.appendFile = orig.appendFile;
      fs.copyFileSync = orig.copyFileSync;
      fs.copyFile = orig.copyFile;
      fs.cpSync = orig.cpSync;
      fs.cp = orig.cp;
      fs.renameSync = orig.renameSync;
      fs.rename = orig.rename;
      fs.createWriteStream = orig.createWriteStream;
      fs.openSync = orig.openSync;
      fs.open = orig.open;
      fsPromises.writeFile = orig.pWriteFile;
      fsPromises.appendFile = orig.pAppendFile;
      fsPromises.copyFile = orig.pCopyFile;
      fsPromises.cp = orig.pCp;
      fsPromises.rename = orig.pRename;
      fsPromises.open = orig.pOpen;
      syncBuiltinESMExports();
    },
  };
}
