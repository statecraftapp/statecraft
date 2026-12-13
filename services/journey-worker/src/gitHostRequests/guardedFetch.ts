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
// anywhere but the host it was given for.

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
  /** Per-request time limit. */
  timeoutMs?: number;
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
  timeoutMs: number,
): Promise<Response> {
  const pinned: LookupFunction = (_hostname, options, callback) => {
    const [first] = target.addresses;
    if (options.all) callback(null, target.addresses);
    else callback(null, first.address, first.family);
  };
  const mod = url.protocol === 'https:' ? https : http;
  // `autoSelectFamily` makes Node ask `lookup` for every address and try each
  // in turn. It is on by default from Node 20, and missing from older type
  // definitions.
  const options: http.RequestOptions & { autoSelectFamily: boolean } = {
    method: init.method ?? 'GET',
    headers: init.headers,
    lookup: pinned,
    // No keep-alive pool: a pooled socket could carry the next request to
    // an address this request did not check.
    agent: false,
    autoSelectFamily: true,
    timeout: timeoutMs,
  };
  return new Promise((resolve, reject) => {
    const req = mod.request(
      url,
      options,
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BODY_BYTES) {
            req.destroy();
            reject(new GuardedFetchError(`${url.hostname} sent too large a reply.`, 'unreachable'));
            return;
          }
          chunks.push(c);
        });
        res.on('error', (err) => reject(err));
        res.on('end', () => {
          const status = res.statusCode ?? 502;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const one of v) headers.append(k, one);
            else if (v !== undefined) headers.set(k, v);
          }
          const body = NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks);
          try {
            resolve(new Response(body, { status: status < 200 || status > 599 ? 502 : status, headers }));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new GuardedFetchError(`${url.hostname} did not answer in time.`, 'unreachable')));
    req.on('error', (err) => {
      if (err instanceof GuardedFetchError) return reject(err);
      // The code, such as ECONNREFUSED or EHOSTUNREACH, says why. macOS
      // answers EHOSTUNREACH for a local address until the user allows the
      // app to find devices on the local network.
      log.warn('git host request could not connect', {
        host: url.hostname,
        addresses: target.addresses.length,
        code: (err as NodeJS.ErrnoException).code ?? err.name,
      });
      reject(new GuardedFetchError(`Statecraft could not reach ${url.hostname}.`, 'unreachable'));
    });
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}

/** A `fetch` that applies the checks above to every connection it makes. */
export async function guardedFetch(
  rawUrl: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  opts: GuardOptions,
): Promise<Response> {
  let url = new URL(rawUrl);
  let request = init;
  for (let hop = 0; ; hop++) {
    const target = await checkTarget(url, opts);
    const res = await requestPinned(url, target, request, opts.timeoutMs ?? 20_000);
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location) return res;
    if (hop >= MAX_REDIRECTS) {
      throw new GuardedFetchError(`${url.hostname} redirected too many times.`, 'redirect');
    }
    const next = new URL(location, url);
    if (next.hostname !== url.hostname) {
      throw new GuardedFetchError(
        `${url.hostname} sent Statecraft to ${next.hostname}. Statecraft does not send your access token to another host.`,
        'redirect',
      );
    }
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
