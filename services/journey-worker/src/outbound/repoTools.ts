// Read-only repo-exploration tools shared by the outbound families (proposal /
// export). betaZodTool + list_files / read_file / grep / read_package_json +
// safeResolve + the glob walker are copied verbatim from `../tools.ts` and
// `../dsImport/tools.ts` (the established copy-per-module convention in this
// codebase). Everything here is repoRoot-relative and path-traversal-guarded;
// nothing writes.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod/v4';
import type { OutboundToolDef } from './agentLoop.js';
import { wrapUntrusted } from '../untrusted.js';

export function betaZodTool(opts: {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (args: any) => Promise<string>;
}): OutboundToolDef {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const jsonSchema = z.toJSONSchema(opts.inputSchema as any);
  return {
    name: opts.name,
    description: opts.description,
    jsonSchema,
    run: async (args: unknown) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const parsed = (opts.inputSchema as any).parse(args);
      return opts.run(parsed);
    },
  };
}

const MAX_LIST_RESULTS = 200;
const MAX_GREP_RESULTS = 80;
const MAX_FILE_CHARS = 12_000;
const IGNORE_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', '.turbo', '.cache',
  '.pnpm-store', '.yarn', 'coverage', '.vercel', 'out', '_site',
]);

// Path-traversal guard — reject anything resolving outside the repo root.
// Exported: the export write tools re-use it to gate write_file / move_file.
export function safeResolve(repoRoot: string, rel: string): string {
  const resolved = path.resolve(repoRoot, rel);
  if (!resolved.startsWith(repoRoot + path.sep) && resolved !== repoRoot) {
    throw new Error(`path escapes repo root: ${rel}`);
  }
  return resolved;
}

export function makeRepoReadTools(repoRoot: string): {
  listFiles: OutboundToolDef;
  readFile: OutboundToolDef;
  grepTool: OutboundToolDef;
  readPackageJson: OutboundToolDef;
} {
  const listFiles = betaZodTool({
    name: 'list_files',
    description:
      "List files in the repo matching a glob pattern (e.g. 'src/**/*.tsx', 'package.json'). Returns up to 200 results, relative to the repo root. Start broad, then narrow.",
    inputSchema: z.object({ pattern: z.string().describe('Glob pattern relative to repo root') }),
    run: async ({ pattern }: { pattern: string }) => {
      const matches = await walkAndGlob(repoRoot, pattern);
      const truncated = matches.length > MAX_LIST_RESULTS;
      const head = matches.slice(0, MAX_LIST_RESULTS);
      // Paths are repo-authored (third-party). Keep the trusted count line
      // outside; wrap the path list. Bounded by MAX_LIST_RESULTS, so the max
      // sits above any possible output — never re-truncates.
      return [
        `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
        wrapUntrusted('repo file paths', head.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
      ].join('\n');
    },
  });

  const readFile = betaZodTool({
    name: 'read_file',
    description:
      'Read a file from the repo. Path is relative to repo root. Truncated at 12,000 characters — use an offset to page.',
    inputSchema: z.object({ path: z.string(), offset: z.number().int().nonnegative().optional() }),
    run: async ({ path: relPath, offset = 0 }: { path: string; offset?: number }) => {
      try {
        const abs = safeResolve(repoRoot, relPath);
        const stat = await fs.stat(abs);
        if (!stat.isFile()) return `Not a file: ${relPath}`;
        const buf = await fs.readFile(abs, 'utf8');
        const slice = buf.slice(offset, offset + MAX_FILE_CHARS);
        const truncated = buf.length > offset + MAX_FILE_CHARS;
        // Trusted header stays outside; the file body is third-party repo
        // source — wrap it. Pass max above MAX_FILE_CHARS so wrapUntrusted's
        // default 8k cap doesn't silently re-truncate what the agent used to see.
        return [
          `--- ${relPath} (${buf.length} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
          wrapUntrusted(`repo file: ${relPath}`, slice, { max: MAX_FILE_CHARS + 200 }),
        ].join('\n');
      } catch (err) {
        return `Error reading ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  const grepTool = betaZodTool({
    name: 'grep',
    description:
      "Search for a regex pattern in files matching a glob. Returns up to 80 'path:line: content' matches. Use it to find how DS components are imported, router config, styling setup, etc.",
    inputSchema: z.object({
      pattern: z.string().describe('JavaScript regex pattern'),
      glob: z.string().optional(),
      flags: z.string().optional(),
    }),
    run: async ({ pattern, glob: globPat, flags = 'i' }: { pattern: string; glob?: string; flags?: string }) => {
      // Only stateless flags — g/y make `.test()` carry `lastIndex` across the
      // per-line reuse of this one RegExp, silently skipping matches. They add
      // nothing to a per-line boolean scan, so drop them.
      const safeFlags = flags.replace(/[^ims]/g, '');
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, safeFlags);
      } catch (err) {
        return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
      }
      const pat = globPat ?? '**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json,css,scss}';
      const files = await walkAndGlob(repoRoot, pat);
      const hits: string[] = [];
      for (const rel of files) {
        if (hits.length >= MAX_GREP_RESULTS) break;
        const abs = path.join(repoRoot, rel);
        let content: string;
        try {
          content = await fs.readFile(abs, 'utf8');
        } catch {
          continue;
        }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (hits.length >= MAX_GREP_RESULTS) break;
          if (regex.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
        }
      }
      // Trusted count line outside; the matched lines are repo-authored — wrap
      // them. Bounded by MAX_GREP_RESULTS, so max sits above any real output.
      return hits.length
        ? `${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length >= MAX_GREP_RESULTS ? ' (capped)' : ''}:\n${wrapUntrusted('repo grep results', hits.join('\n'), { max: MAX_GREP_RESULTS * 400 })}`
        : 'No matches.';
    },
  });

  const readPackageJson = betaZodTool({
    name: 'read_package_json',
    description:
      'Read a package.json (default: repo-root) and get a curated summary — name, type, scripts, dependency names, and which lockfiles sit beside it. Use this first to learn the repo\'s toolchain + conventions.',
    inputSchema: z.object({ path: z.string().optional().describe("Defaults to 'package.json'") }),
    run: async ({ path: relPath = 'package.json' }: { path?: string }) => {
      try {
        const abs = safeResolve(repoRoot, relPath);
        const raw = await fs.readFile(abs, 'utf8');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const pkg = JSON.parse(raw) as Record<string, any>;
        const dir = path.dirname(abs);
        const lockfiles: string[] = [];
        for (const lf of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
          try {
            await fs.stat(path.join(dir, lf));
            lockfiles.push(lf);
          } catch {
            /* absent */
          }
        }
        // name/scripts/dependency-name values are repo-controlled — wrap the
        // summary. Bounded by the field set; generous max never re-truncates.
        return wrapUntrusted(
          `repo package.json: ${relPath}`,
          JSON.stringify(
            {
              name: pkg.name,
              version: pkg.version,
              private: pkg.private,
              type: pkg.type,
              packageManager: pkg.packageManager,
              scripts: pkg.scripts ?? {},
              dependencies: Object.keys(pkg.dependencies ?? {}),
              devDependencies: Object.keys(pkg.devDependencies ?? {}),
              peerDependencies: Object.keys(pkg.peerDependencies ?? {}),
              workspaces: pkg.workspaces,
              lockfiles,
            },
            null,
            2,
          ),
          { max: 40_000 },
        );
      } catch (err) {
        return `Error reading ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  });

  return { listFiles, readFile, grepTool, readPackageJson };
}

// ---- glob walker (verbatim from ../tools.ts) ----

async function walkAndGlob(root: string, pattern: string): Promise<string[]> {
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

function globToRegex(pattern: string): RegExp {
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
