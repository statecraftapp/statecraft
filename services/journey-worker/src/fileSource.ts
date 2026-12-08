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

// The original in-process implementation, unchanged in behaviour. Everything
// github/local flows through here so those paths stay identical.
export class LocalFsSource implements FileSource {
  constructor(private readonly repoRoot: string) {}

  async listFiles(pattern: string): Promise<string> {
    const matches = await walkAndGlob(this.repoRoot, pattern);
    const truncated = matches.length > MAX_LIST_RESULTS;
    const head = matches.slice(0, MAX_LIST_RESULTS);
    // Paths are repo-authored, so wrap the list; keep the count line trusted.
    return [
      `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
      wrapUntrusted('repo file paths', head.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
    ].join('\n');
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

export async function walkAndGlob(root: string, pattern: string): Promise<string[]> {
  const regex = globToRegex(pattern);
  const out: string[] = [];
  await walk(root, '', out, regex);
  return out.sort();
}

async function walk(root: string, rel: string, out: string[], regex: RegExp): Promise<void> {
  if (out.length >= MAX_LIST_RESULTS * 4) return;
  const abs = path.join(root, rel);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      await walk(root, childRel, out, regex);
    } else if (entry.isFile()) {
      if (regex.test(childRel)) out.push(childRel);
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
