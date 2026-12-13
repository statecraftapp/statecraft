import { v } from 'convex/values';
import type { Doc } from '../_generated/dataModel';
// Signed paths to design systems' dev servers on a team server.
//
// A team server runs each design system's dev server on a loopback port. Its
// front port proxies `/dev/<designSystemId>/<port>/<nonce>.<signature>/` on
// the canvas address to that port. Convex signs the path with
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

/**
 * What the canvas needs to reach the dev server. On a team server the browser
 * uses `basePath` on the canvas address, and the loopback origin means nothing
 * to it, so it is left out. See `signedDevServerPath`.
 */
export function devServerForClient(devServer: Doc<'designSystems'>['devServer']) {
  if (!devServer) return null;
  return devServer.basePath ? { ...devServer, origin: '' } : devServer;
}

type PersonalDevServer = Doc<'personalDevServers'>['devServer'];

/**
 * The dev servers a person's canvas tries, in order: their own computers'
 * servers, newest first, then the team server's. The canvas uses the first it
 * can reach, so another computer's server is skipped.
 *
 * With hosting off, as in Local mode, there is no team server dev server. A
 * record an older Local stack left is ignored, so the canvas does not wait on
 * a port nothing listens on.
 */
export function orderDevServers(
  personal: PersonalDevServer[],
  team: Doc<'designSystems'>['devServer'],
  hostingOn = true,
): Array<NonNullable<ReturnType<typeof devServerForClient>> | PersonalDevServer> {
  const own = [...personal].sort((a, b) => b.startedAtMs - a.startedAtMs);
  const shared = hostingOn ? devServerForClient(team) : null;
  return shared ? [...own, shared] : own;
}

/** A dev server as the daemon or the team server reports it. */
export const DEV_SERVER_SHAPE = v.object({
  origin: v.string(),
  entry: v.string(),
  peers: v.array(v.object({ specifier: v.string(), path: v.string() })),
  preambles: v.array(v.string()),
  startedAtMs: v.number(),
  basePath: v.optional(v.string()),
});
