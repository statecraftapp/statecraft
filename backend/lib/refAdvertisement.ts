// The git smart-HTTP ref advertisement, parsed (issue #207).
//
// Deliberately dependency-free: no backend/, no node builtins, and its one import
// (`repoCredential.ts`) is dependency-free too. That matches `repoPath.ts` and
// `ssrfGuard.ts`, so it stays assertable from `scripts/check-repo-guards.ts` and
// importable from anywhere.
//
// Why the git protocol rather than each host's REST API. Listing a repo's branches
// has three requirements at once: it has to work on GitHub, GitLab and
// Gitea/Bitbucket/self-hosted; it has to work for a credential narrow enough to only
// clone; and it has to work with no credential at all, because both import forms
// accept a public repo with nothing connected.
//
// `GET /{repoPath}.git/info/refs?service=git-upload-pack` satisfies all three. It is
// the endpoint `git clone` itself opens with, so anything that can be cloned can be
// listed. A fine-grained GitLab PAT scoped `Code: Download`, the narrowest credential
// we recommend, cannot call `/api/v4` at all, so a REST-backed picker would fail for
// the best-scoped token.
//
// Two protocol versions, and v2 is the one that matters. `fetchRefs` negotiates: v2
// if the host speaks it, the v0 advertisement otherwise. v0 cannot filter, so asking a
// GitLab project for its branches streams one ref per environment and one per merge
// request first, and on a busy project those alone exceed any sane read bound before
// the first `refs/heads/` arrives. v2's `ls-refs` takes `ref-prefix`. See
// `fetchRefs`.
//
// Both wire formats are `gitprotocol-common` pkt-lines: four hex digits of
// length, counting the four themselves and counting bytes (see `pktLength`),
// then that many bytes of payload. `0000` flushes, `0001` delimits.
//
//   001e# service=git-upload-pack\n
//   0000
//   004895dcfa…31 refs/heads/maint\0multi_ack symref=HEAD:refs/heads/main\n
//   003fd049f6…55 refs/heads/master\n
//   003c2cb58b…15 refs/tags/v1.0\n
//   003fa3c2e2…4c refs/tags/v1.0^{}\n
//   0000
//
// On v0 the capabilities appear on the first ref line only, after a NUL; on v2 they
// are a `symref-target:` attribute on the HEAD line. Either way that is the protocol's
// only statement of the default branch, which is why HEAD is asked for at all:
// guessing `main` is wrong on every repo predating it.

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
  /**
   * The remote's HEAD, from the `symref` capability. Null means unknown rather
   * than "main"; a caller that wants a fallback has to choose one deliberately.
   */
  defaultBranch: string | null;
  /**
   * The list was capped, so something the user might want is not in it.
   *
   * Surfaced rather than swallowed: the caller filters client-side, so a ref cut
   * here cannot be reached by typing more of its name, only by typing the whole
   * thing. A picker that shows 400 of 1,200 branches with no notice reads as if
   * the other 800 do not exist.
   */
  truncated: boolean;
}

// How many of each we'll return. A busy monorepo advertises tens of thousands;
// past a few hundred it's a list nobody scrolls.
//
// The two budgets are separate. One shared cap, filled branches-first, meant a repo
// with 500+ branches returned zero tags, measured on `vercel/next.js`, which has
// enough release branches to swallow the whole allowance. That made importing at a tag
// impossible on the large repos where pinning one matters most.
const MAX_BRANCHES = 400;
const MAX_TAGS = 100;

/** Apply the two budgets, and report whether either one truncated. */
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

// -----------------------------------------------------------------------------
// Everything below walks bytes rather than a decoded string, and it has to.
//
// A pkt-line's length header counts bytes. Ref names are UTF-8 and git does not
// require them to be ASCII; gitlab-org/gitlab has branch names that are not. Walking a
// JS string means UTF-16 code units, so the first multi-byte character makes the
// declared length longer than the number of characters it spans, every subsequent
// packet offset is off by the difference, and the walk lands mid-packet and stops.
//
// Measured before this was fixed: that repo's 2.9 MB response parsed 654 KB of it and
// returned 400 branches and zero tags, having died on a branch called
// `.../docs-sast-rules-to-cwe` whose neighbours contained non-ASCII. Nothing errored.
//
// So read `arrayBuffer()`, index bytes, and decode each payload individually.
// -----------------------------------------------------------------------------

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

/** Accept a string for convenience (fixtures, assertions); bytes are the truth. */
function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === 'string' ? new TextEncoder().encode(body) : body;
}

/**
 * Parse a `service=git-upload-pack` advertisement body.
 *
 * Lenient by design: a malformed packet ends the walk and returns what was read
 * so far, rather than throwing. The consumer is a picker, so a partial branch
 * list is more useful than an error, and the field it feeds stays free-typeable
 * either way.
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
    // Flush packet: ends the service header, and ends the advertisement. Here
    // both mean "keep going"; the loop stops when the body runs out.
    if (len === 0) {
      pos += 4;
      continue;
    }
    if (len < 4 || pos + len > body.length) break;
    const payload = decoder.decode(body.subarray(pos + 4, pos + len));
    pos += len;

    // The `# service=git-upload-pack` banner. Not a ref.
    if (payload.startsWith('#')) continue;

    // Capabilities hang off the first ref line after a NUL, and carry the only
    // statement of which branch HEAD points at.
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

    // A peeled tag (`refs/tags/v1.0^{}`) is the commit the annotated tag points
    // at, advertised alongside the tag itself. Keeping it would list every
    // annotated tag twice.
    if (name.endsWith('^{}')) continue;

    if (name.startsWith('refs/heads/')) {
      branches.push({ name: name.slice('refs/heads/'.length), kind: 'branch' });
    } else if (name.startsWith('refs/tags/')) {
      tags.push({ name: name.slice('refs/tags/'.length), kind: 'tag' });
    }
    // Everything else — bare `HEAD`, `refs/merge-requests/*`, `refs/pull/*`,
    // `refs/notes/*` — is deliberately dropped. None of them is a thing you
    // would import from, and GitLab advertises thousands of the first.
  }

  return capped(branches, tags, defaultBranch);
}

// -----------------------------------------------------------------------------
// Fetching it.
//
// Shared by the connect-time credential probe (`gitConnections.probeGitSmartHttp`)
// and the branch pickers (`gitRefs.listGitRefs`), for the same reason
// `buildCloneUrl` and the probe share `userinfoUserFor`: two hand-rolled copies
// of "how do we authenticate to this host?" drift, and the symptom is a 401 on a
// credential we just told the user was verified.
// -----------------------------------------------------------------------------

export type RefFetchError = 'unreachable' | 'unauthorized' | 'not_found' | 'bad_response';

export type RefFetchResult =
  // Bytes rather than a decoded string; see the note above `pktLength`. Handing
  // a caller `res.text()` made a UTF-8 ref name truncate the walk.
  | { ok: true; body: Uint8Array }
  | { ok: false; error: RefFetchError; status?: number };

/**
 * A ref advertisement is text and should be small. This bound exists so a
 * pathological repo cannot make an action hold tens of megabytes.
 *
 * On protocol v0 this bound can cost every branch with no error, which is why
 * `fetchRefs` prefers v2. Refs are advertised in sorted order, and GitLab puts
 * `refs/environments/*` and `refs/merge-requests/*` in that stream: measured on
 * `gitlab-org/gitlab-runner`, the advertisement blows past 1 MB of environment
 * refs before reaching the first `refs/heads/`. Truncating there parses cleanly
 * to zero branches, reporting a busy project as an empty one.
 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * The `fetch` a request uses. Backend passes the global one for a request with
 * no token. The worker passes one that checks the host's addresses first
 * (`services/journey-worker/src/gitHostRequests/guardedFetch.ts`).
 */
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
  // A private repo reached without a usable credential 404s on GitHub and 401s
  // on GitLab, which is indistinguishable from a genuinely missing repo, and
  // deliberately so on GitHub's side. Both map to something the caller can
  // phrase without claiming to know which.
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
 *
 * `credential` may be null: a public repo on any host answers this anonymously, which
 * lets the branch picker work before the GitHub App is installed or a host connected.
 *
 * `protocolV2` asks the server whether it speaks v2 rather than assuming; see
 * `fetchRefs`. Leave it off to get the plain v0 advertisement, which is what the
 * connect-time credential probe wants: it reads only the status code, so negotiating a
 * protocol would produce an answer it discards.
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

// -----------------------------------------------------------------------------
// Protocol v2, and why the extra round trip is worth it.
//
// Under v2 the same GET returns capabilities and no refs; the refs move to an
// `ls-refs` command POSTed to `<repo>.git/git-upload-pack`. That reads like a
// reason to avoid v2, and the first version of this file did avoid it.
//
// It is in fact the reason to prefer it, because `ls-refs` takes `ref-prefix`
// arguments. v0 has no filter at all: the server streams every ref it has and
// the client sorts it out, so asking a GitLab project for its branches means
// being sent one ref per environment and one per merge request first. v2 asks
// for `refs/heads/` and `refs/tags/` and is sent exactly those.
//
// The negotiation is one GET with the header. A v2 server answers "version 2"
// and gets a filtered POST; anything else has already handed us the v0
// advertisement in that same response, and we parse it. No wasted round trip on
// either path.
// -----------------------------------------------------------------------------

/** Encode one pkt-line. Length counts its own four hex digits. */
function pkt(payload: string): string {
  return (payload.length + 4).toString(16).padStart(4, '0') + payload;
}

const FLUSH_PKT = '0000';
const DELIM_PKT = '0001';

/** Does this GET response say the server speaks v2? */
export function speaksV2(input: string | Uint8Array): boolean {
  // The head of a v2 response is pure ASCII, so decoding a prefix is safe here
  // in a way that decoding the whole body would not be.
  const body = typeof input === 'string' ? input : decoder.decode(toBytes(input).subarray(0, 256));
  // `version 2` arrives as its own pkt-line before the capability list, and
  // GitHub/GitLab both still emit the `# service=` banner and a flush ahead of
  // it, so the real head of a v2 response is
  // `001e# service=git-upload-pack\n0000000eversion 2\n`. Hence looking at the
  // head of the body rather than at byte 4.
  //
  // The pkt length is four hex digits rather than four decimal ones. Matching
  // `\d{4}` here failed on `000e` and sent every host down the v0 path. That is
  // the fallback, so it looked like it worked and simply returned no branches.
  return /(?:^|\n|[0-9a-f]{4})version 2\n/.test(body.slice(0, 256));
}

/**
 * Parse an `ls-refs` response.
 *
 * Wire shape is `<obj-id> <refname>[ symref-target:<ref>][ peeled:<obj-id>]`,
 * one pkt-line each, terminated by a flush — flatter than the v0 advertisement,
 * with no capability line and no NUL.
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

    // HEAD is requested purely for its `symref-target`, which is the only
    // statement of the default branch either protocol version makes.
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

/**
 * List a repo's branches and tags, over whichever protocol version the host
 * speaks. This is what the pickers call.
 */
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
    // v0: the GET we just made is the advertisement, so there is nothing more to ask
    // for, including the filter we would have liked. This path can still be truncated
    // on a repo with a very large number of non-branch refs.
    return { ok: true, advertisement: parseRefAdvertisement(probe.body) };
  }

  const request =
    pkt('command=ls-refs\n') +
    pkt('agent=git/2.40.0\n') +
    DELIM_PKT +
    pkt('symrefs\n') +
    // HEAD is asked for because it carries the symref that names the default
    // branch, and nothing else does.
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
