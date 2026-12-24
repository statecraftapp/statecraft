// SSRF guard for the Trace URL-capture path (issue #225).
//
// The worker fetches an arbitrary user-supplied URL with a real headless
// browser. Without a guard that is a server-side-request-forgery primitive:
// a URL like `http://169.254.169.254/latest/meta-data/` (cloud metadata),
// `http://localhost:6379` (in-cluster Redis), or a `10.x`/`192.168.x` host
// would let the capture reach internal services from the worker's network
// position.
//
// This module is intentionally dependency-free (no backend/, no node builtins)
// so it can be imported from both the Backend mutation (create-time literal
// check) and the journey-worker (fetch-time re-check, including every redirect
// hop; DNS-rebinding and redirect-into-private are only catchable there).
//
// The create-time check is a fast-fail for obviously-bad input. It cannot
// resolve DNS, so a hostname that resolves to a private IP still passes here
// and is caught worker-side where the resolved address is known.

// Which private addresses a deployment may reach depends on the path.
//
// Git hosts: private and loopback addresses are allowed by default in both
// modes, so a local Gitea or a company GitLab works. The worker already runs
// an imported repository's install scripts, so blocking the clone itself
// protects little. A team server's operator can set
// `STATECRAFT_BLOCK_PRIVATE_HOSTS=true` to block them again.
//
// Trace capture: private addresses are allowed only in Local mode
// (`LOCAL_SINGLE_USER=1`), or on a team server whose operator sets
// `STATECRAFT_ALLOW_PRIVATE_HOSTS=true`. `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`
// blocks them in every case.
//
// Cloud metadata and link-local addresses stay blocked on every path: nobody
// needs to trace or clone from them, and they hand out cloud credentials.
export interface SsrfOptions {
  allowPrivate?: boolean;
  /** Accept `ssh://` git hosts. Local mode only, where git uses the user's own SSH setup. */
  allowSsh?: boolean;
}

type Env = Record<string, string | undefined>;

/** Whether the operator turned the private-address block back on. */
export function privateHostsBlocked(env: Env): boolean {
  return env.STATECRAFT_BLOCK_PRIVATE_HOSTS === 'true';
}

/** Whether Trace capture may reach private hosts. Takes the env rather than
 * reading `process.env`, so this module stays dependency-free. */
export function privateHostsAllowed(env: Env): boolean {
  if (privateHostsBlocked(env)) return false;
  return env.LOCAL_SINGLE_USER === '1' || env.STATECRAFT_ALLOW_PRIVATE_HOSTS === 'true';
}

/** The options every git host check uses: private hosts unless the operator
 * blocks them, and SSH addresses in Local mode only. */
export function gitHostOptions(env: Env): SsrfOptions {
  return { allowPrivate: !privateHostsBlocked(env), allowSsh: env.LOCAL_SINGLE_USER === '1' };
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
    | 'blocked_port'
    | 'insecure_http'
    | 'no_path';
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
// any git remote). Same threat as the Trace capture path above, different
// input shape: here we hold a git host in any form `parseGitHost` reads, which
// will become a clone URL handed to a `git` subprocess.
//
// Any port is allowed, and so is http, because self-hosted git servers often
// use both. SSH hosts are allowed only with `allowSsh` (Local mode).
//
// Like its sibling this is a string check and cannot resolve DNS. A hostname
// whose A record points somewhere private still passes here and must be caught
// worker-side, where the resolved address is known. See
// `services/journey-worker/src/repoIngest/git.ts`.
export function checkGitHostForSsrf(rawHost: string, opts: SsrfOptions = {}): SsrfCheck {
  const trimmed = rawHost.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return { ok: false, reason: 'no_host', message: 'No host given.' };
  }
  // Reject anything that smuggles in a path, a query or credentials before we
  // try to parse it as a host. Only an SSH host may name a user.
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)?.[1]?.toLowerCase();
  const rest = scheme ? trimmed.slice(scheme.length + 3) : trimmed;
  if (/[/\\?#\s]/.test(rest) || (scheme !== 'ssh' && rest.includes('@'))) {
    return {
      ok: false,
      reason: 'not_a_url',
      message: 'Enter just the host. For example gitlab.com, git.acme.com:8443 or http://localhost:3000.',
    };
  }
  if (scheme && scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') {
    return { ok: false, reason: 'bad_scheme', message: `Git hosts must use https, http or ssh, not ${scheme}.` };
  }
  const parts = parseGitHost(trimmed);
  if (!parts) {
    return { ok: false, reason: 'not_a_url', message: `"${trimmed}" is not a valid host.` };
  }
  if (parts.transport === 'ssh' && !opts.allowSsh) {
    return {
      ok: false,
      reason: 'bad_scheme',
      message: 'This server cannot use SSH addresses. Use the https address of the repository.',
    };
  }
  const host = parts.hostname;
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

/**
 * May Statecraft send an access token to this git host? Over https, yes. Over
 * http the token can be read on the way, so only to a loopback or private
 * address (`isPrivateHost`).
 *
 * This is a string check, so it can only refuse an http host that is a public
 * IP address, such as `http://203.0.113.5`. A name, such as
 * `http://git.corp:3000`, passes. Only the worker sends a token, and it refuses
 * an http host unless every address the name resolves to is private: for a
 * clone in `services/journey-worker/src/repoIngest/git.ts`, and for every
 * other request in `services/journey-worker/src/gitHostRequests/`.
 */
export function checkGitHostTokenTransport(rawHost: string): SsrfCheck {
  const parts = parseGitHost(rawHost);
  if (!parts || parts.transport !== 'http' || !isIpLiteral(parts.hostname) || isPrivateHost(parts.hostname)) {
    return { ok: true };
  }
  return { ok: false, reason: 'insecure_http', message: insecureHttpTokenMessage(parts.hostname) };
}

/** True for an IPv4 address or a bracketed or bare IPv6 address. */
export function isIpLiteral(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  return parseIpv4(h) !== null || h.includes(':');
}

/** Why a token is not sent to an http host with a public address. */
export function insecureHttpTokenMessage(hostname: string): string {
  return `${hostname} uses http, so Statecraft will not send your access token to it. Use the host's https address.`;
}

/** How git reaches a host. */
export type GitTransport = 'https' | 'http' | 'ssh';

export interface GitHostParts {
  transport: GitTransport;
  /** Lowercased, no trailing dot. IPv6 literals keep their brackets. */
  hostname: string;
  /** Empty for the transport's default port. */
  port: string;
  /** SSH only: the user to sign in as, such as `git`. Empty when none is given. */
  user: string;
}

const DEFAULT_PORT: Record<GitTransport, string> = { https: '443', http: '80', ssh: '22' };

/**
 * Read a git host in any form a person might type or Statecraft might store:
 * `gitlab.com`, `git.corp:8443`, `https://gitlab.com/`, `http://localhost:3000`
 * or `ssh://git@github.com`. Returns null when it cannot be a host at all.
 * Callers still have to run `checkGitHostForSsrf`. This does not authorize.
 */
export function parseGitHost(rawHost: string): GitHostParts | null {
  const stripped = rawHost.trim().replace(/\/+$/, '');
  if (!stripped) return null;
  const m = /^(https?|ssh):\/\//i.exec(stripped);
  const transport = (m ? m[1].toLowerCase() : 'https') as GitTransport;
  const rest = m ? stripped.slice(m[0].length) : stripped;
  let url: URL;
  try {
    url = new URL(`${transport}://${rest}`);
  } catch {
    return null;
  }
  let hostname = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname) return null;
  if (transport === 'ssh') {
    const numeric = sshNumericHost(hostname);
    if (numeric === null) return null;
    if (numeric) hostname = numeric;
  }
  const port = url.port && url.port !== DEFAULT_PORT[transport] ? url.port : '';
  let user = '';
  if (transport === 'ssh' && url.username) {
    try {
      user = decodeURIComponent(url.username);
    } catch {
      return null;
    }
    if (!/^[A-Za-z0-9._-]+$/.test(user)) return null;
  }
  return { transport, hostname, port, user };
}

// `ssh` reads a host made only of numbers the way `inet_aton` does: 1 to 4
// parts, each decimal, octal (a leading 0) or hex (a leading 0x). `new URL`
// keeps such a host as typed for `ssh://`, so `0251.0376.0251.0376` would
// reach the address checks as a name while `ssh` connects to 169.254.169.254.
// Returns the dotted address the host means, `undefined` for a name, and
// `null` for a number that is not a valid address.
function sshNumericHost(h: string): string | null | undefined {
  const parts = h.split('.');
  if (parts.length > 4 || !parts.every((p) => /^(0x[0-9a-f]*|[0-9]+)$/.test(p))) return undefined;
  const nums: number[] = [];
  for (const p of parts) {
    if (p.length > 12) return null;
    if (/^0x[0-9a-f]+$/.test(p)) nums.push(parseInt(p.slice(2), 16));
    else if (/^0[0-7]*$/.test(p)) nums.push(parseInt(p, 8));
    else if (/^[1-9][0-9]*$/.test(p)) nums.push(parseInt(p, 10));
    else return null;
  }
  const last = nums.length - 1;
  if (nums.slice(0, last).some((n) => n > 255)) return null;
  const lastBytes = 4 - last;
  if (nums[last] >= 2 ** (8 * lastBytes)) return null;
  const bytes = nums.slice(0, last);
  for (let i = lastBytes - 1; i >= 0; i--) bytes.push(Math.floor(nums[last] / 2 ** (8 * i)) % 256);
  return bytes.join('.');
}

// Normalize a git host to the canonical form we store and compare on:
//
// - https: `host` or `host:port`, with no scheme and no `:443`
// - http: `http://host` or `http://host:port`
// - ssh: `ssh://user@host` or `ssh://user@host:port`
//
// Lowercased, with no trailing dot or slash. A plain hostname, the only form
// older rows hold, is already canonical. Returns null when the input cannot be
// a host at all.
export function normalizeGitHost(rawHost: string): string | null {
  const p = parseGitHost(rawHost);
  if (!p) return null;
  return p.transport === 'https' ? `${p.hostname}${p.port ? `:${p.port}` : ''}` : gitHostBaseUrl(rawHost);
}

/** The bare hostname of a stored git host, for DNS and address checks. */
export function gitHostName(host: string): string {
  return parseGitHost(host)?.hostname ?? host;
}

/** True when git reaches this stored host over SSH. */
export function isSshGitHost(host: string): boolean {
  return parseGitHost(host)?.transport === 'ssh';
}

/**
 * The URL a stored git host's repositories sit under, with no trailing slash.
 * For example `https://gitlab.com`, `http://localhost:3000` or
 * `ssh://git@github.com`.
 */
export function gitHostBaseUrl(host: string): string {
  const p = parseGitHost(host);
  if (!p) return `https://${host}`;
  const port = p.port ? `:${p.port}` : '';
  const user = p.user ? `${p.user}@` : '';
  return `${p.transport}://${user}${p.hostname}${port}`;
}

/**
 * Turn an SSH address in scp form (`git@host:org/repo.git`) into the
 * equivalent `ssh://` URL. Other input is returned trimmed and unchanged.
 */
export function scpToSshUrl(raw: string): string {
  const m = /^([A-Za-z0-9._-]+)@([^/:\s]+):(?!\/)(\S+)$/.exec(raw.trim());
  return m ? `ssh://${m[1]}@${m[2]}/${m[3]}` : raw.trim();
}

/** A repository address read by `parseRepoAddress`. */
export interface RepoAddress extends GitHostParts {
  /** The host in the stored form `normalizeGitHost` gives. */
  host: string;
  /** The repository path, with no `.git` and no slashes at either end. */
  path: string;
}

export type RepoAddressResult = ({ ok: true } & RepoAddress) | (SsrfCheck & { ok: false });

/**
 * Read a full repository address: `https://host/org/repo`, `http://host:3000/org/repo`,
 * `ssh://git@host/org/repo.git` or `git@host:org/repo.git`. SSH addresses need
 * `allowSsh`. The host goes through `checkGitHostForSsrf`, and the path must be
 * 2 or more segments of letters, digits, `.`, `_` and `-`.
 *
 * The daemon (`daemon/core/src/git_address.rs`) and the local editor server
 * (`scripts/local/lib/gitAddress.mjs`) carry copies of these rules. All 3 run
 * the cases in `daemon/core/src/git_address_cases.json`.
 */
export function parseRepoAddress(raw: string, opts: SsrfOptions = {}): RepoAddressResult {
  const fail = (reason: NonNullable<SsrfCheck['reason']>, message: string): RepoAddressResult => ({
    ok: false,
    reason,
    message,
  });
  let url: URL;
  try {
    url = new URL(scpToSshUrl(raw));
  } catch {
    return fail('not_a_url', 'Give the full address, for example https://github.com/acme/ui.');
  }
  const scheme = url.protocol.replace(/:$/, '');
  if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') {
    return fail('bad_scheme', 'Give an https, http or SSH address, for example https://github.com/acme/ui.');
  }
  if (scheme === 'ssh' && !opts.allowSsh) {
    return fail(
      'bad_scheme',
      'This server cannot use SSH addresses. Give the https address, for example https://github.com/acme/ui.',
    );
  }
  if ((scheme !== 'ssh' && url.username) || url.password || url.search || url.hash) {
    return fail('not_a_url', 'Give a plain address with no sign-in details, for example https://github.com/acme/ui.');
  }
  const rawHost = `${scheme}://${scheme === 'ssh' && url.username ? `${url.username}@` : ''}${url.host}`;
  const guard = checkGitHostForSsrf(rawHost, opts);
  if (!guard.ok) return { ...guard, ok: false };
  const parts = parseGitHost(rawHost);
  const host = normalizeGitHost(rawHost);
  if (!parts || !host) return fail('not_a_url', 'Give the full address, for example https://github.com/acme/ui.');
  const path = repoPathOf(url.pathname);
  if (!path) {
    return fail('no_path', 'The address must include the repository path, for example https://gitlab.com/acme/ui.');
  }
  return { ok: true, ...parts, host, path };
}

// A path of 2 to 20 segments. Each starts and ends with a letter or digit and
// holds only letters, digits, `.`, `_` and `-`, so `..` and shell characters
// cannot get through. The same rule as `parseRepoPath` in `repoPath.ts`, kept
// here so this module stays dependency-free.
function repoPathOf(pathname: string): string | null {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!trimmed || trimmed.length > 512) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2 || segments.length > 20) return null;
  const ok = segments.every((s) => /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(s));
  return ok ? trimmed : null;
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
    const [a, b, c] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // loopback
    if (a === 169 && b === 254) return true; // link-local (incl. metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (incl. Oracle Cloud metadata)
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
// private hosts are allowed. Besides link-local, the metadata addresses are
// Alibaba Cloud's 100.100.100.200, Oracle Cloud's 192.0.0.192, AWS's
// fd00:ec2::254 and Google Cloud's fd20:ce::254.
export function isMetadataHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.metadata.google.internal')) {
    return true;
  }
  const v4 = parseIpv4(h);
  if (v4) return (v4[0] === 169 && v4[1] === 254) || h === '100.100.100.200' || h === '192.0.0.192';
  if (h.includes(':')) {
    const g = parseIpv6(h);
    if (!g) return true; // unparseable: fail closed
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local
    if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true; // AWS IPv6 metadata fd00:ec2::254
    if (g[0] === 0xfd20 && g[1] === 0x00ce) return true; // Google Cloud IPv6 metadata fd20:ce::254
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
