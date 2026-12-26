// Socket-level DNS-pinned HTTP/HTTPS fetch for user-supplied LLM endpoints.
//
// Defeats DNS rebinding TOCTOU by validating every resolved IP inside Node's
// `http.request` / `https.request` custom `lookup` callback before the TCP
// socket connects, refuses HTTP redirects (`3xx`), enforces a connect/headers
// timeout against Slowloris attacks, and safely handles null-body / invalid
// HTTP status codes without throwing uncaught exceptions inside event listeners.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import {
  checkLlmBaseUrlForSsrf,
  isBlockedHost,
  isPrivateHost,
  type SsrfOptions,
} from './ssrfGuard';

export interface SsrfSafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Max time to wait for response headers (ms). Defaults to 30_000. */
  headersTimeoutMs?: number;
  /** Max socket idle time (ms) after connecting. Defaults to 120_000. */
  idleTimeoutMs?: number;
}

export type DnsLookupAll = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookupAll: DnsLookupAll = (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

const DEFAULT_HEADERS_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const NULL_BODY_STATUSES = new Set([204, 205]);

/**
 * Read a Response body as UTF-8 text up to `maxBytes` (default 64 KB) to
 * prevent OOM crashes from malicious or misbehaving upstream endpoints.
 */
export async function readBoundedText(res: Response, maxBytes = 64 * 1024): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength >= remaining) {
        out += decoder.decode(value.subarray(0, remaining), { stream: false });
        await reader.cancel().catch(() => {});
        return out;
      }
      out += decoder.decode(value, { stream: true });
      total += value.byteLength;
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Perform an HTTP(S) request to a user-supplied LLM URL with socket-level DNS
 * pinning, redirect blocking, and headers/idle timeouts.
 */
export async function ssrfSafeFetch(
  rawUrl: string,
  init: SsrfSafeFetchInit = {},
  ssrfOpts: SsrfOptions = {},
  lookupAll: DnsLookupAll = defaultLookupAll,
): Promise<Response> {
  if (init.signal?.aborted) {
    const reason = init.signal.reason;
    if (reason instanceof Error) throw reason;
    // Shared with journey-worker; throw a plain Error rather than BackendError.
    // eslint-disable-next-line no-restricted-syntax
    throw new Error('Request aborted');
  }

  const check = checkLlmBaseUrlForSsrf(rawUrl, ssrfOpts);
  if (!check.ok) {
    // Shared with journey-worker; throw a plain Error rather than BackendError.
    // eslint-disable-next-line no-restricted-syntax
    throw new Error(check.message ?? 'Blocked LLM endpoint URL.');
  }
  const url = new URL(rawUrl);

  const pinnedLookup = (
    hostname: string,
    options: dns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | dns.LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    void lookupAll(hostname)
      .then((records) => {
        if (!records || records.length === 0) {
          const err = new Error(`Could not resolve host ${hostname}`) as NodeJS.ErrnoException;
          err.code = 'ENOTFOUND';
          callback(err, '');
          return;
        }
        for (const rec of records) {
          if (isBlockedHost(rec.address, ssrfOpts)) {
            const err = new Error(
              `Blocked LLM endpoint ${hostname}: resolved to disallowed address`,
            ) as NodeJS.ErrnoException;
            err.code = 'EACCES';
            callback(err, '');
            return;
          }
          if (url.protocol === 'http:' && !isPrivateHost(rec.address)) {
            const err = new Error(
              `Blocked LLM endpoint ${hostname}: plain HTTP is not allowed for public addresses`,
            ) as NodeJS.ErrnoException;
            err.code = 'EACCES';
            callback(err, '');
            return;
          }
        }
        const picked = records[0];
        if ((options as { all?: boolean } | undefined)?.all) {
          callback(null, records);
        } else {
          callback(null, picked.address, picked.family);
        }
      })
      .catch((err: unknown) => {
        callback(
          err instanceof Error ? (err as NodeJS.ErrnoException) : new Error(String(err)),
          '',
        );
      });
  };

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishResolve = (res: Response) => {
      if (settled) return;
      settled = true;
      clearTimeout(headersTimer);
      resolve(res);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(headersTimer);
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const isHttps = url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const idleTimeoutMs = init.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    const req = transport.request(
      url,
      {
        method: init.method ?? 'GET',
        headers: init.headers,
        signal: init.signal,
        agent: false,
        timeout: idleTimeoutMs,
        lookup: pinnedLookup as unknown as http.RequestOptions['lookup'],
      },
      (res) => {
        try {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.destroy();
            req.destroy();
            finishReject(new Error(`LLM endpoint returned an unexpected redirect (HTTP ${status}).`));
            return;
          }
          if (status < 200 || status > 599) {
            res.destroy();
            req.destroy();
            finishReject(new Error(`LLM endpoint returned an invalid HTTP status (${status}).`));
            return;
          }

          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            try {
              if (Array.isArray(v)) {
                for (const item of v) headers.append(k, item);
              } else if (typeof v === 'string') {
                headers.set(k, v);
              }
            } catch {
              // Ignore malformed upstream header names/values rather than crashing.
            }
          }

          if (NULL_BODY_STATUSES.has(status)) {
            res.resume();
            finishResolve(
              new Response(null, {
                status,
                statusText: res.statusMessage ?? '',
                headers,
              }),
            );
            return;
          }

          const webStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
          finishResolve(
            new Response(webStream, {
              status,
              statusText: res.statusMessage ?? '',
              headers,
            }),
          );
        } catch (err) {
          res.destroy();
          finishReject(err);
        }
      },
    );

    const timeoutMs = init.headersTimeoutMs ?? DEFAULT_HEADERS_TIMEOUT_MS;
    const headersTimer = setTimeout(() => {
      req.destroy(new Error(`LLM request timed out after ${timeoutMs}ms waiting for response headers.`));
    }, timeoutMs);

    req.on('timeout', () => {
      req.destroy(new Error(`LLM request timed out after ${idleTimeoutMs}ms of socket inactivity.`));
    });

    req.on('error', (err) => {
      finishReject(err);
    });

    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}
