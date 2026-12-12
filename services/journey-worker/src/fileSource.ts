// FileSource is the one seam between the journey-import agent loop and where
// the repo's files physically live (issue #223).
//
// The agent's three read tools (`list_files`, `read_file`, `grep`) used to
// touch `node:fs` directly against a `repoRoot`. That coupled the whole loop
// to a locally-present checkout, which is fine for a GitHub shallow-clone or
// a daemon-local path, but folder import serves files from the *user's*
// machine over a relay socket, with the agent still on the Fly worker. So the
// file I/O was hoisted behind this interface:
//
//   - `LocalFsSource` (below) is the extract of today's logic, byte-for-byte
//     the same tool output for github/local runs. It wraps `repoRoot`,
//     `safeResolve`, the bounded glob walk, the MAX_* caps, and the
//     `wrapUntrusted` presentation.
//   - `RemoteSocketSource` (remoteSource.ts) turns each call into a relay
//     frame the daemon answers, and answers list/glob locally from a manifest
//     streamed once at connect.
//
// Both return the fully-formatted tool-result string (including the untrusted
// wrapping), so `tools.ts` stays a thin dispatcher and the agent sees an
// identical surface regardless of where bytes came from. The daemon is the
// authoritative security boundary for remote sources; the caps/formatting here
// are shared UX plus defense-in-depth.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { wrapUntrusted } from './untrusted.js';

// Bounded so the agent can't accidentally drown its own context on a 50K-file
// monorepo. These tracked the spike — adjust empirically.
export const MAX_LIST_RESULTS = 200;
export const MAX_GREP_RESULTS = 80;
export const MAX_FILE_CHARS = 12_000;
export const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.turbo', '.cache',
  '.pnpm-store', '.yarn', 'coverage', '.vercel', 'out', '_site',
]);

export interface FileSource {
  /** Fully-formatted `list_files` tool output for a glob pattern. */
  listFiles(pattern: string): Promise<string>;
  /**
   * Raw matching paths for a glob: no formatting, no untrusted wrapping, no
   * MAX_LIST_RESULTS truncation.
   *
   * `listFiles` is the agent's view: prose, capped, and wrapped as untrusted.
   * This is the worker's view, for deterministic pre-flight work that has to
   * reason about paths itself rather than hand them to a model, component
   * location (issue #164) being the first. Parsing the formatted string back
   * into paths would re-derive data already available, through a format
   * that exists for a different reader.
   *
   * Still repo-authored data: treat results as untrusted input if they ever
   * reach a prompt.
   */
  listPaths(pattern: string): Promise<string[]>;
  /** Fully-formatted `read_file` tool output for a repo-relative path. */
  readFile(relPath: string, offset?: number): Promise<string>;
  /** Fully-formatted `grep` tool output. */
  grep(args: { pattern: string; glob?: string; flags?: string }): Promise<string>;
  /**
   * Raw (unwrapped) file content, or null if missing / denied / not a file.
   * Used by deterministic pre-reads (chromePreread) that need the source
   * itself, not the tool-formatted block. Remote sources cap at MAX_FILE_CHARS.
   */
  readRaw(relPath: string): Promise<string | null>;
  /** Cheap existence check (answered from the manifest for remote sources). */
  exists(relPath: string): Promise<boolean>;
  /** Release any held resources (e.g. a relay socket). No-op for local. */
  close(): Promise<void>;
}

/**
 * The `list_files` result: a count, then up to `MAX_LIST_RESULTS` paths.
 * `cutOff` means the listing stopped at `MAX_WALK_MATCHES`, so the folder
 * holds more matches than the count says.
 */
export function formatFileList(matches: string[], cutOff = false): string {
  const shown = matches.slice(0, MAX_LIST_RESULTS);
  const count = cutOff
    ? `Found more than ${matches.length} matches. The listing stopped at ${MAX_WALK_MATCHES}, so some files are missing from it. List a sub-folder to see the rest, for example "packages/ui/**/*.tsx".`
    : `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}.`;
  const showing =
    matches.length > MAX_LIST_RESULTS ? ` Showing the first ${MAX_LIST_RESULTS}. Use a narrower pattern to see the others.` : '';
  // Paths are repo-authored, so wrap the list; keep the count line trusted.
  return [
    `${count}${showing}`,
    wrapUntrusted('repo file paths', shown.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
  ].join('\n');
}

// The original in-process implementation, unchanged in behaviour. Everything
// github/local flows through here so those paths stay identical.
export class LocalFsSource implements FileSource {
  constructor(private readonly repoRoot: string) {}

  async listFiles(pattern: string): Promise<string> {
    const { paths: matches, truncated: cutOff } = await walkAndGlobBounded(this.repoRoot, pattern);
    return formatFileList(matches, cutOff);
  }

  async readFile(relPath: string, offset = 0): Promise<string> {
    try {
      const abs = safeResolve(this.repoRoot, relPath);
      const stat = await fs.stat(abs);
      if (!stat.isFile()) return `Not a file: ${relPath}`;
      const buf = await fs.readFile(abs, 'utf8');
      const slice = buf.slice(offset, offset + MAX_FILE_CHARS);
      const truncated = buf.length > offset + MAX_FILE_CHARS;
      // Body is third-party repo source, so wrap it. max is above
      // MAX_FILE_CHARS so the default 8k cap doesn't re-truncate.
      return [
        `--- ${relPath} (${buf.length} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
        wrapUntrusted(`repo file: ${relPath}`, slice, { max: MAX_FILE_CHARS + 200 }),
      ].join('\n');
    } catch (err: any) {
      return `Error reading ${relPath}: ${err.message}`;
    }
  }

  async grep({ pattern, glob: globPat, flags = 'i' }: { pattern: string; glob?: string; flags?: string }): Promise<string> {
    // JS regex doesn't support grep's `l` flag for filename-only output;
    // strip it so the agent's grep-style intuition doesn't error. Also drop
    // g/y — they make the reused RegExp carry `lastIndex` across the per-line
    // `.test()`, silently skipping matches, and add nothing to a boolean scan.
    const safeFlags = flags.replace(/[^ims]/g, '');
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, safeFlags);
    } catch (err: any) {
      return `Invalid regex: ${err.message}`;
    }
    const pat = globPat ?? '**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json}';
    const files = await walkAndGlob(this.repoRoot, pat);
    const hits: string[] = [];
    for (const rel of files) {
      if (hits.length >= MAX_GREP_RESULTS) break;
      const abs = path.join(this.repoRoot, rel);
      let content: string;
      try {
        content = await fs.readFile(abs, 'utf8');
      } catch {
        continue;
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (hits.length >= MAX_GREP_RESULTS) break;
        if (regex.test(lines[i])) {
          const trimmed = lines[i].trim().slice(0, 240);
          hits.push(`${rel}:${i + 1}: ${trimmed}`);
        }
      }
    }
    // Matched lines are repo-authored, so wrap them; keep the count trusted.
    return hits.length
      ? `${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length >= MAX_GREP_RESULTS ? ' (capped)' : ''}:\n${wrapUntrusted('repo grep results', hits.join('\n'), { max: MAX_GREP_RESULTS * 400 })}`
      : 'No matches.';
  }

  async listPaths(pattern: string): Promise<string[]> {
    return walkAndGlob(this.repoRoot, pattern);
  }

  async readRaw(relPath: string): Promise<string | null> {
    try {
      const abs = safeResolve(this.repoRoot, relPath);
      const stat = await fs.stat(abs);
      if (!stat.isFile()) return null;
      return await fs.readFile(abs, 'utf8');
    } catch {
      return null;
    }
  }

  async exists(relPath: string): Promise<boolean> {
    try {
      await fs.access(safeResolve(this.repoRoot, relPath));
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    // Nothing to release for a local checkout.
  }
}

// ---- shared file-walking + glob helpers (moved verbatim from tools.ts) ----

export function safeResolve(repoRoot: string, rel: string): string {
  const resolved = path.resolve(repoRoot, rel);
  if (!resolved.startsWith(repoRoot + path.sep) && resolved !== repoRoot) {
    throw new Error(`path escapes repo root: ${rel}`);
  }
  return resolved;
}

/**
 * The most matches one listing collects. A listing that reaches it is cut
 * off: list a sub-folder to see the rest. The walk starts at the folder the
 * pattern names (`packages/ui/**` starts in `packages/ui`), so a sub-folder
 * listing gets the whole limit to itself.
 */
export const MAX_WALK_MATCHES = MAX_LIST_RESULTS * 4;

export async function walkAndGlob(root: string, pattern: string): Promise<string[]> {
  return (await walkAndGlobBounded(root, pattern)).paths;
}

/** Like `walkAndGlob`, and says whether the listing was cut off at `MAX_WALK_MATCHES`. */
export async function walkAndGlobBounded(
  root: string,
  pattern: string,
): Promise<{ paths: string[]; truncated: boolean }> {
  const regex = globToRegex(pattern);
  let start = '';
  const prefix = literalDirPrefix(pattern);
  if (prefix) {
    try {
      start = path.relative(root, safeResolve(root, prefix));
      // The walk never follows a symlinked folder, so the start must not be
      // one that leads out of the root either.
      const [realRoot, realStart] = await Promise.all([fs.realpath(root), fs.realpath(path.join(root, start))]);
      if (realStart !== realRoot && !realStart.startsWith(realRoot + path.sep)) {
        return { paths: [], truncated: false };
      }
    } catch {
      return { paths: [], truncated: false };
    }
  }
  const out: string[] = [];
  const state = { truncated: false };
  await walk(root, start, out, regex, state);
  return { paths: out.sort(), truncated: state.truncated };
}

/**
 * The folder a glob names before its first wildcard: `packages/ui` for
 * `packages/ui/src/**\/*.tsx`. Empty when the pattern starts with one.
 */
export function literalDirPrefix(pattern: string): string {
  const segments = pattern.replace(/^\.\//, '').split('/');
  segments.pop(); // the last segment names files, not a folder
  const literal: string[] = [];
  for (const seg of segments) {
    if (/[*?{}[\]]/.test(seg)) break;
    if (seg === '' || seg === '.') continue;
    literal.push(seg);
  }
  return literal.join('/');
}

async function walk(
  root: string,
  rel: string,
  out: string[],
  regex: RegExp,
  state: { truncated: boolean },
): Promise<void> {
  if (state.truncated) return;
  const abs = path.join(root, rel);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (state.truncated) return;
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      await walk(root, childRel, out, regex, state);
    } else if (entry.isFile()) {
      if (!regex.test(childRel)) continue;
      if (out.length >= MAX_WALK_MATCHES) {
        state.truncated = true;
        return;
      }
      out.push(childRel);
    }
  }
}

// Matches a filesystem-relative path against a glob supporting `*`, `**`, `?`,
// and brace `{a,b}` expansion. Exported so RemoteSocketSource can answer
// list/glob locally from the streamed manifest with identical semantics.
export function globToRegex(pattern: string): RegExp {
  const expanded = expandBraces(pattern);
  const alternatives = expanded.map(globPartToRegex).join('|');
  return new RegExp(`^(?:${alternatives})$`);
}

function expandBraces(p: string): string[] {
  const m = p.match(/^([^{]*)\{([^}]+)\}(.*)$/);
  if (!m) return [p];
  const [, pre, choices, post] = m;
  return choices.split(',').flatMap((c) => expandBraces(`${pre}${c}${post}`));
}

function globPartToRegex(p: string): string {
  let out = '';
  let i = 0;
  while (i < p.length) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        out += '.*';
        i += 2;
        if (p[i] === '/') i++;
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      out += '[^/]';
      i++;
    } else if ('.+^$()|[]\\'.includes(c)) {
      out += '\\' + c;
      i++;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/**
 * The folder that holds a design system's manifest, inside a clone of its
 * repository. This is the manifest's `repo.path`: Convex stores it as part of
 * `manifestPath`, so `packages/ui/statecraft.yaml` gives `packages/ui`. A
 * manifest at the root, or no manifest path, gives the clone itself.
 *
 * Throws when the folder is missing or lies outside the clone, for example
 * through `..` or a symlink.
 */
export async function manifestFolderIn(
  cloneRoot: string,
  manifestPath: string | null | undefined,
): Promise<{ rel: string; abs: string }> {
  const dir = path.posix.dirname((manifestPath ?? '').trim().replace(/\\/g, '/'));
  if (dir === '.' || dir === '' || dir === '/') return { rel: '', abs: cloneRoot };
  const outside = new Error(`The manifest path "${manifestPath}" must be inside the repository.`);
  if (path.posix.isAbsolute(dir)) throw outside;
  let abs: string;
  try {
    abs = safeResolve(cloneRoot, dir);
  } catch {
    throw outside;
  }
  let real: string;
  let realRoot: string;
  try {
    [realRoot, real] = await Promise.all([fs.realpath(cloneRoot), fs.realpath(abs)]);
  } catch {
    throw new Error(`The repository has no folder "${dir}", which the design system's manifest names.`);
  }
  if (real === realRoot) return { rel: '', abs: cloneRoot };
  if (!real.startsWith(realRoot + path.sep)) throw outside;
  if (!(await fs.stat(real)).isDirectory()) {
    throw new Error(`"${dir}" in the repository is not a folder.`);
  }
  return { rel: path.relative(cloneRoot, abs).split(path.sep).join('/'), abs };
}
