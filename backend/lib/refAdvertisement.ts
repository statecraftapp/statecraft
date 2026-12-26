// Dependency-free git smart-HTTP ref advertisement parser and fetcher
// (kept free of backend/ and Node builtins so guard scripts can import it directly).
//
// Uses `GET /{repoPath}.git/info/refs?service=git-upload-pack` rather than host REST APIs
// so branch listing works across GitHub, GitLab, and self-hosted hosts, anonymously on
// public repos, and with clone-only credentials (e.g. GitLab `Code: Download` PATs).
// Negotiates git protocol v2 (`ls-refs` with `ref-prefix` filtering) and falls back to v0.
// Both wire formats use 4-hex-digit byte-length pkt-lines (`0000` flush, `0001` delim);
// HEAD's symref capability/attribute is the only reliable source of the default branch.

import { userinfoUserFor, type CredentialScheme } from './repoCredential';
import { gitHostBaseUrl } from './ssrfGuard';

export interface AdvertisedRef {
  /** Short name (`main`, `v1.2.0`) with the `refs/heads/` prefix stripped. */
  name: string;
  kind: 'branch' | 'tag';
}

export interface RefAdvertisement {
  /** Branches first, then tags; each in advertisement order. */
  refs: AdvertisedRef[];
  /** Remote HEAD from the `symref` capability, or null if unknown. */
  defaultBranch: string | null;
  /** True when branches or tags exceeded the cap, so the picker can warn about client-side filtering. */
  truncated: boolean;
}

// Separate caps so repos with hundreds of branches still return tags.
const MAX_BRANCHES = 400;
const MAX_TAGS = 100;

function capped(
  branches: AdvertisedRef[],
  tags: AdvertisedRef[],
  defaultBranch: string | null,
): RefAdvertisement {
  return {
    refs: [...branches.slice(0, MAX_BRANCHES), ...tags.slice(0, MAX_TAGS)],
    defaultBranch,
    truncated: branches.length > MAX_BRANCHES || tags.length > MAX_TAGS,
  };
}

// Walk raw UTF-8 bytes (`Uint8Array`) rather than decoded JS strings: pkt-line length
// headers count bytes, so multi-byte UTF-8 ref names desync UTF-16 string offsets.
// Decode each packet payload individually after slicing by byte offset.

const decoder = new TextDecoder();

/** Read the 4-hex-digit pkt-line length. Returns -1 on anything malformed. */
function pktLength(body: Uint8Array, at: number): number {
  if (at + 4 > body.length) return -1;
  let value = 0;
  for (let i = at; i < at + 4; i++) {
    const c = body[i];
    let digit: number;
    if (c >= 0x30 && c <= 0x39) digit = c - 0x30; // 0-9
    else if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10; // a-f
    else if (c >= 0x41 && c <= 0x46) digit = c - 0x41 + 10; // A-F
    else return -1;
    value = value * 16 + digit;
  }
  return value;
}

function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === 'string' ? new TextEncoder().encode(body) : body;
}

/**
 * Parse a `service=git-upload-pack` advertisement body.
 * Stops and returns refs read so far on a malformed packet instead of throwing.
 */
export function parseRefAdvertisement(input: string | Uint8Array): RefAdvertisement {
  const body = toBytes(input);
  const branches: AdvertisedRef[] = [];
  const tags: AdvertisedRef[] = [];
  let defaultBranch: string | null = null;
  let seenCapabilities = false;
  let pos = 0;

  while (pos < body.length) {
    const len = pktLength(body, pos);
    if (len === -1) break;
    // Flush packet (ends service header or advertisement); keep reading until EOF.
    if (len === 0) {
      pos += 4;
      continue;
    }
    if (len < 4 || pos + len > body.length) break;
    const payload = decoder.decode(body.subarray(pos + 4, pos + len));
    pos += len;

    // Skip the `# service=git-upload-pack` banner.
    if (payload.startsWith('#')) continue;

    // First ref line carries capabilities after a NUL byte, including HEAD's symref.
    const nul = payload.indexOf('\0');
    const refPart = nul === -1 ? payload : payload.slice(0, nul);
    if (nul !== -1 && !seenCapabilities) {
      seenCapabilities = true;
      const symref = /(?:^|[ \t])symref=HEAD:refs\/heads\/([^ \t\n\0]+)/.exec(
        payload.slice(nul + 1),
      );
      if (symref) defaultBranch = symref[1];
    }

    const line = refPart.replace(/\n$/, '');
    const sp = line.indexOf(' ');
    if (sp === -1) continue;
    const name = line.slice(sp + 1).trim();
    if (!name) continue;

    // Skip peeled tag entries (`refs/tags/v1.0^{}`) to avoid listing annotated tags twice.
    if (name.endsWith('^{}')) continue;

    if (name.startsWith('refs/heads/')) {
      branches.push({ name: name.slice('refs/heads/'.length), kind: 'branch' });
    } else if (name.startsWith('refs/tags/')) {
      tags.push({ name: name.slice('refs/tags/'.length), kind: 'tag' });
    }
    // Drop non-branch/tag refs (bare HEAD, refs/merge-requests/*, refs/pull/*, refs/notes/*).
  }

  return capped(branches, tags, defaultBranch);
}

// Shared by `gitConnections.probeGitSmartHttp` and `gitRefs.listGitRefs` so both
// use the same host authentication logic.

export type RefFetchError = 'unreachable' | 'unauthorized' | 'not_found' | 'bad_response';

export type RefFetchResult =
  // Raw bytes; pkt-line lengths are byte offsets (see pktLength).
  | { ok: true; body: Uint8Array }
  | { ok: false; error: RefFetchError; status?: number };

/**
 * Upper bound on ref advertisement response size. On protocol v0, busy repos with
 * many non-branch refs (`refs/environments/*`, `refs/merge-requests/*`) can hit this
 * cap before `refs/heads/` arrives, which is why `fetchRefs` prefers v2 `ls-refs`.
 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Fetch implementation (global fetch in backend, SSRF-guarded fetch in worker). */
export type FetchLike = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<Response>;

const globalFetch: FetchLike = (url, init) => fetch(url, init);

export interface RefFetchCredential {
  accessToken: string;
  scheme: CredentialScheme;
  username?: string;
}

function authHeaders(credential?: RefFetchCredential | null): Record<string, string> {
  const headers: Record<string, string> = { 'user-agent': 'git/2.40.0' };
  if (credential) {
    const user = userinfoUserFor(credential.scheme, credential.username);
    headers.authorization = `Basic ${btoa(`${user}:${credential.accessToken}`)}`;
  }
  return headers;
}

function classify(status: number): RefFetchError {
  // Unauthenticated private repos return 404 on GitHub and 401 on GitLab.
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  return 'bad_response';
}

async function readCapped(res: Response): Promise<Uint8Array | null> {
  try {
    const body = new Uint8Array(await res.arrayBuffer());
    return body.length > MAX_BODY_BYTES ? body.subarray(0, MAX_BODY_BYTES) : body;
  } catch {
    return null;
  }
}

/**
 * GET the smart-HTTP ref advertisement for a repo.
 * `credential` may be null for public repos. Set `protocolV2` to negotiate v2
 * (leave unset for status-only credential probes).
 */
export async function fetchRefAdvertisement(
  args: {
    host: string;
    repoPath: string;
    credential?: RefFetchCredential | null;
    protocolV2?: boolean;
  },
  fetchImpl: FetchLike = globalFetch,
): Promise<RefFetchResult> {
  const headers = authHeaders(args.credential);
  if (args.protocolV2) headers['git-protocol'] = 'version=2';

  let res: Response;
  try {
    res = await fetchImpl(
      `${gitHostBaseUrl(args.host)}/${args.repoPath}.git/info/refs?service=git-upload-pack`,
      { headers },
    );
  } catch {
    return { ok: false, error: 'unreachable' };
  }
  if (!res.ok) return { ok: false, error: classify(res.status), status: res.status };

  const body = await readCapped(res);
  if (body === null) return { ok: false, error: 'bad_response' };
  return { ok: true, body };
}

// Protocol v2: the initial GET with `git-protocol: version=2` returns capabilities
// (or a full v0 advertisement if the server does not speak v2). When v2 is supported,
// a follow-up `ls-refs` POST filters by `ref-prefix` (`refs/heads/`, `refs/tags/`),
// avoiding streaming thousands of environment/MR refs on busy hosts.

/** Encode one pkt-line. Length counts its own four hex digits. */
function pkt(payload: string): string {
  return (payload.length + 4).toString(16).padStart(4, '0') + payload;
}

const FLUSH_PKT = '0000';
const DELIM_PKT = '0001';

/** Does this GET response say the server speaks v2? */
export function speaksV2(input: string | Uint8Array): boolean {
  // The v2 header is ASCII, so decoding the first 256 bytes is safe.
  const body = typeof input === 'string' ? input : decoder.decode(toBytes(input).subarray(0, 256));
  // `version 2\n` follows an optional `# service=` banner and flush pkt
  // (e.g. `001e# service=git-upload-pack\n0000000eversion 2\n`); pkt-line lengths
  // are 4 hex digits (`[0-9a-f]{4}`), not decimal.
  return /(?:^|\n|[0-9a-f]{4})version 2\n/.test(body.slice(0, 256));
}

/**
 * Parse a protocol v2 `ls-refs` response:
 * `<obj-id> <refname>[ symref-target:<ref>][ peeled:<obj-id>]` pkt-lines, flush-terminated.
 */
export function parseLsRefs(input: string | Uint8Array): RefAdvertisement {
  const body = toBytes(input);
  const branches: AdvertisedRef[] = [];
  const tags: AdvertisedRef[] = [];
  let defaultBranch: string | null = null;
  let pos = 0;

  while (pos < body.length) {
    const len = pktLength(body, pos);
    if (len === -1) break;
    if (len === 0 || len === 1) {
      pos += 4;
      continue;
    }
    if (len < 4 || pos + len > body.length) break;
    const payload = decoder.decode(body.subarray(pos + 4, pos + len)).replace(/\n$/, '');
    pos += len;

    const parts = payload.split(' ');
    if (parts.length < 2) continue;
    const name = parts[1];

    // HEAD is only used for its symref-target (the default branch).
    const symref = parts.slice(2).find((p) => p.startsWith('symref-target:'));
    if (name === 'HEAD') {
      const target = symref?.slice('symref-target:'.length);
      if (target?.startsWith('refs/heads/')) defaultBranch = target.slice('refs/heads/'.length);
      continue;
    }

    if (name.endsWith('^{}')) continue;
    if (name.startsWith('refs/heads/')) {
      branches.push({ name: name.slice('refs/heads/'.length), kind: 'branch' });
    } else if (name.startsWith('refs/tags/')) {
      tags.push({ name: name.slice('refs/tags/'.length), kind: 'tag' });
    }
  }

  return capped(branches, tags, defaultBranch);
}

export type RefsResult =
  | { ok: true; advertisement: RefAdvertisement }
  | { ok: false; error: RefFetchError; status?: number };

/** List a repo's branches and tags using protocol v2 if supported, else v0. */
export async function fetchRefs(
  args: {
    host: string;
    repoPath: string;
    credential?: RefFetchCredential | null;
  },
  fetchImpl: FetchLike = globalFetch,
): Promise<RefsResult> {
  const probe = await fetchRefAdvertisement({ ...args, protocolV2: true }, fetchImpl);
  if (!probe.ok) return probe;

  if (!speaksV2(probe.body)) {
    // v0 fallback: the probe body is already the full advertisement.
    return { ok: true, advertisement: parseRefAdvertisement(probe.body) };
  }

  const request =
    pkt('command=ls-refs\n') +
    pkt('agent=git/2.40.0\n') +
    DELIM_PKT +
    pkt('symrefs\n') +
    // Include HEAD for its default-branch symref.
    pkt('ref-prefix HEAD\n') +
    pkt('ref-prefix refs/heads/\n') +
    pkt('ref-prefix refs/tags/\n') +
    FLUSH_PKT;

  let res: Response;
  try {
    res = await fetchImpl(`${gitHostBaseUrl(args.host)}/${args.repoPath}.git/git-upload-pack`, {
      method: 'POST',
      headers: {
        ...authHeaders(args.credential),
        'git-protocol': 'version=2',
        'content-type': 'application/x-git-upload-pack-request',
      },
      body: request,
    });
  } catch {
    return { ok: false, error: 'unreachable' };
  }
  if (!res.ok) return { ok: false, error: classify(res.status), status: res.status };

  const body = await readCapped(res);
  if (body === null) return { ok: false, error: 'bad_response' };
  return { ok: true, advertisement: parseLsRefs(body) };
}
