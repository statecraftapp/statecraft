// A `fetch` for requests that carry a git access token.
//
// Before each connection it resolves the host name and checks every address:
//
// - Cloud metadata and link-local addresses are always refused. Private
//   addresses are refused too when the operator sets
//   `STATECRAFT_BLOCK_PRIVATE_HOSTS=true` (`gitHostOptions`).
// - Over plain http the token could be read on the way, so every address must
//   be loopback or private (`isPrivateHost`). A public address is refused.
//
// It then connects to the address it checked, not to whatever the name
// resolves to a moment later. That stops DNS rebinding, where a name answers
// with a private address for the check and a different one for the
// connection. TLS still checks the certificate against the host name.
//
// Redirects are followed by hand, up to 3, and each one is checked the same
// way. A redirect to another host is refused, so the token never goes
// anywhere but the host it was given for. So is a redirect from https to
// http, or to another port on the same host.
//
// Each call has a deadline that covers every lookup, connection, header and
// body, redirects included, and a cap on the size of the reply. A host that
// sends 1 byte every few seconds cannot hold a worker slot for longer than
// the deadline.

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
} from '../../../../convex/lib/ssrfGuard.js';
import type { FetchLike } from '../../../../convex/lib/refAdvertisement.js';
import { log } from '../log.js';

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
  /** Which private addresses this deployment may reach. */
  ssrf: SsrfOptions;
  /** Looks up a host name's addresses. Replaced in tests. */
  resolve?: Resolver;
  /** How long the socket may stay idle. */
  timeoutMs?: number;
  /**
   * The most time the whole call may take: every lookup, connection,
   * header and body, redirects included.
   */
  deadlineMs?: number;
  /**
   * A `Date.now()` time no call may pass, whatever `deadlineMs` allows. Set
   * for a job of several calls, so the job as a whole ends on time.
   */
  deadlineAt?: number;
  /** The largest reply body Statecraft reads, in bytes. */
  maxBodyBytes?: number;
}

/** The addresses a request may connect to, after every one passed the checks. */
export interface CheckedTarget {
  /** In the order the resolver gave them. Never empty. */
  addresses: Array<{ address: string; family: 4 | 6 }>;
}

/**
 * Check where `url` points, as above. Returns every address the name has.
 * The request may connect only to these. Throws `GuardedFetchError` when the
 * host is refused.
 */
export async function checkTarget(url: URL, opts: GuardOptions): Promise<CheckedTarget> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new GuardedFetchError(`Statecraft only sends access tokens over https or http, not ${url.protocol}`, 'blocked_host');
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
      throw new GuardedFetchError(`Statecraft could not find the address of ${hostname}.`, 'unreachable');
    }
  }
  if (addresses.some((a) => isBlockedHost(a, opts.ssrf))) throw blocked(hostname, opts);
  if (url.protocol === 'http:' && !addresses.every((a) => isPrivateHost(a))) {
    throw new GuardedFetchError(insecureHttpTokenMessage(hostname), 'insecure_http');
  }
  return { addresses: addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })) };
}

function blocked(hostname: string, opts: GuardOptions): GuardedFetchError {
  return new GuardedFetchError(
    opts.ssrf.allowPrivate
      ? `Statecraft cannot reach ${hostname}. Cloud metadata and link-local addresses are always blocked.`
      : `Statecraft cannot reach ${hostname}, because this server does not allow private or internal addresses.`,
    'blocked_host',
  );
}

const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 20_000;
const DEADLINE_MS = 60_000;

/** `work`, or a refusal when `deadline` (a `Date.now()` time) passes first. */
async function beforeDeadline<T>(work: Promise<T>, deadline: number, host: string): Promise<T> {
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
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/**
 * One request, connected to an address in `target` whatever the name resolves
 * to now.
 *
 * Node tries each address in turn until one connects. A name on a home or
 * office network often has an IPv6 address as well as an IPv4 one, and a git
 * server may listen on only one of them. Trying only the first address made
 * the request fail with "could not reach" while the server was up.
 */
function requestPinned(
  url: URL,
  target: CheckedTarget,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  limits: { idleMs: number; deadline: number; maxBodyBytes: number },
): Promise<Response> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    const [first] = target.addresses;
    if (options.all) callback(null, target.addresses);
    else callback(null, first.address, first.family);
  };
  const mod = url.protocol === 'https:' ? https : http;
  // `autoSelectFamily` makes Node ask `lookup` for every address and try each
  // in turn. Raise `autoSelectFamilyAttemptTimeout` above Node's 250ms default
  // so dual-stack self-hosted git servers over corporate VPNs/WANs do not time
  // out prematurely.
  const options: http.RequestOptions & {
    autoSelectFamily: boolean;
    autoSelectFamilyAttemptTimeout: number;
  } = {
    method: init.method ?? 'GET',
    headers: init.headers,
    lookup: pinned,
    // No keep-alive pool: a pooled socket could carry the next request to
    // an address this request did not check.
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
    // Settles with `err` first, then stops the request, so the reason given
    // is the first one, not the closed connection that follows.
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(err);
      req.destroy();
    };
    // The deadline covers the connection, the headers and the whole body.
    const deadline = setTimeout(
      () => fail(new GuardedFetchError(`${url.hostname} did not answer in time.`, 'unreachable')),
      Math.max(0, limits.deadline - Date.now()),
    );
    const tooLarge = () => new GuardedFetchError(`${url.hostname} sent too large a reply.`, 'unreachable');
    const req = mod.request(
      url,
      options,
      (res) => {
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
        res.on('aborted', () => fail(new GuardedFetchError(`${url.hostname} closed the connection.`, 'unreachable')));
        res.on('end', () => {
          const status = res.statusCode ?? 502;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const one of v) headers.append(k, one);
            else if (v !== undefined) headers.set(k, v);
          }
          const body = NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks);
          try {
            succeed(new Response(body, { status: status < 200 || status > 599 ? 502 : status, headers }));
          } catch (err) {
            fail(err);
          }
        });
      },
    );
    req.on('timeout', () => fail(new GuardedFetchError(`${url.hostname} did not answer in time.`, 'unreachable')));
    function unreachable(err: Error): GuardedFetchError {
      // The code, such as ECONNREFUSED or EHOSTUNREACH, says why. macOS
      // answers EHOSTUNREACH for a local address until the user allows the
      // app to find devices on the local network.
      log.warn('git host request could not connect', {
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

/**
 * Why a redirect from `from` to `to` is refused, or null when it may be
 * followed. The token goes only to the same host. On that host, a move from
 * https to http would send it in clear text, and another port may be another
 * service. A move from http to https on the default ports is allowed.
 */
export function redirectRefusal(from: URL, to: URL): string | null {
  if (to.hostname !== from.hostname) {
    return `${from.hostname} sent Statecraft to ${to.hostname}. Statecraft does not send your access token to another host.`;
  }
  if ((from.protocol === 'https:' && to.protocol !== 'https:') || to.port !== from.port) {
    return `${from.hostname} sent Statecraft to ${to.protocol}//${to.host}. Statecraft sends your access token only to the same address, or from http to https.`;
  }
  return null;
}

/** A `fetch` that applies the checks above to every connection it makes. */
export async function guardedFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  opts: GuardOptions,
): Promise<Response> {
  let url = new URL(rawUrl);
  let request = init;
  const limits = {
    idleMs: opts.timeoutMs ?? IDLE_TIMEOUT_MS,
    deadline: Math.min(Date.now() + (opts.deadlineMs ?? DEADLINE_MS), opts.deadlineAt ?? Infinity),
    maxBodyBytes: opts.maxBodyBytes ?? MAX_BODY_BYTES,
  };
  for (let hop = 0; ; hop++) {
    const target = await beforeDeadline(checkTarget(url, opts), limits.deadline, url.hostname);
    const res = await requestPinned(url, target, request, limits);
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    if (hop >= MAX_REDIRECTS) {
      throw new GuardedFetchError(`${url.hostname} redirected too many times.`, 'redirect');
    }
    const next = new URL(location, url);
    const refused = redirectRefusal(url, next);
    if (refused) throw new GuardedFetchError(refused, 'redirect');
    // A 303, or a 301 or 302 after a POST, becomes a GET with no body.
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && (request.method ?? 'GET') !== 'GET')) {
      request = { headers: request.headers, method: 'GET' };
    }
    url = next;
  }
}

/** `guardedFetch` with fixed options, in the shape the shared request code takes. */
export function guardedFetcher(opts: GuardOptions): FetchLike {
  return (url, init) => guardedFetch(url, init, opts);
}
