// Sends the requests that carry a git access token, for Convex.
//
// Convex queues them in `gitHostRequests` (see `convex/gitHostRequests.ts`).
// This loop subscribes to the queue, claims each request, sends it through
// `guardedFetch` and writes back what it found. The result holds no token, and
// nothing here logs one.

import { ConvexClient, type ConvexHttpClient } from 'convex/browser';
import type { FunctionReturnType } from 'convex/server';
import WebSocket from 'ws';
import { api } from '../../../../convex/_generated/api.js';
import {
  jobBaseUrl,
  runGitHostJob,
  type GitHostJob,
  type GitHostJobResult,
} from '../../../../convex/lib/gitHostProbes.js';
import { gitHostOptions } from '../../../../convex/lib/ssrfGuard.js';
import { GIT_HOST_JOB_DEADLINE_MS } from '../../../../convex/lib/gitHostLease.js';
import { Wakeup } from '../claimSignal.js';
import { describeError } from '../errors.js';
import { log } from '../log.js';
import { checkTarget, GuardedFetchError, guardedFetcher, type GuardOptions } from './guardedFetch.js';

/**
 * Run one request. Never throws, and the result never holds the token. Every
 * request in the job shares one deadline, `jobDeadlineMs` from now, so the
 * job answers before Convex stops waiting (`convex/lib/gitHostLease.ts`).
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

export interface GitHostRequestDeps {
  convexUrl: string;
  raw: ConvexHttpClient;
  serviceToken: string;
  isShuttingDown: () => boolean;
}

/** Serve the queue until the worker shuts down. */
export async function runGitHostRequests(deps: GitHostRequestDeps): Promise<void> {
  const opts: GuardOptions = { ssrf: gitHostOptions(process.env) };
  const wakeup = new Wakeup();
  const client = new ConvexClient(deps.convexUrl, {
    webSocketConstructor: WebSocket as unknown as typeof globalThis.WebSocket,
  });
  client.onUpdate(
    api.gitHostRequests.nextQueued,
    { serviceToken: deps.serviceToken },
    () => wakeup.wake(),
    (err) => log.warn('git host request subscription error', { error: describeError(err) }),
  );
  let active = 0;
  try {
    while (!deps.isShuttingDown()) {
      while (active < MAX_PARALLEL && !deps.isShuttingDown()) {
        let claimed: FunctionReturnType<typeof api.gitHostRequests.claim>;
        try {
          claimed = await deps.raw.action(api.gitHostRequests.claim, { serviceToken: deps.serviceToken });
        } catch (err) {
          log.warn('git host request claim failed', { error: describeError(err) });
          break;
        }
        if (!claimed) break;
        const { id, job } = claimed;
        active++;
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
            wakeup.wake();
          });
      }
      await wakeup.wait(FALLBACK_MS);
    }
  } finally {
    await client.close().catch(() => undefined);
  }
}
