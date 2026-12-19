// Re-exports the shared DNS-pinned SSRF-guarded fetch implementation with worker logging wired in.

import {
  checkTarget as baseCheckTarget,
  executeGitHostJob,
  GuardedFetchError,
  guardedFetch as baseGuardedFetch,
  guardedFetcher as baseGuardedFetcher,
  redirectRefusal,
  systemResolver,
  type CheckedTarget,
  type GuardOptions,
  type GuardReason,
  type Resolver,
} from '../../../../server/runtime/guardedGitFetch.js';
import { log } from '../log.js';

export {
  GuardedFetchError,
  executeGitHostJob,
  redirectRefusal,
  systemResolver,
  type CheckedTarget,
  type GuardOptions,
  type GuardReason,
  type Resolver,
};

function withLog(opts: GuardOptions): GuardOptions {
  return opts.onWarn
    ? opts
    : { ...opts, onWarn: (msg, meta) => log.warn(msg, meta) };
}

export function checkTarget(url: URL, opts: GuardOptions): Promise<CheckedTarget> {
  return baseCheckTarget(url, withLog(opts));
}

export function guardedFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  opts: GuardOptions,
): Promise<Response> {
  return baseGuardedFetch(rawUrl, init, withLog(opts));
}

export function guardedFetcher(opts: GuardOptions) {
  return baseGuardedFetcher(withLog(opts));
}
