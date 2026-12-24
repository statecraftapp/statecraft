// "Update from repo": keep a clone of a design system's repo, publish it, and
// run its dev server. See `backend/repoUpdates.ts` for the request side.
//
// Each update makes a fresh clone in its own folder, publishes from it, then
// moves the dev server over and deletes the previous clone. A failed update
// leaves the previous clone and dev server running.
//
// Dev servers live outside any run, for as long as the worker runs. When the
// worker starts it starts them again from the clones it kept.

import { execFile } from 'node:child_process';
import { promises as fs, existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import type { BackendHttpClient } from '../../../../server/runtime/browserClient.js';
import type { FunctionReturnType } from '../../../../server/runtime/server.js';
import { api } from '../../../../backend/_generated/api.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { toRepoRef } from '../../../../backend/lib/repoCredential.js';
import { openTree, removeTree, startBuild, withBuildOwner, type BuildProcess } from '../buildHost/index.js';
import { log } from '../log.js';
import { cloneTargetFor, credentialFrom, gitEnv, shallowCloneRepo } from '../repoIngest/git.js';
import { pickLastJsonLine } from '../dsImport/processPublishRun.js';
import { runPublish } from '../dsImport/publishCommand.js';
import { STATECRAFT_CLONE_FLAG } from '../dsImport/bundlerRunner.js';
import { resolveInside, writeInside } from '../pathInside.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';
const PUBLISH_TIMEOUT_MS = 30 * 60 * 1000;
const SERVE_START_TIMEOUT_MS = 2 * 60 * 1000;
const READY_PREFIX = 'STATECRAFT_SERVE_READY ';
const WARNING_PREFIX = 'STATECRAFT_SERVE_WARNING ';
const FAILED_PREFIX = 'STATECRAFT_SERVE_FAILED ';

/** Where clones are kept. One folder per design system, one per update in it. */
const ROOT = process.env.STATECRAFT_HOSTED_DIR ?? path.join(homedir(), 'statecraft-hosted');

/** Set on a team server, where browsers reach dev servers through the proxy. */
const BEHIND_PROXY = process.env.STATECRAFT_DEV_SERVER_PROXY === '1';

const exec = promisify(execFile);

export interface DevServerWarning {
  code: string;
  message: string;
}

export interface DevServerError {
  title: string;
  detail: string;
  suggestion?: string;
}

export type DevServerRecord =
  | {
      status: 'running';
      origin: string;
      entry: string;
      peers: Array<{ specifier: string; path: string }>;
      preambles: string[];
      startedAtMs: number;
      basePath?: string;
      warnings?: DevServerWarning[];
    }
  | {
      status: 'failed';
      startedAtMs: number;
      error: DevServerError;
      warnings?: DevServerWarning[];
    };

/** Remove the worker's clone folder prefix (including symlink-resolved and bare spellings) from paths shown on the settings page. */
export function stripCloneDir(text: string, cloneDir: string): string {
  const candidates = new Set<string>();
  const add = (p: string | null | undefined) => {
    if (!p) return;
    const trimmed = p.replace(/[\\/]+$/, '');
    if (trimmed.length > 1) candidates.add(trimmed);
  };
  add(cloneDir);
  add(path.resolve(cloneDir));
  try {
    add(realpathSync(cloneDir));
  } catch {
    // When cloneDir does not exist yet or was removed, resolve its deepest existing parent.
    let cur = path.resolve(cloneDir);
    const tailParts: string[] = [];
    while (!existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tailParts.unshift(path.basename(cur));
      cur = parent;
    }
    try {
      if (existsSync(cur)) {
        add(tailParts.length > 0 ? path.join(realpathSync(cur), ...tailParts) : realpathSync(cur));
      }
    } catch {
      // Ignore unresolvable ancestors.
    }
  }
  let out = text;
  for (const dir of [...candidates].sort((a, b) => b.length - a.length)) {
    out = out.split(`${dir}/`).join('').split(`${dir}\\`).join('');
    out = replaceBareFolder(out, dir);
  }
  return out;
}

function replaceBareFolder(text: string, folder: string): string {
  let out = '';
  let rest = text;
  while (rest.length > 0) {
    const at = rest.indexOf(folder);
    if (at === -1) break;
    const after = rest.slice(at + folder.length);
    const next = after[0];
    const endsBoundary =
      next === undefined || !/[A-Za-z0-9._\-\\/]/.test(next);
    out += rest.slice(0, at);
    out += endsBoundary ? '.' : folder;
    rest = after;
  }
  return out + rest;
}

export function upsertDevServerWarning(list: DevServerWarning[], incoming: DevServerWarning): boolean {
  const idx = list.findIndex((w) => w.code === incoming.code);
  if (idx >= 0) {
    if (list[idx].message === incoming.message) return false;
    list[idx] = incoming;
    return true;
  }
  list.push(incoming);
  return true;
}

export function parseServeFailureLine(stdout: string, cloneDir: string): { error: DevServerError; warnings: DevServerWarning[] } | null {
  const line = stdout
    .split('\n')
    .reverse()
    .find((l) => l.startsWith(FAILED_PREFIX));
  if (!line) return null;
  try {
    const parsed = JSON.parse(line.slice(FAILED_PREFIX.length)) as {
      error?: { title?: unknown; detail?: unknown; suggestion?: unknown };
      warnings?: Array<{ code?: unknown; message?: unknown }>;
    };
    if (!parsed?.error || typeof parsed.error.title !== 'string') return null;
    const detail = typeof parsed.error.detail === 'string' ? stripCloneDir(parsed.error.detail, cloneDir) : '';
    const suggestion =
      typeof parsed.error.suggestion === 'string' ? stripCloneDir(parsed.error.suggestion, cloneDir) : undefined;
    const warnings = (parsed.warnings ?? [])
      .filter((w): w is { code: string; message: string } => typeof w?.code === 'string' && typeof w?.message === 'string')
      .map((w) => ({ code: w.code, message: stripCloneDir(w.message, cloneDir) }));
    return {
      error: {
        title: stripCloneDir(parsed.error.title, cloneDir),
        detail,
        ...(suggestion ? { suggestion } : {}),
      },
      warnings,
    };
  } catch {
    return null;
  }
}

interface Hosted {
  child: BuildProcess;
  cloneDir: string;
}

const hosted = new Map<string, Hosted>();

export interface HostingDeps {
  raw: BackendHttpClient;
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
        await withBuildOwner(claimed.workspaceId, () => processUpdate(deps, claimed));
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
 * for design systems no longer connected, and delete their clones. Backend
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
    for (const name of await fs.readdir(path.join(ROOT, id)).catch(() => [] as string[])) {
      if (!name.endsWith('.ready')) await removeTree(path.join(ROOT, id, name));
    }
    await fs.rm(path.join(ROOT, id), { recursive: true, force: true });
    await raw
      .mutation(api.repoUpdates.setHostedDevServer, {
        serviceToken,
        designSystemId: id as Id<'designSystems'>,
        devServer: null,
      })
      .catch(() => {});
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
      const record = await withBuildOwner(ds.workspaceId, () =>
        startDevServer(deps, ds.designSystemId, ds.slug, manifest, cloneDir),
      );
      if (record.status === 'running') {
        log.info('hosting: dev server started', { designSystemId: ds.designSystemId });
      } else {
        log.warn('hosting: dev server did not start', { designSystemId: ds.designSystemId, title: record.error.title });
      }
    } catch (err) {
      log.errorWithCause('hosting: dev server start failed unexpectedly', err, { designSystemId: ds.designSystemId });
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
    const commit = (await exec('git', ['rev-parse', '--short', 'HEAD'], { cwd: cloneDir, env: gitEnv() })).stdout.trim();

    const minted = await raw.mutation(api.repoUpdates.mintPublishTokenForUpdate, {
      serviceToken,
      designSystemId,
      attemptId,
    });
    tokenId = minted.tokenId;
    const manifest = resolveInside(cloneDir, claimed.manifestPath);
    if (!manifest) throw new UpdateError(`The manifest path \`${claimed.manifestPath}\` is not inside the repo.`);
    if (!existsSync(manifest)) {
      // A design system an agent imported keeps its manifest in Statecraft.
      if (!claimed.storedManifest) {
        throw new UpdateError(`The repo has no \`${claimed.manifestPath}\` at commit ${commit}.`);
      }
      await writeInside(cloneDir, claimed.manifestPath, claimed.storedManifest);
    }
    const tree = await openTree(cloneDir);
    const published = await runPublish({
      // The worker's own clone, so the CLI may record a finished install in it.
      args: ['publish', '--slug', slug, '--manifest', tree.path(manifest), STATECRAFT_CLONE_FLAG],
      cwd: tree.root,
      token: minted.token,
      timeoutMs: PUBLISH_TIMEOUT_MS,
    });
    if (published.kind !== 'ok') {
      throw new UpdateError(
        published.kind === 'timeout' ? 'Publishing took more than 30 minutes.' : `Could not run ${BIN}: ${published.message}`,
      );
    }
    const payload = (pickLastJsonLine(published.stdout) ?? {}) as { status?: string; error?: { title?: string; detail?: string; suggestion?: string } };
    if (payload.status !== 'published' && payload.status !== 'nochange') {
      const e = payload.error ?? {};
      throw new UpdateError(
        tree.toSourceText(
          [e.title, e.detail, e.suggestion].filter(Boolean).join('\n\n') || `Publishing failed. ${tail(published.stderr)}`,
        ),
      );
    }

    // The new clone is published, so it can serve. Move the dev server over.
    await fs.writeFile(readyMarker(cloneDir), commit);
    let devServer: DevServerRecord | null | undefined = undefined;
    let devServerRunning = false;
    if (!(await manifestHasDevServer(manifest))) {
      // No `build.bundler`, so no dev server. One from the previous clone
      // cannot keep running once that clone is removed below.
      const running = hosted.get(designSystemId);
      if (running) {
        hosted.delete(designSystemId);
        running.child.kill('SIGTERM');
      }
      devServer = null;
      log.info('hosting: no dev server, because the manifest sets no build.bundler', { designSystemId });
    } else {
      // Stop any server from the previous clone before removing that clone below.
      const previous = hosted.get(designSystemId);
      if (previous) {
        hosted.delete(designSystemId);
        previous.child.kill('SIGTERM');
      }
      try {
        const started = await startDevServer(deps, designSystemId, slug, manifest, cloneDir);
        devServerRunning = started.status === 'running';
        // `startDevServer` already wrote the record via `setHostedDevServer`
        // and attached live warning/exit handlers, so omit `devServer` from
        // `finish` to avoid overwriting a newer live update.
      } catch (err) {
        // The bundle is published, so frames still work without a dev server.
        log.errorWithCause('hosting: dev server did not start', err, { designSystemId });
        devServer = {
          status: 'failed',
          startedAtMs: Date.now(),
          error: {
            title: 'The dev server did not start',
            detail: stripCloneDir(err instanceof Error ? err.message : String(err), cloneDir),
          },
        };
      }
    }
    await finish({
      ok: true,
      commit,
      tokenIdToRevoke: tokenId,
      ...(devServer !== undefined ? { devServer } : {}),
    });
    await removeOtherClones(ROOT, designSystemId, cloneDir);
    log.info('hosting: update done', {
      designSystemId,
      slug,
      commit,
      devServer: devServerRunning,
    });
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
 * design system, and record it in Backend.
 */
export interface StartupStdoutState {
  lineBuf: string;
  failureLines: string;
}

export type StartupChunkOutcome =
  | { kind: 'waiting' }
  | {
      kind: 'ready';
      origin: string;
      entry: string;
      peers: Array<{ specifier: string; path: string }>;
      preambles: string[];
      warnings: DevServerWarning[];
      remainingStdout: string;
    }
  | { kind: 'malformed_ready'; detail: string };

/**
 * Feed one stdout chunk during dev-server startup. Only complete
 * newline-terminated lines are parsed so a JSON line split across two pipe
 * chunks never throws or crashes the worker.
 */
export function consumeStartupStdoutChunk(
  state: StartupStdoutState,
  chunk: string,
  cloneDir: string,
): StartupChunkOutcome {
  state.lineBuf += chunk;
  if (!state.lineBuf.includes('\n')) {
    if (state.lineBuf.length > 262_144) {
      state.lineBuf = state.lineBuf.slice(-131_072);
    }
    return { kind: 'waiting' };
  }
  const lines = state.lineBuf.split('\n');
  state.lineBuf = lines.pop() ?? '';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith(FAILED_PREFIX)) {
      state.failureLines = `${line}\n`;
      continue;
    }
    if (!line.startsWith(READY_PREFIX)) continue;
    const remainingStdout = [...lines.slice(i + 1), state.lineBuf].join('\n');
    state.lineBuf = '';
    try {
      const info = JSON.parse(line.slice(READY_PREFIX.length)) as {
        origin?: unknown;
        entry?: unknown;
        peers?: unknown;
        preambles?: unknown;
        warnings?: Array<{ code?: unknown; message?: unknown }>;
      };
      if (
        !info ||
        typeof info.origin !== 'string' ||
        typeof info.entry !== 'string' ||
        !info.peers ||
        typeof info.peers !== 'object' ||
        !Array.isArray(info.preambles)
      ) {
        return { kind: 'malformed_ready', detail: 'The dev server emitted an incomplete ready record.' };
      }
      const warnings = (info.warnings ?? [])
        .filter((w): w is { code: string; message: string } => typeof w?.code === 'string' && typeof w?.message === 'string')
        .map((w) => ({ code: w.code, message: stripCloneDir(w.message, cloneDir) }));
      return {
        kind: 'ready',
        origin: info.origin,
        entry: info.entry,
        peers: Object.entries(info.peers as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([specifier, p]) => ({ specifier, path: p })),
        preambles: info.preambles.filter((p): p is string => typeof p === 'string'),
        warnings,
        remainingStdout,
      };
    } catch (err) {
      return {
        kind: 'malformed_ready',
        detail: `Could not parse dev server ready line: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { kind: 'waiting' };
}

async function startDevServer(
  deps: HostingDeps,
  designSystemId: Id<'designSystems'>,
  slug: string,
  sourceManifest: string,
  sourceDir: string,
): Promise<DevServerRecord> {
  lastStartAt.set(designSystemId, Date.now());
  const recordFailure = async (error: DevServerError, warnings: DevServerWarning[] = []): Promise<DevServerRecord> => {
    const failed: DevServerRecord = {
      status: 'failed',
      startedAtMs: Date.now(),
      error,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    await deps.raw.mutation(api.repoUpdates.setHostedDevServer, {
      serviceToken: deps.serviceToken,
      designSystemId,
      devServer: failed,
    });
    return failed;
  };

  // The published build's output stays, because the dev server reads it.
  const tree = await openTree(sourceDir, { keepBuilt: true });
  const manifest = tree.path(sourceManifest);
  const cloneDir = tree.root;
  const args = ['design-system', 'serve', '--manifest', manifest, '--slug', slug, '--design-system-id', designSystemId];
  // Behind the team server's proxy, the port is part of a path Backend signs,
  // so pick it first.
  let basePath: string | undefined;
  if (BEHIND_PROXY) {
    const port = await freePort();
    const signed = await deps.raw.mutation(api.repoUpdates.devServerPath, {
      serviceToken: deps.serviceToken,
      designSystemId,
      port,
    });
    if (!signed) {
      return recordFailure({
        title: 'The dev server did not start',
        detail: 'This server has no DEV_SERVER_ACCESS_SECRET, so it cannot proxy dev servers.',
      });
    }
    basePath = signed;
    args.push('--port', String(port), '--base', basePath);
  }
  // The dev server runs the repo's own code, so it gets no tokens. It stops
  // when its input closes, so it never outlives the worker.
  const child = startBuild({
    bin: BIN,
    args,
    cwd: path.dirname(manifest),
    env: { STATECRAFT_NON_INTERACTIVE: '1' },
  });

  type StartupResult =
    | {
        ok: true;
        origin: string;
        entry: string;
        peers: Array<{ specifier: string; path: string }>;
        preambles: string[];
        warnings: DevServerWarning[];
        remainingStdout: string;
      }
    | {
        ok: false;
        error: DevServerError;
        warnings: DevServerWarning[];
      };

  let recentErr = '';
  child.stderr.on('data', (c: Buffer) => {
    recentErr = (recentErr + c.toString('utf8')).slice(-8000);
  });

  const startup = await new Promise<StartupResult>((resolve) => {
    const stdoutState: StartupStdoutState = { lineBuf: '', failureLines: '' };
    let settled = false;
    const finishFailure = (fallbackDetail: string) => {
      if (settled) return;
      settled = true;
      child.stdout.removeListener('data', onStdout);
      const combined = `${stdoutState.failureLines}\n${stdoutState.lineBuf}`;
      const parsed = parseServeFailureLine(combined, cloneDir);
      if (parsed) {
        resolve({ ok: false, error: parsed.error, warnings: parsed.warnings });
        return;
      }
      resolve({
        ok: false,
        error: {
          title: 'The dev server did not start',
          detail: stripCloneDir(tail(recentErr) || fallbackDetail, cloneDir),
        },
        warnings: [],
      });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finishFailure('The dev server did not start within 2 minutes.');
    }, SERVE_START_TIMEOUT_MS);
    const onStdout = (c: Buffer) => {
      const outcome = consumeStartupStdoutChunk(stdoutState, c.toString('utf8'), cloneDir);
      if (outcome.kind === 'waiting') return;
      clearTimeout(timer);
      child.stdout.removeListener('data', onStdout);
      if (outcome.kind === 'malformed_ready') {
        child.kill('SIGTERM');
        finishFailure(outcome.detail);
        return;
      }
      if (settled) return;
      settled = true;
      resolve({
        ok: true,
        origin: outcome.origin,
        entry: outcome.entry,
        peers: outcome.peers,
        preambles: outcome.preambles,
        warnings: outcome.warnings,
        remainingStdout: outcome.remainingStdout,
      });
    };
    child.stdout.on('data', onStdout);
    child.events.once('error', (err: Error) => {
      clearTimeout(timer);
      finishFailure(err.message);
    });
    child.events.once('exit', (code: number | null) => {
      clearTimeout(timer);
      finishFailure(`The dev server stopped with code ${code ?? 'unknown'}.`);
    });
  });

  if (!startup.ok) {
    return recordFailure(startup.error, startup.warnings);
  }

  const previous = hosted.get(designSystemId);
  hosted.set(designSystemId, { child, cloneDir: sourceDir });
  previous?.child.kill('SIGTERM');

  const warnings: DevServerWarning[] = [...startup.warnings];
  let runtimeFailure: { error: DevServerError; warnings: DevServerWarning[] } | null = null;
  const startedAtMs = Date.now();
  const buildRunningRecord = (): DevServerRecord => ({
    status: 'running',
    origin: startup.origin,
    entry: startup.entry,
    peers: startup.peers,
    preambles: startup.preambles,
    startedAtMs,
    ...(basePath ? { basePath } : {}),
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
  });

  let liveBuf = startup.remainingStdout;
  const handleLiveChunk = (text: string, flushTrailing = false) => {
    liveBuf = (liveBuf + text).slice(-65_536);
    const lines = liveBuf.split('\n');
    liveBuf = flushTrailing ? '' : (lines.pop() ?? '');
    let changed = false;
    for (const line of lines) {
      if (line.startsWith(FAILED_PREFIX)) {
        const parsed = parseServeFailureLine(`${line}\n`, cloneDir);
        if (parsed) runtimeFailure = parsed;
        continue;
      }
      if (!line.startsWith(WARNING_PREFIX)) continue;
      try {
        const w = JSON.parse(line.slice(WARNING_PREFIX.length)) as { code?: unknown; message?: unknown };
        if (typeof w?.code === 'string' && typeof w?.message === 'string') {
          changed =
            upsertDevServerWarning(warnings, {
              code: w.code,
              message: stripCloneDir(w.message, cloneDir),
            }) || changed;
        }
      } catch {
        // Ignore malformed lines.
      }
    }
    if (changed && hosted.get(designSystemId)?.child === child && !deps.isShuttingDown()) {
      void deps.raw
        .mutation(api.repoUpdates.setHostedDevServer, {
          serviceToken: deps.serviceToken,
          designSystemId,
          devServer: buildRunningRecord(),
        })
        .catch(() => {});
    }
  };
  if (liveBuf.includes('\n')) {
    const initial = liveBuf;
    liveBuf = '';
    handleLiveChunk(initial);
  }
  child.stdout.on('data', (c: Buffer) => handleLiveChunk(c.toString('utf8')));

  // If it stops unexpectedly later, record the failure so the settings page
  // explains why live editing stopped while frames use the published bundle.
  child.events.removeAllListeners('exit');
  child.events.on('exit', (code: number | null) => {
    if (hosted.get(designSystemId)?.child !== child) return;
    hosted.delete(designSystemId);
    if (liveBuf) handleLiveChunk('', true);
    log.warn('hosting: dev server stopped', { designSystemId, code });
    if (!deps.isShuttingDown()) {
      for (const w of runtimeFailure?.warnings ?? []) {
        upsertDevServerWarning(warnings, w);
      }
      const stoppedRecord: DevServerRecord = {
        status: 'failed',
        startedAtMs: Date.now(),
        error: runtimeFailure?.error ?? {
          title: 'The dev server stopped',
          detail: stripCloneDir(
            tail(recentErr) || `The dev server exited with code ${code ?? 'unknown'}.`,
            cloneDir,
          ),
        },
        ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
      };
      void deps.raw
        .mutation(api.repoUpdates.setHostedDevServer, {
          serviceToken: deps.serviceToken,
          designSystemId,
          devServer: stoppedRecord,
        })
        .catch(() => {});
    }
  });
  const record = buildRunningRecord();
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
    if (full === keep || full === readyMarker(keep)) continue;
    if (!name.endsWith('.ready')) await removeTree(full);
    await fs.rm(full, { recursive: true, force: true }).catch(() => {});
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
  await removeTree(cloneDir);
  await rm(cloneDir);
  await rm(readyMarker(cloneDir));
  if (tempClone) await rm(tempClone);
  // Fails when the folder still holds an earlier clone, which is what is wanted.
  await fs.rmdir(path.join(root, designSystemId)).catch(() => {});
}

/**
 * Clear the dev server records and unfinished updates an older Local stack
 * left in Backend. Used in Local mode, at start. A server too old to have the
 * mutation, or any other failure, is logged and does not stop the worker: the
 * canvas ignores team dev servers in Local mode either way.
 */
export async function clearLocalHostingState(
  raw: Pick<BackendHttpClient, 'mutation'>,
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
const BACKEND_ID = /^[0-9a-z]{16,64}$/;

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
    if (!entry.isDirectory() || !BACKEND_ID.test(entry.name)) continue;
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
