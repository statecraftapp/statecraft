// Strict env-var loading. Throws at boot if anything required is missing, so
// the worker dies loudly on config errors rather than silently mis-polling.

import os from 'node:os';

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
  convexUrl: string;
  serviceToken: string;
  anthropicApiKey: string;
  pollIntervalMs: number;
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
}

export function loadConfig(): WorkerConfig {
  return {
    convexUrl: required('CONVEX_URL'),
    serviceToken: required('CONVEX_SERVICE_TOKEN'),
    // Optional: a local install has no shared key, and each run uses the key
    // its owner saved in Account → Integrations. `createAnthropic` fails the
    // run with a readable message when neither exists.
    anthropicApiKey: optional('ANTHROPIC_API_KEY', ''),
    pollIntervalMs: optionalInt('POLL_INTERVAL_MS', 2000),
    maxParallelRuns: optionalInt('MAX_PARALLEL_RUNS', 1),
    workerName: optional('WORKER_NAME', `journey-worker-${os.hostname()}`),
    exitAfterIdleMs: optionalNonNegativeInt('EXIT_AFTER_IDLE_MS', 0),
    folderRelayUrl: (() => {
      const v = process.env.FOLDER_RELAY_URL;
      return v && v.trim() !== '' ? v.trim() : null;
    })(),
  };
}
