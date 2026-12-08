// SSRF guard for the Trace URL-capture path (issue #225).
//
// The worker fetches an arbitrary user-supplied URL with a real headless
// browser. Without a guard that is a server-side-request-forgery primitive:
// a URL like `http://169.254.169.254/latest/meta-data/` (cloud metadata),
// `http://localhost:6379` (in-cluster Redis), or a `10.x`/`192.168.x` host
// would let the capture reach internal services from the worker's network
// position.
//
// This module is intentionally dependency-free (no convex/, no node builtins)
// so it can be imported from both the Convex mutation (create-time literal
// check) and the journey-worker (fetch-time re-check, including every redirect
// hop; DNS-rebinding and redirect-into-private are only catchable there).
//
// The create-time check is a fast-fail for obviously-bad input. It cannot
// resolve DNS, so a hostname that resolves to a private IP still passes here
// and is caught worker-side where the resolved address is known.

// Private and loopback addresses are blocked by default, because a shared
// server must not let its users reach the server's own network. Two setups
// lift that block, since the person using Statecraft owns the network:
//
// - Local mode (`LOCAL_SINGLE_USER=1`), where the user wants to trace their
//   own `localhost:3000` or clone from a git server on their own network.
// - A team server whose operator sets `STATECRAFT_ALLOW_PRIVATE_HOSTS=true`.
//
// Cloud metadata and link-local addresses stay blocked either way: nobody
// needs to trace or clone from them, and they hand out cloud credentials.
export interface SsrfOptions {
  allowPrivate?: boolean;
}

/** Whether this deployment lets users reach private hosts. Takes the env
 * rather than reading `process.env`, so this module stays dependency-free. */
export function privateHostsAllowed(env: Record<string, string | undefined>): boolean {
  return env.LOCAL_SINGLE_USER === '1' || env.STATECRAFT_ALLOW_PRIVATE_HOSTS === 'true';
}

/** The host check both guards and the worker use: private hosts, unless the
 * deployment allows them, and metadata / link-local hosts always. */
export function isBlockedHost(host: string, opts: SsrfOptions = {}): boolean {
  return opts.allowPrivate ? isMetadataHost(host) : isPrivateHost(host);
}

export interface SsrfCheck {
  ok: boolean;
  // Machine-readable reason, suitable for a `lastError` hint / app-error hint.
  reason?:
    | 'not_a_url'
    | 'bad_scheme'
    | 'no_host'
    | 'private_host'
    | 'blocked_port';
  message?: string;
}

// Ports we refuse outright: the common internal-service footguns. The allow
// path is http/https, which normally hit 80/443, so an explicit unusual port is
// a strong SSRF signal. This is a denylist rather than an allowlist, so ordinary
// non-standard-but-public ports (e.g. :8080 on a real site) still work.
const BLOCKED_PORTS = new Set([
  22, 23, 25, 3306, 5432, 6379, 9200, 11211, 27017,
]);

export function checkUrlForSsrf(raw: string, opts: SsrfOptions = {}): SsrfCheck {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: 'not_a_url', message: 'Not a valid URL.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'bad_scheme',
      message: `Only http(s) URLs can be captured (got ${url.protocol}).`,
    };
  }
  const host = url.hostname.toLowerCase();
  if (!host) {
    return { ok: false, reason: 'no_host', message: 'URL has no host.' };
  }
  if (url.port) {
    const p = Number(url.port);
    if (BLOCKED_PORTS.has(p)) {
      return {
        ok: false,
        reason: 'blocked_port',
        message: `Port ${p} is blocked.`,
      };
    }
  }
  if (isBlockedHost(host, opts)) {
    return {
      ok: false,
      reason: 'private_host',
      message: opts.allowPrivate
        ? `Statecraft cannot capture ${host}. Cloud metadata and link-local addresses are always blocked.`
        : `Statecraft cannot capture ${host}, because this server does not allow private or internal addresses.`,
    };
  }
  return { ok: true };
}

// Guard for a user-supplied git host (issue #207: self-hosted GitLab / Gitea /
// any HTTPS git remote). Same threat as the Trace capture path above, different
// input shape: here we hold a bare hostname (or `host:port`) that will be
// interpolated into a clone URL and handed to a `git` subprocess on the Fly
// network, where `169.254.169.254` and internal `.flycast` services are
// reachable.
//
// Stricter than `checkUrlForSsrf` in two ways, both deliberate:
//   - https only. A clone URL we build ourselves has no reason to be plaintext,
//     and http would leak the credential we put in the userinfo.
//   - port 443 only. Trace uses a denylist because it must reach ordinary public
//     sites on odd ports. A git remote has no such need, so an allowlist of one
//     is enough.
//
// Like its sibling this is a string check and cannot resolve DNS. A hostname
// whose A record points somewhere private still passes here and must be caught
// worker-side, where the resolved address is known. See
// `services/journey-worker/src/repoIngest/git.ts`.
export function checkGitHostForSsrf(rawHost: string, opts: SsrfOptions = {}): SsrfCheck {
  const trimmed = rawHost.trim();
  if (!trimmed) {
    return { ok: false, reason: 'no_host', message: 'No host given.' };
  }
  // Reject anything that smuggles in a scheme, credentials, a path, or a query
  // before we ever try to parse it as a host.
  if (/[/\\@?#\s]/.test(trimmed)) {
    return {
      ok: false,
      reason: 'not_a_url',
      message: 'Enter just the host — for example gitlab.com or git.acme.com.',
    };
  }
  let url: URL;
  try {
    url = new URL(`https://${trimmed}`);
  } catch {
    return { ok: false, reason: 'not_a_url', message: `"${trimmed}" isn't a valid host.` };
  }
  const host = url.hostname.toLowerCase();
  if (!host) {
    return { ok: false, reason: 'no_host', message: `"${trimmed}" isn't a valid host.` };
  }
  if (url.port && url.port !== '443') {
    return {
      ok: false,
      reason: 'blocked_port',
      message: `Git hosts must be reachable on https (port 443); got port ${url.port}.`,
    };
  }
  if (isBlockedHost(host, opts)) {
    return {
      ok: false,
      reason: 'private_host',
      message: opts.allowPrivate
        ? `Statecraft cannot reach ${host}. Cloud metadata and link-local addresses are always blocked.`
        : `Statecraft cannot reach ${host}, because this server does not allow private or internal addresses.`,
    };
  }
  return { ok: true };
}

// Normalize a user-typed git host to the canonical form we store and compare
// on: lowercased, no scheme, no trailing dot, no `:443`. Returns null when the
// input cannot be a host at all. Callers still have to run
// `checkGitHostForSsrf`; this only canonicalizes, it does not authorize.
export function normalizeGitHost(rawHost: string): string | null {
  const stripped = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!stripped) return null;
  let url: URL;
  try {
    url = new URL(`https://${stripped}`);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return host || null;
}

// True when `host` is a loopback, private, link-local or metadata address,
// either as a literal IP or an obviously-internal hostname. Accepts an
// already-resolved IP too, so the worker can re-run this on the address it got
// back from DNS.
export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, ''); // strip IPv6 brackets

  // Obvious internal hostnames (no DNS needed).
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  // Cloud metadata endpoints.
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h === 'metadata') {
    return true;
  }

  // IPv4 literal ranges.
  const v4 = parseIpv4(h);
  if (v4) {
    const [a, b] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local (incl. metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  // IPv6 literals. Parse to 8 groups so we catch the forms `new URL()`
  // produces. An IPv4-mapped address is serialized to hex
  // (`::ffff:127.0.0.1` → `::ffff:7f00:1`), so a dotted-decimal regex on the
  // normalized host never matches. Decode the embedded IPv4 and re-check.
  if (h.includes(':')) {
    const g = parseIpv6(h);
    // A colon-bearing host we cannot parse is not a clean public target, so be
    // conservative and treat it as private. We only ever want to capture a
    // normal public site, never an exotic literal.
    if (!g) return true;

    const allZeroExceptLast = g.slice(0, 7).every((x) => x === 0);
    if (allZeroExceptLast && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
    if ((g[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10

    const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    // IPv4-mapped ::ffff:a.b.c.d (::ffff:0:0/96) and IPv4-compatible ::a.b.c.d.
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0) {
      if (g[5] === 0xffff || g[5] === 0) return isPrivateHost(embeddedV4());
    }
    // NAT64 well-known prefix 64:ff9b::/96 (and 64:ff9b:1::/48 local-use).
    if (g[0] === 0x0064 && g[1] === 0xff9b) return isPrivateHost(embeddedV4());
    return false;
  }

  return false;
}

// True when `host` is a cloud metadata endpoint or a link-local address
// (169.254.0.0/16, fe80::/10), including IPv4-mapped forms. Blocked even where
// private hosts are allowed.
export function isMetadataHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.metadata.google.internal')) {
    return true;
  }
  const v4 = parseIpv4(h);
  if (v4) return v4[0] === 169 && v4[1] === 254;
  if (h.includes(':')) {
    const g = parseIpv6(h);
    if (!g) return true; // unparseable: fail closed
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local
    if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true; // AWS IPv6 metadata fd00:ec2::254
    const embeddedV4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
      return isMetadataHost(embeddedV4);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) return isMetadataHost(embeddedV4);
  }
  return false;
}

function parseIpv4(h: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => n > 255)) return null;
  return parts as [number, number, number, number];
}

// Expand an IPv6 literal (brackets already stripped, lowercased, no zone id)
// to its 8 sixteen-bit groups. Handles `::` compression and a trailing
// embedded dotted-IPv4 (`::ffff:1.2.3.4`). Returns null if malformed.
function parseIpv6(h: string): number[] | null {
  let s = h;
  // Fold a trailing dotted-IPv4 tail into two hex groups first.
  const tail = /(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail) {
    const v4 = parseIpv4(tail[2]);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = `${tail[1]}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseChunk = (chunk: string): number[] | null => {
    if (chunk === '') return [];
    const out: number[] = [];
    for (const grp of chunk.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(grp)) return null;
      out.push(parseInt(grp, 16));
    }
    return out;
  };
  const head = parseChunk(halves[0]);
  if (head === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const back = parseChunk(halves[1]);
  if (back === null) return null;
  const fill = 8 - head.length - back.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...back];
}
