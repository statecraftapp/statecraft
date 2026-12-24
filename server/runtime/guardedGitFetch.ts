// SSRF-guarded, DNS-rebinding-safe HTTP fetch for requests carrying git credentials.
// Shared by backend actions (`backend/gitHostRequests.ts`) and `services/journey-worker`.

import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import type { LookupFunction } from 'node:net';
import {
  insecureHttpTokenMessage,
  isBlockedHost,
  isIpLiteral,
  isPrivateHost,
  type SsrfOptions,
} from '../../backend/lib/ssrfGuard.js';
import type { FetchLike } from '../../backend/lib/refAdvertisement.js';
import {
  jobBaseUrl,
  runGitHostJob,
  type GitHostJob,
  type GitHostJobResult,
} from '../../backend/lib/gitHostProbes.js';
import { GIT_HOST_JOB_DEADLINE_MS } from '../../backend/lib/gitHostLease.js';

export type GuardReason = 'blocked_host' | 'insecure_http' | 'unreachable' | 'redirect';

export class GuardedFetchError extends Error {
  constructor(
    message: string,
    public readonly reason: GuardReason,
  ) {
    super(message);
    this.name = 'GuardedFetchError';
  }
}

export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);

export interface GuardOptions {
  ssrf: SsrfOptions;
  resolve?: Resolver;
  timeoutMs?: number;
  deadlineMs?: number;
  deadlineAt?: number;
  maxBodyBytes?: number;
  onWarn?: (msg: string, meta: Record<string, unknown>) => void;
}

export interface CheckedTarget {
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

function blocked(hostname: string, opts: GuardOptions): GuardedFetchError {
  return new GuardedFetchError(
    opts.ssrf.allowPrivate
      ? `Statecraft cannot reach ${hostname}. Cloud metadata and link-local addresses are always blocked.`
      : `Statecraft cannot reach ${hostname}, because this server does not allow private or internal addresses.`,
    'blocked_host',
  );
}

export async function checkTarget(url: URL, opts: GuardOptions): Promise<CheckedTarget> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GuardedFetchError(
      `Statecraft only sends access tokens over https or http, not ${url.protocol}`,
      'blocked_host',
    );
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHost(hostname, opts.ssrf)) throw blocked(hostname, opts);
  let addresses: string[];
  if (isIpLiteral(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = await (opts.resolve ?? systemResolver)(hostname);
    } catch {
      addresses = [];
    }
    if (addresses.length === 0) {
      throw new GuardedFetchError(
        `Statecraft could not find the address of ${hostname}.`,
        'unreachable',
      );
    }
  }
  if (addresses.some((a) => isBlockedHost(a, opts.ssrf))) throw blocked(hostname, opts);
  if (url.protocol === 'http:' && !addresses.every((a) => isPrivateHost(a))) {
    throw new GuardedFetchError(insecureHttpTokenMessage(hostname), 'insecure_http');
  }
  return {
    addresses: addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    })),
  };
}

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 20_000;
const DEADLINE_MS = 60_000;
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

async function beforeDeadline<T>(
  work: Promise<T>,
  deadline: number,
  host: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new GuardedFetchError(`${host} did not answer in time.`, 'unreachable')),
      Math.max(0, deadline - Date.now()),
    );
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

function requestPinned(
  url: URL,
  target: CheckedTarget,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  limits: { idleMs: number; deadline: number; maxBodyBytes: number },
  onWarn?: (msg: string, meta: Record<string, unknown>) => void,
): Promise<Response> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    const [first] = target.addresses;
    if (options.all) callback(null, target.addresses);
    else callback(null, first!.address, first!.family);
  };
  const mod = url.protocol === 'https:' ? https : http;
  const options: http.RequestOptions & {
    autoSelectFamily: boolean;
    autoSelectFamilyAttemptTimeout: number;
  } = {
    method: init.method ?? 'GET',
    headers: init.headers,
    lookup: pinned,
    agent: false,
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: 2500,
    timeout: limits.idleMs,
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    const succeed = (res: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(res);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
      req.destroy();
    };
    const deadline = setTimeout(
      () => fail(new GuardedFetchError(`${url.hostname} did not answer in time.`, 'unreachable')),
      Math.max(0, limits.deadline - Date.now()),
    );
    const tooLarge = () =>
      new GuardedFetchError(`${url.hostname} sent too large a reply.`, 'unreachable');
    const req = mod.request(url, options, (res) => {
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > limits.maxBodyBytes) {
        fail(tooLarge());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > limits.maxBodyBytes) {
          fail(tooLarge());
          return;
        }
        chunks.push(c);
      });
      res.on('error', (err) => {
        if (!settled) fail(err instanceof GuardedFetchError ? err : unreachable(err));
      });
      res.on('aborted', () =>
        fail(new GuardedFetchError(`${url.hostname} closed the connection.`, 'unreachable')),
      );
      res.on('end', () => {
        const status = res.statusCode ?? 502;
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) for (const one of v) headers.append(k, one);
          else if (v !== undefined) headers.set(k, v);
        }
        const body = NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks);
        try {
          succeed(
            new Response(body, {
              status: status < 200 || status > 599 ? 502 : status,
              headers,
            }),
          );
        } catch (err) {
          fail(err);
        }
      });
    });
    req.on('timeout', () =>
      fail(new GuardedFetchError(`${url.hostname} did not answer in time.`, 'unreachable')),
    );
    function unreachable(err: Error): GuardedFetchError {
      onWarn?.('git host request could not connect', {
        host: url.hostname,
        addresses: target.addresses.length,
        code: (err as NodeJS.ErrnoException).code ?? err.name,
      });
      return new GuardedFetchError(`Statecraft could not reach ${url.hostname}.`, 'unreachable');
    }
    req.on('error', (err) => {
      if (!settled) fail(err instanceof GuardedFetchError ? err : unreachable(err));
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

export function redirectRefusal(from: URL, to: URL): string | null {
  if (to.hostname !== from.hostname) {
    return `${from.hostname} sent Statecraft to ${to.hostname}. Statecraft does not send your access token to another host.`;
  }
  if ((from.protocol === 'https:' && to.protocol !== 'https:') || to.port !== from.port) {
    return `${from.hostname} sent Statecraft to ${to.protocol}//${to.host}. Statecraft sends your access token only to the same address, or from http to https.`;
  }
  return null;
}

export async function guardedFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  opts: GuardOptions,
): Promise<Response> {
  let url = new URL(rawUrl);
  let request = init;
  const limits = {
    idleMs: opts.timeoutMs ?? IDLE_TIMEOUT_MS,
    deadline: Math.min(
      Date.now() + (opts.deadlineMs ?? DEADLINE_MS),
      opts.deadlineAt ?? Infinity,
    ),
    maxBodyBytes: opts.maxBodyBytes ?? MAX_BODY_BYTES,
  };
  for (let hop = 0; ; hop++) {
    const target = await beforeDeadline(checkTarget(url, opts), limits.deadline, url.hostname);
    const res = await requestPinned(url, target, request, limits, opts.onWarn);
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    if (hop >= MAX_REDIRECTS) {
      throw new GuardedFetchError(`${url.hostname} redirected too many times.`, 'redirect');
    }
    const next = new URL(location, url);
    const refused = redirectRefusal(url, next);
    if (refused) throw new GuardedFetchError(refused, 'redirect');
    if (
      res.status === 303 ||
      ((res.status === 301 || res.status === 302) && (request.method ?? 'GET') !== 'GET')
    ) {
      request = { headers: request.headers, method: 'GET' };
    }
    url = next;
  }
}

export function guardedFetcher(opts: GuardOptions): FetchLike {
  return (url, init) => guardedFetch(url, init, opts);
}

export async function executeGitHostJob(
  job: GitHostJob,
  opts: GuardOptions,
  jobDeadlineMs = GIT_HOST_JOB_DEADLINE_MS,
): Promise<GitHostJobResult> {
  let host = job.target;
  const jobOpts: GuardOptions = {
    ...opts,
    deadlineAt: Math.min(opts.deadlineAt ?? Infinity, Date.now() + jobDeadlineMs),
  };
  try {
    const base = new URL(jobBaseUrl(job));
    host = base.hostname;
    await checkTarget(base, jobOpts);
    return await runGitHostJob(job, guardedFetcher(jobOpts));
  } catch (err) {
    if (err instanceof GuardedFetchError) {
      return { ok: false, reason: err.reason, message: err.message };
    }
    opts.onWarn?.('git host request failed', {
      kind: job.kind,
      host,
      error: err instanceof Error ? err.name : 'unknown',
    });
    return {
      ok: false,
      reason: 'failed',
      message: `Statecraft could not complete the request to ${host}.`,
    };
  }
}
