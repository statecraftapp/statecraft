import { v } from '../../server/runtime/values';
import type { Doc } from '../_generated/dataModel';
import { cleanBuildDetail, cleanBuildError, cleanSharedText } from './buildFailure';
// Signed paths to design systems' dev servers on a team server.
//
// A team server runs each design system's dev server on a loopback port. Its
// front port proxies `/dev/<designSystemId>/<port>/<nonce>.<signature>/` on
// the canvas address to that port. Backend signs the path with
// `DEV_SERVER_ACCESS_SECRET`, and only workspace members are given it (through
// `designSystems.getBundleUrls`). The proxy checks the signature with the same
// secret before it forwards anything, so a request cannot reach any other
// loopback port. A new nonce is used each time the dev server starts.
//
// Browsers load modules without custom headers, and a cookie set by the canvas
// is often blocked as third-party when the editor is on another domain, so the
// secret is in the path. Published bundles work the same way
// (`/api/ds-assets/<id>/<hash>/`).
//
// The proxy's copy of the check is in `scripts/local/lib/server.mjs`.

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The signed path, or `null` when this deployment has no secret set. */
export async function signedDevServerPath(designSystemId: string, port: number): Promise<string | null> {
  const secret = process.env.DEV_SERVER_ACCESS_SECRET;
  if (!secret) return null;
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const nonce = base64url(nonceBytes);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signed = `${designSystemId}:${port}:${nonce}`;
  const sig = base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signed))));
  return `/dev/${designSystemId}/${port}/${nonce}.${sig}/`;
}

export const DEV_SERVER_WARNING_SHAPE = v.object({
  code: v.string(),
  message: v.string(),
});

export const DEV_SERVER_ERROR_SHAPE = v.object({
  title: v.string(),
  detail: v.string(),
  suggestion: v.optional(v.string()),
});

/** A personal dev server record as the desktop daemon stores it. */
export const PERSONAL_DEV_SERVER_SHAPE = v.object({
  // Absent on rows written before status existed, which were always running.
  status: v.optional(v.union(v.literal('running'), v.literal('failed'))),
  origin: v.optional(v.string()),
  entry: v.optional(v.string()),
  peers: v.optional(v.array(v.object({ specifier: v.string(), path: v.string() }))),
  preambles: v.optional(v.array(v.string())),
  startedAtMs: v.number(),
  error: v.optional(DEV_SERVER_ERROR_SHAPE),
  warnings: v.optional(v.array(DEV_SERVER_WARNING_SHAPE)),
});

/** A dev server as the daemon or the team server reports it. */
export const DEV_SERVER_SHAPE = v.object({
  status: v.optional(v.union(v.literal('running'), v.literal('failed'))),
  origin: v.optional(v.string()),
  entry: v.optional(v.string()),
  peers: v.optional(v.array(v.object({ specifier: v.string(), path: v.string() }))),
  preambles: v.optional(v.array(v.string())),
  startedAtMs: v.number(),
  basePath: v.optional(v.string()),
  error: v.optional(DEV_SERVER_ERROR_SHAPE),
  warnings: v.optional(v.array(DEV_SERVER_WARNING_SHAPE)),
});

type AnyDevServer = Doc<'designSystems'>['devServer'] | Doc<'personalDevServers'>['devServer'];

/** A running dev server's connection fields, as sent to the canvas. */
export type RunningDevServer = {
  origin: string;
  entry: string;
  peers: Array<{ specifier: string; path: string }>;
  preambles: string[];
  startedAtMs: number;
  basePath?: string;
};

/** Whether a stored dev server record describes a running server the canvas can load from. */
export function isRunningDevServer(devServer: AnyDevServer | null | undefined): boolean {
  if (!devServer) return false;
  if ((devServer.status ?? 'running') !== 'running') return false;
  if (!devServer.entry) return false;
  const hasBase = 'basePath' in devServer && Boolean(devServer.basePath);
  return Boolean(devServer.origin) || hasBase;
}

/**
 * What the canvas needs to reach the dev server. On a team server the browser
 * uses `basePath` on the canvas address, and the loopback origin means nothing
 * to it, so it is left out. Failed records return `null`. See `signedDevServerPath`.
 */
export function devServerForClient(devServer: AnyDevServer | null | undefined): RunningDevServer | null {
  if (!devServer || !isRunningDevServer(devServer)) return null;
  const basePath = 'basePath' in devServer ? devServer.basePath : undefined;
  return {
    origin: basePath ? '' : (devServer.origin ?? ''),
    entry: devServer.entry!,
    peers: devServer.peers ?? [],
    preambles: devServer.preambles ?? [],
    startedAtMs: devServer.startedAtMs,
    ...(basePath ? { basePath } : {}),
  };
}

type PersonalDevServer = Doc<'personalDevServers'>['devServer'];

/**
 * The dev servers a person's canvas tries, in order: their own computers'
 * running servers, newest first, then the team server's. The canvas uses the
 * first it can reach, so another computer's server is skipped. Failed records
 * are never sent to the canvas.
 *
 * With hosting off, as in Local mode, there is no team server dev server. A
 * record an older Local stack left is ignored, so the canvas does not wait on
 * a port nothing listens on.
 */
export function orderDevServers(
  personal: PersonalDevServer[],
  team: Doc<'designSystems'>['devServer'],
  hostingOn = true,
): RunningDevServer[] {
  const own = personal
    .map((p) => devServerForClient(p))
    .filter((p): p is RunningDevServer => p !== null)
    .sort((a, b) => b.startedAtMs - a.startedAtMs);
  const shared = hostingOn ? devServerForClient(team) : null;
  return shared ? [...own, shared] : own;
}

type CleanableDevServer = {
  error?: { title: string; detail: string; suggestion?: string };
  warnings?: Array<{ code: string; message: string }>;
};

const MAX_ERROR_TITLE_CHARS = 300;
const MAX_ERROR_DETAIL_CHARS = 4_000;
const MAX_ERROR_SUGGESTION_CHARS = 1_500;
const MAX_WARNINGS = 20;
const MAX_WARNING_CODE_CHARS = 120;
const MAX_WARNING_MESSAGE_CHARS = 1_500;

function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** `devServer` with home folders, URL credentials and secrets removed and text fields bounded. */
export function cleanDevServer<T extends CleanableDevServer>(devServer: T, secrets: readonly string[] = []): T {
  const clean = (s: string) => cleanSharedText(s, secrets);
  const cleanedError =
    devServer.error !== undefined
      ? (() => {
          const e = cleanBuildError(devServer.error, secrets);
          return {
            ...e,
            title: clip(e.title, MAX_ERROR_TITLE_CHARS),
            detail: clip(e.detail, MAX_ERROR_DETAIL_CHARS),
            ...(e.suggestion !== undefined ? { suggestion: clip(e.suggestion, MAX_ERROR_SUGGESTION_CHARS) } : {}),
          };
        })()
      : undefined;
  return {
    ...devServer,
    ...(cleanedError !== undefined ? { error: cleanedError } : {}),
    ...(devServer.warnings !== undefined
      ? {
          warnings: devServer.warnings.slice(0, MAX_WARNINGS).map((w) => ({
            ...w,
            code: clip(w.code, MAX_WARNING_CODE_CHARS),
            message: clip(clean(w.message), MAX_WARNING_MESSAGE_CHARS),
          })),
        }
      : {}),
  };
}

export type DevServerWarning = { code: string; message: string };

export type DevServerFailureError = {
  title: string;
  detail: string | null;
  suggestion: string | null;
};

export type DevServerNotice =
  | {
      status: 'failed';
      source: 'personal' | 'team';
      startedAtMs: number;
      error: DevServerFailureError;
      warnings: DevServerWarning[];
    }
  | {
      status: 'running';
      source: 'personal' | 'team';
      startedAtMs: number;
      warnings: DevServerWarning[];
    };

function noticeFromRecord(record: AnyDevServer | null | undefined, source: 'personal' | 'team'): DevServerNotice | null {
  if (!record) return null;
  const warnings = (record.warnings ?? []).map((w) => ({
    code: w.code,
    message: cleanSharedText(w.message),
  }));
  if (record.status === 'failed') {
    const raw = record.error ?? { title: 'The dev server did not start', detail: '' };
    return {
      status: 'failed',
      source,
      startedAtMs: record.startedAtMs,
      error: {
        title: cleanSharedText(raw.title),
        detail: cleanBuildDetail(cleanSharedText(raw.detail)),
        suggestion: raw.suggestion ? cleanSharedText(raw.suggestion) : null,
      },
      warnings,
    };
  }
  if (warnings.length === 0) return null;
  return {
    status: 'running',
    source,
    startedAtMs: record.startedAtMs,
    warnings,
  };
}

/**
 * The live-server failure or warnings to show on a design system's settings
 * page, or `null` when nothing needs attention. Checks the caller's newest
 * personal dev server record first (plus warnings on any other currently
 * running personal dev server), then the team server's when hosting is on.
 */
export function devServerNoticeFor(
  personal: PersonalDevServer[],
  team: Doc<'designSystems'>['devServer'],
  hostingOn = true,
): DevServerNotice | null {
  const sortedPersonal = [...personal].sort((a, b) => b.startedAtMs - a.startedAtMs);
  const newestNotice = noticeFromRecord(sortedPersonal[0], 'personal');
  if (newestNotice) return newestNotice;
  for (const p of sortedPersonal.slice(1)) {
    if (isRunningDevServer(p)) {
      const runningWarning = noticeFromRecord(p, 'personal');
      if (runningWarning) return runningWarning;
    }
  }
  return hostingOn ? noticeFromRecord(team, 'team') : null;
}
