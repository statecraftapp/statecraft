// Local mode: read a folder on this machine directly.
//
// On a team server the worker is on another machine, so a folder run gets its
// files from the user's daemon over the relay (`remoteSource.ts`). In Local
// mode the worker runs on the user's own machine, and the daemon records the
// folder's canonical path on the run (`folderLocalPath`). The worker then reads
// that path itself. It never guesses or searches for a folder. On a team
// server, no recorded path means the relay. In Local mode the relay does not
// run, so a folder run with no recorded path fails at once with
// `FOLDER_PATH_NOT_RECORDED_MESSAGE`.
//
// The agent must see the same files either way, so the listing goes through
// the daemon's rules (`folderFilter.ts`) plus git's own ignore rules:
//
//   - Inside a git work tree, the listing is `git ls-files --cached --others
//     --exclude-standard`, which applies `.gitignore`, `.git/info/exclude` and
//     the user's global excludes file. Nested repositories are listed with
//     their own rules.
//   - Outside one, every file is listed. The daemon's walker also applies
//     `.gitignore` only inside a git repository.
//   - Symlinks are never listed or followed, and pruned directories and
//     secret-looking paths are dropped.
//
// Reads are gated on that listing, so a hidden file cannot be read by guessing
// its name.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isLocalSingleUser } from './config.js';
import {
  type FileSource,
  MAX_FILE_CHARS,
  MAX_GREP_RESULTS,
  MAX_LIST_RESULTS,
  globToRegex,
} from './fileSource.js';
import { IMPORT_SETUP_MANIFEST } from './dsImport/setupCommand.js';
import { isPrunedRel, isSensitiveRel, normalizeRel } from './folderFilter.js';
import { wrapUntrusted } from './untrusted.js';
import { markWorkerCopy, unmarkWorkerCopy } from './workerCopies.js';
import { resolveInside } from './pathInside.js';
import { log } from './log.js';
import type { ConvexClientWrapper } from './convexClient.js';
import type { Id } from '../../../convex/_generated/dataModel.js';

/** A text read of a file bigger than this is refused, as the daemon does. */
const MAX_TEXT_READ_BYTES = 2_000_000;
const DEFAULT_GREP_GLOB = '**/*.{ts,tsx,js,jsx,vue,mjs,cjs,html,json}';
const COPY_CONCURRENCY = 16;

export interface FolderEntry {
  path: string;
  size: number;
}

/** The recorded folder is gone or is not a folder. The message names the path. */
export class LocalFolderMissingError extends Error {
  constructor(public readonly folderPath: string) {
    super(
      `The folder ${folderPath} no longer exists on this computer. Move it back, or choose the folder again in Statecraft, then try again.`,
    );
    this.name = 'LocalFolderMissingError';
  }
}

/**
 * Local mode: the failure message for a folder run with no recorded path. A
 * run created by an older version of Statecraft has only a relay grant, and
 * the relay does not run in Local mode.
 */
export const FOLDER_PATH_NOT_RECORDED_MESSAGE =
  'This run was started by an older version of Statecraft and cannot read your folder. Start it again.';

/**
 * Whether a folder run must fail with `FOLDER_PATH_NOT_RECORDED_MESSAGE`: in
 * Local mode, with no recorded path. Team servers use the relay instead.
 */
export function folderPathNotRecorded(run: {
  repoSource?: { kind: string };
  folderLocalPath?: string;
}): boolean {
  return isLocalSingleUser() && run.repoSource?.kind === 'folder' && !run.folderLocalPath?.trim();
}

/**
 * The folder a run should read directly, or null when it should use the relay.
 * Only in Local mode, and only when the daemon recorded a path on the run.
 */
export function localFolderPathFor(run: { folderLocalPath?: string }): string | null {
  if (!isLocalSingleUser()) return null;
  const p = run.folderLocalPath?.trim();
  return p ? p : null;
}

/** Resolve the recorded path to its real path, or throw `LocalFolderMissingError`. */
export async function resolveLocalFolder(folderPath: string): Promise<string> {
  if (!path.isAbsolute(folderPath)) throw new LocalFolderMissingError(folderPath);
  try {
    const real = await fs.realpath(folderPath);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new LocalFolderMissingError(folderPath);
    return real;
  } catch (err) {
    if (err instanceof LocalFolderMissingError) throw err;
    throw new LocalFolderMissingError(folderPath);
  }
}

// ---- listing ---------------------------------------------------------------

function runGit(cwd: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out), stderr }));
  });
}

async function insideGitWorkTree(dir: string): Promise<boolean> {
  const res = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  return res.code === 0 && res.stdout.toString().trim() === 'true';
}

/** Paths git lists under `dir`, relative to it. Directory entries end in `/`. */
async function gitListed(dir: string): Promise<string[]> {
  const res = await runGit(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (res.code !== 0) {
    throw new Error(`git could not list ${dir}: ${res.stderr.trim().slice(0, 300)}`);
  }
  const seen = new Set<string>();
  for (const p of res.stdout.toString('utf8').split('\0')) {
    if (p) seen.add(p);
  }
  return [...seen];
}

async function addIfFile(root: string, rel: string, out: FolderEntry[]): Promise<'file' | 'dir' | 'skip'> {
  let stat;
  try {
    stat = await fs.lstat(path.join(root, rel));
  } catch {
    return 'skip'; // tracked but deleted from the working tree
  }
  if (stat.isDirectory()) return 'dir';
  if (!stat.isFile()) return 'skip'; // symlinks and special files
  if (isSensitiveRel(rel) || isPrunedRel(rel)) return 'skip';
  out.push({ path: rel, size: stat.size });
  return 'file';
}

async function listWithGit(root: string, relDir: string, out: FolderEntry[]): Promise<void> {
  const abs = relDir ? path.join(root, relDir) : root;
  for (const entry of await gitListed(abs)) {
    const trimmed = entry.replace(/\/+$/, '');
    if (!trimmed || trimmed === '.') continue;
    const rel = relDir ? `${relDir}/${trimmed}` : trimmed;
    if (isPrunedRel(rel)) continue;
    const kind = await addIfFile(root, rel, out);
    // An initialized submodule or untracked nested repository has its own
    // `.git`; an uninitialized submodule gitlink has none, and running git
    // inside it climbs back to the parent repository and prints `./`.
    if (kind === 'dir') {
      const hasOwnGit = await fs.lstat(path.join(root, rel, '.git')).then(
        () => true,
        () => false,
      );
      if (hasOwnGit) await listWithGit(root, rel, out);
      else await listByWalking(root, rel, out);
    }
  }
}

async function listByWalking(root: string, relDir: string, out: FolderEntry[]): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(relDir ? path.join(root, relDir) : root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
    if (isPrunedRel(rel)) continue;
    if (entry.isDirectory()) await listByWalking(root, rel, out);
    else if (entry.isFile() && !isSensitiveRel(rel)) {
      const stat = await fs.stat(path.join(root, rel)).catch(() => null);
      if (stat) out.push({ path: rel, size: stat.size });
    }
  }
}

/**
 * Every file in `root` the agent may see, sorted by path. `root` must already
 * be a real path (see `resolveLocalFolder`).
 */
export async function listFolderFiles(root: string): Promise<FolderEntry[]> {
  const out: FolderEntry[] = [];
  if (await insideGitWorkTree(root)) await listWithGit(root, '', out);
  else await listByWalking(root, '', out);
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

// ---- the agent's file source -------------------------------------------------

/**
 * `FileSource` over a folder on this machine. Same tool output as
 * `RemoteSocketSource`, without the relay or its caps.
 */
export class LocalFolderSource implements FileSource {
  private readonly allowed: Set<string>;

  private constructor(
    readonly root: string,
    private readonly files: FolderEntry[],
  ) {
    this.allowed = new Set(files.map((f) => f.path));
  }

  static async open(root: string): Promise<LocalFolderSource> {
    // Confinement compares real paths, so the root must be one too.
    const real = await fs.realpath(root);
    return new LocalFolderSource(real, await listFolderFiles(real));
  }

  entries(): ReadonlyArray<FolderEntry> {
    return this.files;
  }

  /** Absolute path for an allowed file, or null when it is hidden or escapes. */
  private async resolve(relPath: string): Promise<string | null> {
    const rel = normalizeRel(relPath);
    if (!rel || !this.allowed.has(rel)) return null;
    const abs = path.join(this.root, rel);
    try {
      const stat = await fs.lstat(abs);
      if (!stat.isFile()) return null;
      const real = await fs.realpath(abs);
      if (!real.startsWith(this.root + path.sep)) return null;
      return real;
    } catch {
      return null;
    }
  }

  async listFiles(pattern: string): Promise<string> {
    const matches = await this.listPaths(pattern);
    const truncated = matches.length > MAX_LIST_RESULTS;
    const head = matches.slice(0, MAX_LIST_RESULTS);
    return [
      `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
      wrapUntrusted('repo file paths', head.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
    ].join('\n');
  }

  async listPaths(pattern: string): Promise<string[]> {
    let regex: RegExp;
    try {
      regex = globToRegex(pattern);
    } catch {
      return [];
    }
    return this.files.map((f) => f.path).filter((p) => regex.test(p));
  }

  async readFile(relPath: string, offset = 0): Promise<string> {
    const rel = normalizeRel(relPath);
    if (!rel || !this.allowed.has(rel)) {
      const exists = rel ? await fs.access(path.join(this.root, rel)).then(() => true, () => false) : false;
      return exists
        ? `Access to ${relPath} was denied (it matches a protected/secret path and cannot be read).`
        : `Error reading ${relPath}: not found`;
    }
    const abs = await this.resolve(rel);
    if (!abs) return `Access to ${relPath} was denied (it matches a protected/secret path and cannot be read).`;
    try {
      const stat = await fs.stat(abs);
      if (stat.size > MAX_TEXT_READ_BYTES) {
        return `File ${relPath} is too large to read (${stat.size} bytes). Use grep or a more specific file.`;
      }
      const buf = await fs.readFile(abs, 'utf8');
      const slice = buf.slice(offset, offset + MAX_FILE_CHARS);
      const truncated = buf.length > offset + MAX_FILE_CHARS;
      return [
        `--- ${relPath} (${buf.length} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
        wrapUntrusted(`repo file: ${relPath}`, slice, { max: MAX_FILE_CHARS + 200 }),
      ].join('\n');
    } catch (err) {
      return `Error reading ${relPath}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async grep({ pattern, glob: globPat, flags = 'i' }: { pattern: string; glob?: string; flags?: string }): Promise<string> {
    const safeFlags = flags.replace(/[^ims]/g, '');
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, safeFlags);
    } catch (err) {
      return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
    }
    let fileRegex: RegExp;
    try {
      fileRegex = globToRegex(globPat ?? DEFAULT_GREP_GLOB);
    } catch {
      fileRegex = globToRegex(DEFAULT_GREP_GLOB);
    }
    const hits: string[] = [];
    for (const entry of this.files) {
      if (hits.length >= MAX_GREP_RESULTS) break;
      if (entry.size > MAX_TEXT_READ_BYTES || !fileRegex.test(entry.path)) continue;
      const abs = await this.resolve(entry.path);
      if (!abs) continue;
      let content: string;
      try {
        content = await fs.readFile(abs, 'utf8');
      } catch {
        continue;
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length && hits.length < MAX_GREP_RESULTS; i++) {
        if (regex.test(lines[i])) hits.push(`${entry.path}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
      }
    }
    return hits.length
      ? `${hits.length} match${hits.length === 1 ? '' : 'es'}${hits.length >= MAX_GREP_RESULTS ? ' (capped)' : ''}:\n${wrapUntrusted('repo grep results', hits.join('\n'), { max: MAX_GREP_RESULTS * 400 })}`
      : 'No matches.';
  }

  async readRaw(relPath: string): Promise<string | null> {
    const abs = await this.resolve(relPath);
    if (!abs) return null;
    try {
      return await fs.readFile(abs, 'utf8');
    } catch {
      return null;
    }
  }

  async exists(relPath: string): Promise<boolean> {
    const rel = normalizeRel(relPath);
    return !!rel && this.allowed.has(rel);
  }

  async close(): Promise<void> {
    // Nothing to release.
  }
}

// ---- a writable copy ---------------------------------------------------------

export interface CopiedFolder {
  repoRoot: string;
  cleanup: () => Promise<void>;
  /** sha256 of every copied file, keyed by relative path. See `materializeFolder.ts`. */
  hashes: Map<string, string>;
}

/**
 * Copy the visible files of a local folder into a new temp directory.
 *
 * For runs whose agent edits files (preview builds and handoffs). The user's
 * folder is only ever changed by an approved write-back, so the agent works on
 * a copy. The copy has the same files the relay would have served, without its
 * file-count and file-size caps.
 */
export async function copyFolderToTemp(opts: {
  root: string;
  runId: string;
  tmpPrefix?: string;
}): Promise<CopiedFolder> {
  const { root, runId, tmpPrefix = 'folder' } = opts;
  const files = await listFolderFiles(root);
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), `${tmpPrefix}-${runId}-`));
  await markWorkerCopy(repoRoot);
  const cleanup = async () => {
    unmarkWorkerCopy(repoRoot);
    await fs.rm(repoRoot, { recursive: true, force: true }).catch(() => undefined);
  };
  const hashes = new Map<string, string>();
  try {
    let cursor = 0;
    const copyNext = async (): Promise<void> => {
      for (;;) {
        const idx = cursor++;
        if (idx >= files.length) return;
        const rel = files[idx].path;
        const src = path.join(root, rel);
        const dest = path.join(repoRoot, rel);
        const buf = await fs.readFile(src).catch(() => null);
        if (!buf) continue; // removed since the listing
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, buf);
        hashes.set(rel, createHash('sha256').update(buf).digest('hex'));
      }
    };
    await Promise.all(Array.from({ length: Math.min(COPY_CONCURRENCY, files.length || 1) }, copyNext));
  } catch (err) {
    await cleanup();
    throw err;
  }
  return { repoRoot, cleanup, hashes };
}

// ---- build output for a design system in a local folder -----------------------

/**
 * Build directories untouched for longer than this are removed, unless the
 * run has not ended. This covers runs whose own clean-up never happened,
 * such as a worker stopped mid-run, and runs that no longer exist. A run that
 * ends removes its own directory: see `removeLocalBuildDir`.
 */
const BUILD_DIR_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The file a failed run keeps in its build directory. See `setupCommand.ts`. */
const KEPT_ON_FAILURE = IMPORT_SETUP_MANIFEST;

/**
 * A Statecraft-owned directory for one design-system run's manifest and built
 * bundle, kept between the analysis and the publish of the same run. Never
 * inside the user's folder. The run removes it when it ends.
 *
 * Directories untouched for 7 days are removed on the way in, once
 * `readStatus` says their run has ended or no longer exists (null). An
 * analysis waiting for the user to publish keeps its directory however long
 * it waits. A status that cannot be read keeps the directory. The build
 * scratch is not here: see `localScratchDir`.
 */
export async function localBuildDir(
  cacheDir: string,
  runId: string,
  readStatus: (runId: string) => Promise<string | null>,
): Promise<string> {
  const base = path.join(cacheDir, 'ds-build');
  await fs.mkdir(base, { recursive: true });
  const now = Date.now();
  for (const name of await fs.readdir(base).catch(() => [] as string[])) {
    if (name === runId) continue;
    const dir = path.join(base, name);
    const stat = await fs.stat(dir).catch(() => null);
    if (!stat || now - stat.mtimeMs <= BUILD_DIR_MAX_AGE_MS) continue;
    const status = await readStatus(name).then(
      (s) => ({ known: true as const, s }),
      () => ({ known: false as const, s: null }),
    );
    if (!status.known) continue;
    if (status.s === null || runHasEnded(status.s)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  const dir = path.join(base, runId);
  await fs.mkdir(dir, { recursive: true });
  // Touch it, so an active run's directory is never the oldest.
  await fs.utimes(dir, new Date(), new Date()).catch(() => undefined);
  return dir;
}

/** Run statuses after which a design-system run does nothing more. */
const ENDED_STATUSES = new Set(['done', 'failed']);

/** Whether a design-system run with this status has ended. */
export function runHasEnded(status: string | null | undefined): boolean {
  return !!status && ENDED_STATUSES.has(status);
}

/**
 * Remove a run's build directory when the run ends, whatever the outcome.
 * A failed run keeps only its setup manifest, because the daemon checks the
 * command the failure offers against it before running it (see
 * `setupCommand.ts`). The 7-day rule in `localBuildDir` removes that file
 * later. Nothing is removed when the worker starts, because a run can span
 * a restart.
 */
export async function removeLocalBuildDir(
  cacheDir: string,
  runId: string,
  opts: { failed: boolean },
): Promise<void> {
  // A run id is a plain id. Anything else could point outside the cache.
  if (!/^[A-Za-z0-9_-]+$/.test(runId)) return;
  const dir = path.join(cacheDir, 'ds-build', runId);
  if (!opts.failed) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  const names = await fs.readdir(dir).catch(() => null);
  if (!names) return;
  if (!names.includes(KEPT_ON_FAILURE)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  for (const name of names) {
    if (name === KEPT_ON_FAILURE) continue;
    await fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Remove a run's build directory if the run has ended. `readStatus` reads the
 * run's status after the worker's last write. A run that has not ended, such
 * as one waiting for the user to publish, keeps its directory.
 */
export async function removeLocalBuildDirIfEnded(
  cacheDir: string,
  runId: string,
  readStatus: () => Promise<string | null | undefined>,
): Promise<void> {
  const status = await readStatus().catch(() => null);
  if (!runHasEnded(status)) return;
  await removeLocalBuildDir(cacheDir, runId, { failed: status === 'failed' });
}

// ---- build scratch for a design system in a local folder -------------------

/** The scratch base the daemon's own live build uses inside a repository. */
export const LIVE_SCRATCH_DIR = '.statecraft-live-build';
/** The scratch for design-system import runs, inside `LIVE_SCRATCH_DIR`. */
const IMPORT_SCRATCH_NAME = '_ds-import';

/**
 * The build scratch for a design-system run in a local folder.
 *
 * It is inside the folder, at the same place as the daemon's live build
 * (`scratch_dir_for` in `daemon/core/src/importer/bundler.rs`). A scratch
 * outside the folder breaks the build: the generated entry and peer modules
 * resolve packages from the scratch's own location, so a React build cannot
 * find `scheduler` in the folder's `node_modules`. Like the daemon, the scratch
 * sits under `installCwd` when that is a subdirectory of the folder.
 */
export function localScratchDir(root: string, installCwd?: string): string {
  let anchor = root;
  if (installCwd && installCwd.trim() && installCwd.trim() !== '.') {
    // Only a folder inside `root`, after following links. `..`, an absolute
    // path or a link that leads out keeps the scratch at the root.
    const joined = resolveInside(root, installCwd);
    if (joined && joined !== path.resolve(root)) anchor = joined;
  }
  return path.join(anchor, LIVE_SCRATCH_DIR, IMPORT_SCRATCH_NAME);
}

/**
 * The folder `statecraft publish` treats as the repository for a run in a
 * local folder. The manifest's relative paths, such as `build.entry` and
 * `install.cwd`, resolve from it.
 *
 * - A manifest checked into the folder, as in a PR review, resolves from its
 *   own folder. This is what the daemon's live build does. For
 *   `packages/ui/statecraft.yaml` the root is `<checkout>/packages/ui`.
 * - A manifest Statecraft wrote outside the folder resolves from the checkout.
 */
export function localPublishRoot(checkoutRoot: string, repoManifestPath?: string): string {
  return repoManifestPath === undefined ? checkoutRoot : path.dirname(repoManifestPath);
}

/**
 * Make sure git ignores the scratch that `statecraft publish` created.
 *
 * The CLI creates the scratch only after its check for a folder that needs
 * setting up, so this runs after the CLI and creates nothing itself. When the
 * scratch does not exist, for example because the CLI stopped with "Folder
 * needs setting up", it does nothing.
 *
 * The CLI writes a `.gitignore` holding `*` in the scratch base. If git still
 * does not ignore the scratch, its path is added to the repository's own
 * `.git/info/exclude`, and the worker log says so. The repository's
 * `.gitignore` is never changed. Returns true when it changed the exclude file.
 */
export async function ignoreLocalScratch(root: string, scratch: string): Promise<boolean> {
  const base = path.dirname(scratch);
  if (!(await fs.access(scratch).then(() => true, () => false))) return false;
  const seed = path.join(base, '.gitignore');
  if (!(await fs.access(seed).then(() => true, () => false))) {
    await fs.writeFile(seed, '*\n', 'utf8');
  }
  if (!(await insideGitWorkTree(root))) return false;
  const probe = path.join(scratch, 'bundle.js');
  const checked = await runGit(root, ['check-ignore', '-q', '--no-index', probe]);
  if (checked.code === 0) return false;
  const where = await runGit(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (where.code !== 0) return false;
  const exclude = path.resolve(root, where.stdout.toString().trim());
  const rel = path.relative(root, base).split(path.sep).join('/');
  const current = await fs.readFile(exclude, 'utf8').catch(() => '');
  const line = `/${rel}/`;
  if (current.split('\n').some((l) => l.trim() === line)) return false;
  await fs.mkdir(path.dirname(exclude), { recursive: true });
  await fs.appendFile(exclude, `${current && !current.endsWith('\n') ? '\n' : ''}${line}\n`, 'utf8');
  log.info('local folder: added the build scratch to .git/info/exclude', { exclude, line });
  return true;
}

/**
 * The `readStatus` for `localBuildDir`: a run's status from Convex, or null
 * when the run no longer exists. A failed lookup throws, which keeps the
 * directory.
 */
export function dsRunStatusReader(
  client: Pick<ConvexClientWrapper, 'getDsRunStatus'>,
  serviceToken: string,
): (runId: string) => Promise<string | null> {
  return async (runId) => {
    // A name that is not a plain id is not a run's directory. Leave it.
    if (!/^[A-Za-z0-9_-]+$/.test(runId)) throw new Error('not a run id');
    const row = await client.getDsRunStatus(serviceToken, runId as Id<'runs'>);
    return row ? row.status : null;
  };
}
