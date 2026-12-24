// Sends the requests that carry a git access token, for Backend.
//
// Backend queues them in `gitHostRequests` (see `backend/gitHostRequests.ts`).
// This loop subscribes to the queue, claims each request, sends it through
// `guardedFetch` and writes back what it found. The result holds no token, and
// nothing here logs one.

import { BackendClient, type BackendHttpClient } from '../../../../server/runtime/browserClient.js';
import type { FunctionReturnType } from '../../../../server/runtime/server.js';
import WebSocket from 'ws';
import { api } from '../../../../backend/_generated/api.js';
import {
  jobBaseUrl,
  runGitHostJob,
  type GitHostJob,
  type GitHostJobResult,
} from '../../../../backend/lib/gitHostProbes.js';
import { gitHostOptions } from '../../../../backend/lib/ssrfGuard.js';
import { GIT_HOST_JOB_DEADLINE_MS } from '../../../../backend/lib/gitHostLease.js';
import { Wakeup } from '../claimSignal.js';
import { describeError } from '../errors.js';
import { log } from '../log.js';
import { checkTarget, GuardedFetchError, guardedFetcher, type GuardOptions } from './guardedFetch.js';

/**
 * Run one request. Never throws, and the result never holds the token. Every
 * request in the job shares one deadline, `jobDeadlineMs` from now, so the
 * job answers before Backend stops waiting (`backend/lib/gitHostLease.ts`).
 */
export async function handleGitHostJob(
  job: GitHostJob,
  opts: GuardOptions,
  jobDeadlineMs = GIT_HOST_JOB_DEADLINE_MS,
): Promise<GitHostJobResult> {
  let host = job.target;
  const jobOpts: GuardOptions = { ...opts, deadlineAt: Math.min(opts.deadlineAt ?? Infinity, Date.now() + jobDeadlineMs) };
  try {
    const base = new URL(jobBaseUrl(job));
    host = base.hostname;
    // Check the starting address first, so a refused host gets its own
    // message rather than a general "could not reach". Every connection is
    // checked again as it is made.
    await checkTarget(base, jobOpts);
    return await runGitHostJob(job, guardedFetcher(jobOpts));
  } catch (err) {
    if (err instanceof GuardedFetchError) return { ok: false, reason: err.reason, message: err.message };
    // An unexpected error's text could name anything, so it is not passed on.
    log.warn('git host request failed', { kind: job.kind, host, error: err instanceof Error ? err.name : 'unknown' });
    return { ok: false, reason: 'failed', message: `Statecraft could not complete the request to ${host}.` };
  }
}

const MAX_PARALLEL = 4;
const FALLBACK_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * How long to wait before claiming again after `failures` claims in a row
 * failed. It doubles from 5 seconds up to 5 minutes, so a worker on an older
 * server with no `gitHostRequests.claim` does not ask and log every 5 seconds.
 */
export function claimWaitMs(failures: number): number {
  if (failures <= 0) return FALLBACK_MS;
  return Math.min(FALLBACK_MS * 2 ** (failures - 1), MAX_BACKOFF_MS);
}

/** Log the 1st failure in a row, then every 10th, so a long outage does not fill the log. */
export function shouldLogClaimFailure(failures: number): boolean {
  return failures === 1 || failures % 10 === 0;
}

export interface GitHostRequestDeps {
  backendUrl: string;
  raw: BackendHttpClient;
  serviceToken: string;
  isShuttingDown: () => boolean;
  /** Called with the number of requests in progress whenever it changes. */
  onActiveChange?: (active: number) => void;
}

/** Serve the queue until the worker shuts down. */
export async function runGitHostRequests(deps: GitHostRequestDeps): Promise<void> {
  const opts: GuardOptions = { ssrf: gitHostOptions(process.env) };
  const wakeup = new Wakeup();
  const client = new BackendClient(deps.backendUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  client.onUpdate(
    api.gitHostRequests.nextQueued,
    { serviceToken: deps.serviceToken },
    () => wakeup.wake(),
    (err) => log.warn('git host request subscription error', { error: describeError(err) }),
  );
  let active = 0;
  let failures = 0;
  try {
    while (!deps.isShuttingDown()) {
      while (active < MAX_PARALLEL && !deps.isShuttingDown()) {
        let claimed: FunctionReturnType<typeof api.gitHostRequests.claim>;
        try {
          claimed = await deps.raw.action(api.gitHostRequests.claim, { serviceToken: deps.serviceToken });
          failures = 0;
        } catch (err) {
          failures++;
          if (shouldLogClaimFailure(failures)) {
            log.warn('git host request claim failed', { error: describeError(err), failuresInARow: failures });
          }
          break;
        }
        if (!claimed) break;
        const { id, job } = claimed;
        active++;
        deps.onActiveChange?.(active);
        void handleGitHostJob(job, opts)
          .then((result) =>
            deps.raw.mutation(api.gitHostRequests.complete, {
              serviceToken: deps.serviceToken,
              id,
              result,
            }),
          )
          .catch((err) => log.warn('git host request result not saved', { kind: job.kind, error: describeError(err) }))
          .finally(() => {
            active--;
            deps.onActiveChange?.(active);
            wakeup.wake();
          });
      }
      await wakeup.wait(claimWaitMs(failures));
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}
