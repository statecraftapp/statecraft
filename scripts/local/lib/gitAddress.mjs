// Git address rules for the local editor server.
//
// A copy of the rules in `backend/lib/ssrfGuard.ts`, in plain JavaScript,
// because this server runs under plain Node and cannot import TypeScript. The
// daemon has a third copy (`daemon/core/src/git_address.rs`). All 3 run the
// cases in `daemon/core/src/git_address_cases.json`, so change a rule in all 3
// places and add a case there.
//
// Private and loopback hosts are allowed unless the operator sets
// `STATECRAFT_BLOCK_PRIVATE_HOSTS=true`. Cloud metadata and link-local
// addresses are always refused. SSH addresses are allowed in Local mode only.

/** The options a git host check uses in this deployment. */
export function gitHostOptions(env = process.env) {
  return { allowPrivate: env.STATECRAFT_BLOCK_PRIVATE_HOSTS !== 'true', allowSsh: env.LOCAL_SINGLE_USER === '1' };
}

const DEFAULT_PORT = { https: '443', http: '80', ssh: '22' };

/**
 * Read a git host such as `gitlab.com`, `git.corp:8443`, `http://localhost:3000`
 * or `ssh://git@github.com`. Returns `{ transport, hostname, port, user }`, or
 * null when it cannot be a host.
 */
export function parseGitHost(rawHost) {
  const stripped = rawHost.trim().replace(/\/+$/, '');
  if (!stripped) return null;
  const m = /^(https?|ssh):\/\//i.exec(stripped);
  const transport = m ? m[1].toLowerCase() : 'https';
  const rest = m ? stripped.slice(m[0].length) : stripped;
  let url;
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
// keeps such a host as typed for `ssh://`. Returns the dotted address the
// host means, `undefined` for a name, and `null` for a number that is not a
// valid address.
function sshNumericHost(h) {
  const parts = h.split('.');
  if (parts.length > 4 || !parts.every((p) => /^(0x[0-9a-f]*|[0-9]+)$/.test(p))) return undefined;
  const nums = [];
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

/** The URL a git host's repositories sit under, such as `https://gitlab.com`. */
export function gitHostBaseUrl(host) {
  const p = parseGitHost(host);
  if (!p) return `https://${host}`;
  const port = p.port ? `:${p.port}` : '';
  const user = p.user ? `${p.user}@` : '';
  return `${p.transport}://${user}${p.hostname}${port}`;
}

/** The stored form of a git host: `host[:port]` for https, a URL for http and SSH. */
export function normalizeGitHost(rawHost) {
  const p = parseGitHost(rawHost);
  if (!p) return null;
  return p.transport === 'https' ? `${p.hostname}${p.port ? `:${p.port}` : ''}` : gitHostBaseUrl(rawHost);
}

/** True for private hosts, unless allowed, and for metadata hosts always. */
export function isBlockedHost(host, opts = {}) {
  return opts.allowPrivate ? isMetadataHost(host) : isPrivateHost(host);
}

/** Check a git host. Returns `{ ok, reason?, message? }`. */
export function checkGitHostForSsrf(rawHost, opts = {}) {
  const trimmed = rawHost.trim().replace(/\/+$/, '');
  if (!trimmed) return { ok: false, reason: 'no_host', message: 'No host given.' };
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
  if (!parts) return { ok: false, reason: 'not_a_url', message: `"${trimmed}" is not a valid host.` };
  if (parts.transport === 'ssh' && !opts.allowSsh) {
    return {
      ok: false,
      reason: 'bad_scheme',
      message: 'This server cannot use SSH addresses. Use the https address of the repository.',
    };
  }
  if (isBlockedHost(parts.hostname, opts)) {
    return {
      ok: false,
      reason: 'private_host',
      message: opts.allowPrivate
        ? `Statecraft cannot reach ${parts.hostname}. Cloud metadata and link-local addresses are always blocked.`
        : `Statecraft cannot reach ${parts.hostname}, because this server does not allow private or internal addresses.`,
    };
  }
  return { ok: true };
}

/** Turn `git@host:org/repo.git` into `ssh://git@host/org/repo.git`. */
export function scpToSshUrl(raw) {
  const m = /^([A-Za-z0-9._-]+)@([^/:\s]+):(?!\/)(\S+)$/.exec(raw.trim());
  return m ? `ssh://${m[1]}@${m[2]}/${m[3]}` : raw.trim();
}

const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

function repoPathOf(pathname) {
  const trimmed = pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!trimmed || trimmed.length > 512) return null;
  const segments = trimmed.split('/');
  if (segments.length < 2 || segments.length > 20) return null;
  return segments.every((s) => SEGMENT.test(s)) ? trimmed : null;
}

/**
 * Read a full repository address (https, http, `ssh://` or `git@host:org/repo`).
 * Returns `{ ok: true, transport, hostname, port, user, host, path }`, or
 * `{ ok: false, reason, message }`.
 */
export function parseRepoAddress(raw, opts = {}) {
  const fail = (reason, message) => ({ ok: false, reason, message });
  let url;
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
  if (!guard.ok) return guard;
  const parts = parseGitHost(rawHost);
  const host = normalizeGitHost(rawHost);
  if (!parts || !host) return fail('not_a_url', 'Give the full address, for example https://github.com/acme/ui.');
  const path = repoPathOf(url.pathname);
  if (!path) {
    return fail('no_path', 'The address must include the repository path, for example https://gitlab.com/acme/ui.');
  }
  return { ok: true, ...parts, host, path };
}

function parseIpv4(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return parts.some((n) => n > 255) ? null : parts;
}

function parseIpv6(h) {
  let s = h;
  const tail = /(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail) {
    const v4 = parseIpv4(tail[2]);
    if (!v4) return null;
    s = `${tail[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseChunk = (chunk) => {
    if (chunk === '') return [];
    const out = [];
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
  return [...head, ...new Array(fill).fill(0), ...back];
}

/** True for loopback, private, link-local and metadata hosts, as names or addresses. */
export function isPrivateHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '169.254.169.254' || h === 'metadata.google.internal' || h === 'metadata') return true;
  const v4 = parseIpv4(h);
  if (v4) {
    const [a, b, c] = v4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    );
  }
  if (h.includes(':')) {
    const g = parseIpv6(h);
    if (!g) return true;
    if (g.slice(0, 7).every((x) => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    const embeddedV4 = () => `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0) {
      if (g[5] === 0xffff || g[5] === 0) return isPrivateHost(embeddedV4());
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) return isPrivateHost(embeddedV4());
    return false;
  }
  return false;
}

/** True for cloud metadata and link-local hosts. These are refused on every path. */
export function isMetadataHost(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'metadata.google.internal' || h === 'metadata' || h.endsWith('.metadata.google.internal')) return true;
  const v4 = parseIpv4(h);
  if (v4) return (v4[0] === 169 && v4[1] === 254) || h === '100.100.100.200' || h === '192.0.0.192';
  if (h.includes(':')) {
    const g = parseIpv6(h);
    if (!g) return true;
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    if (g[0] === 0xfd00 && g[1] === 0x0ec2) return true;
    if (g[0] === 0xfd20 && g[1] === 0x00ce) return true;
    const embeddedV4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0xffff || g[5] === 0)) {
      return isMetadataHost(embeddedV4);
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b) return isMetadataHost(embeddedV4);
  }
  return false;
}
