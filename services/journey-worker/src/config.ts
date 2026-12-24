// Strict env-var loading. Throws at boot if anything required is missing, so
// the worker dies loudly on config errors rather than silently mis-polling.

import { closeSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function required(name: string): string {
  const v = process.env[name];
  if (!v || v.trim() === '') {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v.trim();
}

function optional(name: string, fallback: string): string {
  const v = process.env[name];
  return v && v.trim() !== '' ? v.trim() : fallback;
}

function optionalInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const parsed = Number(v);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Env var ${name} must be a positive integer (got '${v}')`);
  }
  return parsed;
}

function optionalNonNegativeInt(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const parsed = Number(v);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Env var ${name} must be a non-negative integer (got '${v}')`);
  }
  return parsed;
}

export interface WorkerConfig {
  backendUrl: string;
  serviceToken: string;
  // How often "Update from repo" checks for requests, and how often a failing
  // claim retries.
  pollIntervalMs: number;
  // How often the claim loop tries a claim when nothing has woken it. The
  // queue subscription and finished runs wake it sooner. This timer covers a
  // dropped subscription.
  claimFallbackMs: number;
  maxParallelRuns: number;
  workerName: string;
  // WSS endpoint of the always-on folder-import relay (issue #223). Folder
  // runs dial this to receive files from the user's daemon over a run-scoped
  // socket. Optional: a worker deployment that never handles folder runs can
  // omit it; a folder run claimed without it fails early with a clear message.
  folderRelayUrl: string | null;
  // When > 0, the worker exits 0 after this many milliseconds with nothing
  // to do (no in-flight runs and no queued runs to claim). 0 disables it and
  // the worker runs forever. Set to
  // ~5000 in local smoke tests so the worker process terminates after a
  // single run completes, giving the background-task harness a clean
  // termination signal instead of requiring a manual kill.
  exitAfterIdleMs: number;
  // Local mode: the worker runs on the same machine as the user's folders.
  // Set by the local launcher (`LOCAL_SINGLE_USER=1`), never on a team server.
  // Folder runs that carry a recorded path read it directly instead of over
  // the relay, and git uses the user's own credentials.
  localSingleUser: boolean;
}

/** True when the launcher started this worker in Local mode. */
export function isLocalSingleUser(): boolean {
  return process.env.LOCAL_SINGLE_USER === '1';
}

/**
 * Whether this worker runs "Update from repo" and keeps dev servers for
 * connected repos. A worker that exits when idle does not, since that would
 * stop the dev servers with it. Local mode does not either: the user's folder
 * is the source, and the desktop daemon runs its dev server.
 */
export function runsHosting(config: Pick<WorkerConfig, 'exitAfterIdleMs' | 'localSingleUser'>): boolean {
  return config.exitAfterIdleMs <= 0 && !config.localSingleUser;
}

/**
 * The worker's own directory for things it keeps between runs: repository
 * clones and design-system build output. Never inside a user's folder.
 * The stack sets `STATECRAFT_CACHE_DIR` to `<data dir>/cache`, so a Local
 * stack and a team server on one machine each keep their own clones. A worker
 * started without the stack uses a folder in the system temp directory.
 */
export function workerCacheDir(): string {
  const v = process.env.STATECRAFT_CACHE_DIR;
  return v && v.trim() !== '' ? v.trim() : path.join(os.tmpdir(), 'statecraft-worker-cache');
}

let tokenFromLauncher: string | undefined;

/**
 * The worker token. The launcher sends it through an open file rather than in
 * the environment, where a process's `/proc` entry would show it. A worker
 * started without the launcher reads `BACKEND_SERVICE_TOKEN`.
 */
function readServiceToken(): string {
  const fd = process.env.STATECRAFT_SERVICE_TOKEN_FD;
  if (!fd) return required('BACKEND_SERVICE_TOKEN');
  if (tokenFromLauncher === undefined) {
    tokenFromLauncher = readFileSync(Number(fd), 'utf8').trim();
    closeSync(Number(fd));
  }
  return tokenFromLauncher;
}

export function loadConfig(): WorkerConfig {
  return {
    backendUrl: required('BACKEND_URL'),
    serviceToken: readServiceToken(),
    pollIntervalMs: optionalInt('POLL_INTERVAL_MS', 2000),
    claimFallbackMs: optionalInt('CLAIM_FALLBACK_MS', 30_000),
    maxParallelRuns: optionalInt('MAX_PARALLEL_RUNS', 1),
    workerName: optional('WORKER_NAME', `journey-worker-${os.hostname()}`),
    exitAfterIdleMs: optionalNonNegativeInt('EXIT_AFTER_IDLE_MS', 0),
    localSingleUser: isLocalSingleUser(),
    folderRelayUrl: (() => {
      const v = process.env.FOLDER_RELAY_URL;
      return v && v.trim() !== '' ? v.trim() : null;
    })(),
  };
}
