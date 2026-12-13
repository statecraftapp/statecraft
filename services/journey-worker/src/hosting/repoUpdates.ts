// "Update from repo": keep a clone of a design system's repo, publish it, and
// run its dev server. See `convex/repoUpdates.ts` for the request side.
//
// Each update makes a fresh clone in its own folder, publishes from it, then
// moves the dev server over and deletes the previous clone. A failed update
// leaves the previous clone and dev server running.
//
// Dev servers live outside any run, for as long as the worker runs. When the
// worker starts it starts them again from the clones it kept.

import { spawn, type ChildProcess } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import type { ConvexHttpClient } from 'convex/browser';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../../../convex/_generated/api.js';
import type { Id } from '../../../../convex/_generated/dataModel.js';
import { toRepoRef } from '../../../../convex/lib/repoCredential.js';
import { buildChildEnv } from '../childEnv.js';
import { log } from '../log.js';
import { cloneTargetFor, credentialFrom, shallowCloneRepo } from '../repoIngest/git.js';
import { pickLastJsonLine, spawnAndCollect } from '../dsImport/processPublishRun.js';
import { STATECRAFT_CLONE_FLAG } from '../dsImport/bundlerRunner.js';
import { resolveInside } from '../pathInside.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';
const PUBLISH_TIMEOUT_MS = 30 * 60 * 1000;
const SERVE_START_TIMEOUT_MS = 2 * 60 * 1000;
const READY_PREFIX = 'STATECRAFT_SERVE_READY ';

/** Where clones are kept. One folder per design system, one per update in it. */
const ROOT = process.env.STATECRAFT_HOSTED_DIR ?? path.join(homedir(), 'statecraft-hosted');

/** Set on a team server, where browsers reach dev servers through the proxy. */
const BEHIND_PROXY = process.env.STATECRAFT_DEV_SERVER_PROXY === '1';

const exec = promisify(execFile);

interface DevServerRecord {
  origin: string;
  entry: string;
  peers: Array<{ specifier: string; path: string }>;
  preambles: string[];
  startedAtMs: number;
  basePath?: string;
}

interface Hosted {
  child: ChildProcess;
  cloneDir: string;
}

const hosted = new Map<string, Hosted>();

export interface HostingDeps {
  raw: ConvexHttpClient;
  serviceToken: string;
  pollIntervalMs: number;
  isShuttingDown: () => boolean;
}

/** How often the worker checks that every connected repo has a dev server. */
const RECONCILE_INTERVAL_MS = 30 * 1000;
/** A dev server that fails to start, or stops, is started again after this. */
const RESTART_AFTER_MS = 2 * 60 * 1000;
const lastStartAt = new Map<string, number>();

/**
 * Keep a dev server running for every design system connected to a repo, and
 * handle update requests, until shutdown.
 */
export async function runHosting(deps: HostingDeps): Promise<void> {
  const { raw, serviceToken } = deps;
  try {
    await raw.mutation(api.repoUpdates.startHosting, { serviceToken });
  } catch (err) {
    log.errorWithCause('hosting: start failed', err);
  }

  let nextReconcileAt = 0;
  while (!deps.isShuttingDown()) {
    if (Date.now() >= nextReconcileAt) {
      await reconcile(deps).catch((err) => log.errorWithCause('hosting: reconcile failed', err));
      nextReconcileAt = Date.now() + RECONCILE_INTERVAL_MS;
    }
    try {
      const claimed = await raw.mutation(api.repoUpdates.claimRepoUpdate, { serviceToken });
      if (claimed) {
        await processUpdate(deps, claimed);
        continue;
      }
    } catch (err) {
      log.errorWithCause('hosting: claim failed', err);
    }
    await new Promise((r) => setTimeout(r, deps.pollIntervalMs));
  }
}

/**
 * Start the dev servers that should be running and are not, stop the ones
 * for design systems no longer connected, and delete their clones. Convex
 * queues an update for each connected design system with no clone.
 */
async function reconcile(deps: HostingDeps): Promise<void> {
  const { raw, serviceToken } = deps;
  const clones: string[] = [];
  for (const id of await fs.readdir(ROOT).catch(() => [] as string[])) {
    if (await latestClone(ROOT, id)) clones.push(id);
  }
  const { serve, connected } = await raw.mutation(api.repoUpdates.reconcileHosting, { serviceToken, clones });

  const keep = new Set<string>(connected);
  for (const id of await fs.readdir(ROOT).catch(() => [] as string[])) {
    if (keep.has(id)) continue;
    const running = hosted.get(id);
    if (running) {
      hosted.delete(id);
      running.child.kill('SIGTERM');
    }
    await fs.rm(path.join(ROOT, id), { recursive: true, force: true });
    log.info('hosting: removed a design system that is no longer connected', { designSystemId: id });
  }

  for (const ds of serve) {
    if (deps.isShuttingDown()) return;
    if (hosted.has(ds.designSystemId)) continue;
    if (Date.now() - (lastStartAt.get(ds.designSystemId) ?? 0) < RESTART_AFTER_MS) continue;
    const cloneDir = await latestClone(ROOT, ds.designSystemId);
    if (!cloneDir) continue;
    lastStartAt.set(ds.designSystemId, Date.now());
    // A design system with no `build.bundler` has no dev server. That is not
    // an error, and frames use the published bundle.
    // The manifest path comes from the design system's row. A path that
    // leads outside the clone is never used.
    const manifest = resolveInside(cloneDir, ds.manifestPath);
    if (!manifest) {
      log.warn('hosting: manifest path is outside the clone', { designSystemId: ds.designSystemId });
      continue;
    }
    if (!(await manifestHasDevServer(manifest))) continue;
    try {
      await startDevServer(deps, ds.designSystemId, ds.slug, manifest);
      log.info('hosting: dev server started', { designSystemId: ds.designSystemId });
    } catch (err) {
      log.errorWithCause('hosting: dev server did not start', err, { designSystemId: ds.designSystemId });
    }
  }
}

/** Stop every dev server. Called on worker shutdown. */
export function stopAllDevServers(): void {
  for (const { child } of hosted.values()) child.kill('SIGTERM');
  hosted.clear();
}

type Claimed = NonNullable<FunctionReturnType<typeof api.repoUpdates.claimRepoUpdate>>;

async function processUpdate(deps: HostingDeps, claimed: Claimed): Promise<void> {
  const { raw, serviceToken } = deps;
  const { designSystemId, attemptId, slug } = claimed;
  const finish = (fields: { ok: boolean; error?: string; commit?: string; tokenIdToRevoke?: Id<'workspaceApiTokens'>; devServer?: DevServerRecord | null }) =>
    raw.mutation(api.repoUpdates.finishRepoUpdate, { serviceToken, designSystemId, attemptId, ...fields });

  const target = cloneTargetFor(toRepoRef(claimed.repoSource));
  if (!target) {
    await finish({ ok: false, error: 'This design system is not connected to a GitHub or GitLab repository.' });
    return;
  }

  const cloneDir = path.join(ROOT, designSystemId, attemptId);
  let tempClone: string | undefined;
  let tokenId: Id<'workspaceApiTokens'> | undefined;
  try {
    log.info('hosting: update started', { designSystemId, slug });
    const credential = await raw.action(api.repoUpdates.getRepoCredentialForUpdate, {
      serviceToken,
      designSystemId,
      attemptId,
    });
    const ref = claimed.repoSource && 'ref' in claimed.repoSource ? claimed.repoSource.ref : undefined;
    const cloned = await shallowCloneRepo({
      ...target,
      ref: ref || undefined,
      credential: credentialFrom(credential),
      runId: `hosted-${attemptId}`,
      // The clone is moved into the hosted directory below.
      useCache: false,
    });
    tempClone = cloned.repoRoot;
    await fs.mkdir(path.dirname(cloneDir), { recursive: true });
    await moveDir(cloned.repoRoot, cloneDir);
    const commit = (await exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: cloneDir })).stdout.trim();

    const minted = await raw.mutation(api.repoUpdates.mintPublishTokenForUpdate, {
      serviceToken,
      designSystemId,
      attemptId,
    });
    tokenId = minted.tokenId;
    const manifest = path.join(cloneDir, claimed.manifestPath);
    if (!existsSync(manifest)) {
      // A design system an agent imported keeps its manifest in Statecraft.
      if (!claimed.storedManifest) {
        throw new UpdateError(`The repo has no \`${claimed.manifestPath}\` at commit ${commit}.`);
      }
      await fs.writeFile(manifest, claimed.storedManifest);
    }
    const published = await spawnAndCollect(
      BIN,
      // The worker's own clone, so the CLI may record a finished install in it.
      ['publish', '--slug', slug, '--manifest', manifest, STATECRAFT_CLONE_FLAG],
      cloneDir,
      minted.token,
      { timeoutMs: PUBLISH_TIMEOUT_MS },
    );
    if (published.kind !== 'ok') {
      throw new UpdateError(
        published.kind === 'timeout' ? 'Publishing took more than 30 minutes.' : `Could not run ${BIN}: ${published.message}`,
      );
    }
    const payload = (pickLastJsonLine(published.stdout) ?? {}) as { status?: string; error?: { title?: string; detail?: string; suggestion?: string } };
    if (payload.status !== 'published' && payload.status !== 'nochange') {
      const e = payload.error ?? {};
      throw new UpdateError(
        [e.title, e.detail, e.suggestion].filter(Boolean).join('\n\n') || `Publishing failed. ${tail(published.stderr)}`,
      );
    }

    // The new clone is published, so it can serve. Move the dev server over.
    await fs.writeFile(readyMarker(cloneDir), commit);
    let devServer: DevServerRecord | null = null;
    if (!(await manifestHasDevServer(manifest))) {
      // No `build.bundler`, so no dev server. One from the previous clone
      // cannot keep running once that clone is removed below.
      const running = hosted.get(designSystemId);
      if (running) {
        hosted.delete(designSystemId);
        running.child.kill('SIGTERM');
      }
      log.info('hosting: no dev server, because the manifest sets no build.bundler', { designSystemId });
    } else {
      try {
        devServer = await startDevServer(deps, designSystemId, slug, manifest);
      } catch (err) {
        // The bundle is published, so frames still work without a dev server.
        log.errorWithCause('hosting: dev server did not start', err, { designSystemId });
      }
    }
    await finish({ ok: true, commit, tokenIdToRevoke: tokenId, devServer });
    await removeOtherClones(ROOT, designSystemId, cloneDir);
    log.info('hosting: update done', { designSystemId, slug, commit, devServer: Boolean(devServer) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.errorWithCause('hosting: update failed', err, { designSystemId });
    // A dev server started from this clone cannot keep running once it is gone.
    const running = hosted.get(designSystemId);
    if (running && (running.cloneDir === cloneDir || running.cloneDir.startsWith(cloneDir + path.sep))) {
      hosted.delete(designSystemId);
      running.child.kill('SIGTERM');
    }
    await removeFailedClone(ROOT, designSystemId, cloneDir, tempClone);
    await finish({ ok: false, error: message, tokenIdToRevoke: tokenId }).catch(() => {});
  }
}

/**
 * Whether a manifest's design system has a dev server: only one that sets
 * `build.bundler` does (`statecraft design-system serve`). A manifest that
 * cannot be read gets `true`, so the start reports the real problem.
 */
export function manifestDeclaresBundler(manifestText: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseYaml(manifestText);
  } catch {
    return true;
  }
  const bundler = (parsed as { build?: { bundler?: unknown } } | null)?.build?.bundler;
  return typeof bundler === 'string' && bundler.trim() !== '';
}

async function manifestHasDevServer(manifest: string): Promise<boolean> {
  const text = await fs.readFile(manifest, 'utf8').catch(() => null);
  return text === null ? true : manifestDeclaresBundler(text);
}

/**
 * Start the dev server for a clone, replacing any running one for the same
 * design system, and record it in Convex.
 */
async function startDevServer(
  deps: HostingDeps,
  designSystemId: Id<'designSystems'>,
  slug: string,
  manifest: string,
): Promise<DevServerRecord> {
  const args = ['design-system', 'serve', '--manifest', manifest, '--slug', slug, '--design-system-id', designSystemId];
  // Behind the team server's proxy, the port is part of a path Convex signs,
  // so pick it first.
  let basePath: string | undefined;
  if (BEHIND_PROXY) {
    const port = await freePort();
    const signed = await deps.raw.mutation(api.repoUpdates.devServerPath, {
      serviceToken: deps.serviceToken,
      designSystemId,
      port,
    });
    if (!signed) throw new Error('This server has no DEV_SERVER_ACCESS_SECRET, so it cannot proxy dev servers.');
    basePath = signed;
    args.push('--port', String(port), '--base', basePath);
  }
  const child = spawn(BIN, args, {
    cwd: path.dirname(manifest),
    stdio: ['pipe', 'pipe', 'pipe'],
    // The dev server runs the repo's own code, so it gets no tokens.
    env: buildChildEnv({ STATECRAFT_NON_INTERACTIVE: '1' }),
  });

  const ready = await new Promise<Omit<DevServerRecord, 'startedAtMs' | 'basePath'>>((resolve, reject) => {
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`The dev server did not start within 2 minutes. ${tail(err)}`));
    }, SERVE_START_TIMEOUT_MS);
    child.stderr?.on('data', (c: Buffer) => {
      err = (err + c.toString('utf8')).slice(-8000);
    });
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
      const line = out.split('\n').find((l) => l.startsWith(READY_PREFIX));
      if (!line) return;
      clearTimeout(timer);
      const info = JSON.parse(line.slice(READY_PREFIX.length)) as {
        origin: string;
        entry: string;
        peers: Record<string, string>;
        preambles: string[];
      };
      resolve({
        origin: info.origin,
        entry: info.entry,
        peers: Object.entries(info.peers).map(([specifier, p]) => ({ specifier, path: p })),
        preambles: info.preambles,
      });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`The dev server stopped with code ${code}. ${tail(err)}`));
    });
  });

  const previous = hosted.get(designSystemId);
  hosted.set(designSystemId, { child, cloneDir: path.dirname(manifest) });
  previous?.child.kill('SIGTERM');

  const record: DevServerRecord = { ...ready, startedAtMs: Date.now(), ...(basePath ? { basePath } : {}) };
  // If it stops later, clear the record so frames use the published bundle.
  child.removeAllListeners('exit');
  child.on('exit', (code) => {
    if (hosted.get(designSystemId)?.child !== child) return;
    hosted.delete(designSystemId);
    log.warn('hosting: dev server stopped', { designSystemId, code });
    if (!deps.isShuttingDown()) {
      void deps.raw
        .mutation(api.repoUpdates.setHostedDevServer, { serviceToken: deps.serviceToken, designSystemId, devServer: null })
        .catch(() => {});
    }
  });
  await deps.raw.mutation(api.repoUpdates.setHostedDevServer, {
    serviceToken: deps.serviceToken,
    designSystemId,
    devServer: record,
  });
  return record;
}

class UpdateError extends Error {}

/** A free port on 127.0.0.1. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * The newest clone of a design system in `root` that published. A clone an
 * update was still working on when the worker stopped has no marker, and is
 * skipped.
 */
export async function latestClone(root: string, designSystemId: string): Promise<string | null> {
  const dir = path.join(root, designSystemId);
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  let best: { dir: string; at: number } | null = null;
  for (const name of names) {
    const full = path.join(dir, name);
    const marker = await fs.stat(readyMarker(full)).catch(() => null);
    if (marker && (!best || marker.mtimeMs > best.at)) best = { dir: full, at: marker.mtimeMs };
  }
  return best?.dir ?? null;
}

/** Written beside a clone once it has published. Holds the commit. */
export function readyMarker(cloneDir: string): string {
  return `${cloneDir}.ready`;
}

/** Delete a design system's clones in `root` other than `keep` and its marker. */
export async function removeOtherClones(root: string, designSystemId: string, keep: string): Promise<void> {
  const dir = path.join(root, designSystemId);
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    const full = path.join(dir, name);
    if (full !== keep && full !== readyMarker(keep)) await fs.rm(full, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Delete what a failed update left: its clone in `root`, the clone's marker,
 * the clone in the temp folder if it was not moved yet, and the design
 * system's folder when nothing else is in it. Earlier clones stay.
 */
export async function removeFailedClone(
  root: string,
  designSystemId: string,
  cloneDir: string,
  tempClone?: string,
): Promise<void> {
  const rm = (p: string) => fs.rm(p, { recursive: true, force: true }).catch(() => {});
  await rm(cloneDir);
  await rm(readyMarker(cloneDir));
  if (tempClone) await rm(tempClone);
  // Fails when the folder still holds an earlier clone, which is what is wanted.
  await fs.rmdir(path.join(root, designSystemId)).catch(() => {});
}

/**
 * Clear the dev server records and unfinished updates an older Local stack
 * left in Convex. Used in Local mode, at start. A server too old to have the
 * mutation, or any other failure, is logged and does not stop the worker: the
 * canvas ignores team dev servers in Local mode either way.
 */
export async function clearLocalHostingState(
  raw: Pick<ConvexHttpClient, 'mutation'>,
  serviceToken: string,
): Promise<number> {
  try {
    const { cleared } = await raw.mutation(api.repoUpdates.clearHostingForLocalMode, { serviceToken });
    if (cleared > 0) log.info('hosting: cleared state an older Local stack left', { designSystems: cleared });
    return cleared;
  } catch (err) {
    log.errorWithCause('hosting: could not clear state an older Local stack left', err);
    return 0;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONVEX_ID = /^[0-9a-z]{16,64}$/;

/**
 * Delete clones made by "Update from repo" in `root`. Used in Local mode,
 * which never clones repos. Only folders this file writes are removed: a
 * folder named like a design system ID that holds nothing but update folders
 * (named by UUID) and their `.ready` markers. Anything else in `root` stays.
 * Returns the folders it removed.
 */
export async function removeLeftoverClones(root: string = ROOT): Promise<string[]> {
  const removed: string[] = [];
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !CONVEX_ID.test(entry.name)) continue;
    const dir = path.join(root, entry.name);
    const inside = await fs.readdir(dir, { withFileTypes: true }).catch(() => null);
    if (!inside) continue;
    const ours = inside.every((e) =>
      e.isDirectory() ? UUID.test(e.name) : e.isFile() && e.name.endsWith('.ready') && UUID.test(e.name.slice(0, -'.ready'.length)),
    );
    if (!ours) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  if (removed.length > 0) log.info('hosting: removed clones left from an earlier version', { count: removed.length });
  return removed;
}

/** Rename, or copy when the clone is on another disk. */
async function moveDir(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch {
    await fs.cp(from, to, { recursive: true });
    await fs.rm(from, { recursive: true, force: true });
  }
}

function tail(text: string): string {
  return text.trim().split('\n').slice(-15).join('\n');
}
