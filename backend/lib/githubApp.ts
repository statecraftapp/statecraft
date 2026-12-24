import { throwAppError } from './appErrors';
import { githubApiUrl } from './providerUrls';

// GitHub App primitives: pure runtime helpers, no Backend DB access.
//
// The App is registered separately from the OAuth App used for sign-in
// (`backend/auth.ts`). Workers and the editor use installation tokens minted
// from this App's private key to clone repos and read PR metadata; sign-in
// stays on the OAuth path because installation tokens cannot identify a user.
//
// Env vars (set with `npx backend env set`):
//   GITHUB_APP_ID            — numeric ID from the App's settings page
//   GITHUB_APP_PRIVATE_KEY   — PEM contents (PKCS8 or RSA, multi-line OK)
//   GITHUB_APP_WEBHOOK_SECRET — random hex, must match the App's webhook secret
//   GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET / GITHUB_APP_SLUG —
//     used by the install/manage-repos flow in backend/githubApp.ts and the
//     frontend, not by this file.

const APP_ID_ENV = 'GITHUB_APP_ID';
const PRIVATE_KEY_ENV = 'GITHUB_APP_PRIVATE_KEY';
const WEBHOOK_SECRET_ENV = 'GITHUB_APP_WEBHOOK_SECRET';

// Symmetric key used to encrypt cached installation tokens at-rest. 32 raw
// bytes, base64-encoded. It is the same env var the prior OAuth-token path
// used, so existing deployments do not need a key migration.
const SYMMETRIC_KEY_ENV = 'JOURNEY_GH_TOKEN_KEY';

const GITHUB_API_VERSION = '2022-11-28';
const USER_AGENT = 'statecraft-app/1.0';

export interface InstallationRepoEntry {
  repoId: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  pushedAt?: string;
  language?: string;
}

export interface MintedInstallationToken {
  token: string;
  expiresAt: number; // ms epoch
}

// GitHub-side permission map for the mint request. Values are 'read' | 'write'
// | 'admin'; keys are permission names ('contents', 'pull_requests', 'issues',
// 'metadata', …). Kept as a loose record so callers stay declarative.
export type GithubTokenPermissions = Record<string, string>;

export interface MintInstallationTokenOptions {
  // Scope the token to exactly these repo IDs (least-privilege). Omit for an
  // install-wide token (only the repo-picker list call needs that).
  repositoryIds?: number[];
  // Restrict the token to a subset of the installation's granted permissions.
  permissions?: GithubTokenPermissions;
}

// Thrown when GitHub refuses the mint because the requested repositories or
// permissions are not granted to the installation (403/422), such as an export
// asking for contents:write before the App was escalated. Distinct from a
// transient GitHub outage so callers can route it to the "re-consent on GitHub"
// flow instead of a generic worker error. See issue #210 Finding 4.
export class GithubTokenScopeError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GithubTokenScopeError';
  }
}

// Cache the imported CryptoKey at module scope. The PKCS8 import is the slow
// part of JWT signing, and we sign repeatedly across the deployment's lifetime.
let cachedPrivateKey: Promise<CryptoKey> | null = null;
function getAppPrivateKey(): Promise<CryptoKey> {
  if (cachedPrivateKey) return cachedPrivateKey;
  cachedPrivateKey = (async () => {
    const pem = process.env[PRIVATE_KEY_ENV];
    if (!pem) {
      throwAppError('PRECONDITION', {
        hint: 'github-app-private-key-missing',
        message: `Missing required env var: ${PRIVATE_KEY_ENV}.`,
      });
    }
    const der = pemToPkcs8Der(pem);
    try {
      return await crypto.subtle.importKey(
        'pkcs8',
        der,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    } catch (err) {
      throwAppError('PRECONDITION', {
        hint: 'github-app-private-key-invalid',
        message: `${PRIVATE_KEY_ENV} could not be parsed as an RSA private key. (${(err as Error).message})`,
      });
    }
  })();
  return cachedPrivateKey;
}

// Accepts either format GitHub might hand the user:
//   -----BEGIN PRIVATE KEY-----      (PKCS8, used as-is)
//   -----BEGIN RSA PRIVATE KEY-----  (PKCS1, wrapped on the fly)
// Web Crypto only accepts PKCS8, so PKCS1 gets the standard PrivateKeyInfo
// envelope (INTEGER 0 || rsaEncryption AlgorithmIdentifier || OCTET STRING
// wrapping the body). Saves the user an openssl conversion step.
function pemToPkcs8Der(pem: string): ArrayBuffer {
  const isPkcs1 = /-----BEGIN RSA PRIVATE KEY-----/.test(pem);
  const isPkcs8 = /-----BEGIN PRIVATE KEY-----/.test(pem);
  if (!isPkcs1 && !isPkcs8) {
    throwAppError('PRECONDITION', {
      hint: 'github-app-private-key-not-pem',
      message: `${PRIVATE_KEY_ENV} doesn't look like a PEM private key.`,
    });
  }
  const body = pem
    // A key pasted into a one-line setting often has literal "\n" sequences.
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  if (!body) {
    throwAppError('PRECONDITION', {
      hint: 'github-app-private-key-empty',
      message: `${PRIVATE_KEY_ENV} is empty after stripping PEM headers.`,
    });
  }
  const decoded = base64Decode(body);
  const der = isPkcs1 ? wrapPkcs1AsPkcs8(decoded) : decoded;
  return toArrayBuffer(der);
}

// Wrap an RSA PKCS1 body in the PKCS8 PrivateKeyInfo envelope:
//   SEQUENCE {
//     INTEGER 0,                                  -- version
//     SEQUENCE {                                  -- algorithmIdentifier
//       OBJECT IDENTIFIER 1.2.840.113549.1.1.1,   -- rsaEncryption
//       NULL
//     },
//     OCTET STRING { <pkcs1 body> }               -- privateKey
//   }
function wrapPkcs1AsPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const versionAndAlg = new Uint8Array([
    0x02, 0x01, 0x00, // INTEGER 0
    0x30, 0x0d, // SEQUENCE, length 13
    0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, // OID rsaEncryption
    0x05, 0x00, // NULL
  ]);
  const octetHeader = asn1Header(0x04, pkcs1Der.byteLength);
  const innerLen = versionAndAlg.byteLength + octetHeader.byteLength + pkcs1Der.byteLength;
  const seqHeader = asn1Header(0x30, innerLen);
  const out = new Uint8Array(seqHeader.byteLength + innerLen);
  let offset = 0;
  out.set(seqHeader, offset);
  offset += seqHeader.byteLength;
  out.set(versionAndAlg, offset);
  offset += versionAndAlg.byteLength;
  out.set(octetHeader, offset);
  offset += octetHeader.byteLength;
  out.set(pkcs1Der, offset);
  return out;
}

// ASN.1 DER tag-length-only header. Length uses short form when <128, else
// long form `0x80 | nBytes` followed by big-endian length bytes.
function asn1Header(tag: number, length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([tag, length]);
  if (length < 0x100) return new Uint8Array([tag, 0x81, length]);
  if (length < 0x10000) return new Uint8Array([tag, 0x82, (length >> 8) & 0xff, length & 0xff]);
  if (length < 0x1000000) {
    return new Uint8Array([
      tag,
      0x83,
      (length >> 16) & 0xff,
      (length >> 8) & 0xff,
      length & 0xff,
    ]);
  }
  throwAppError('INTERNAL', { message: 'asn1Header: length too large' });
}

// Copy a Uint8Array's contents into a fresh, plain ArrayBuffer. crypto.subtle's
// typings want `BufferSource` constrained to `ArrayBuffer`-backed views;
// `Uint8Array<ArrayBufferLike>` (post-ES2024 default) does not fit because the
// underlying buffer could in principle be a SharedArrayBuffer.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  return ab;
}

// AES-256-GCM symmetric encryption for cached installation tokens.
// Output: iv (12) || ciphertext+authTag, base64-encoded. Decryption splits.
// Key lives in `JOURNEY_GH_TOKEN_KEY` (32 raw bytes, base64-encoded; generate
// with `openssl rand -base64 32`).

let cachedSymmetricKey: Promise<CryptoKey> | null = null;
function getSymmetricKey(): Promise<CryptoKey> {
  if (cachedSymmetricKey) return cachedSymmetricKey;
  cachedSymmetricKey = (async () => {
    const raw = process.env[SYMMETRIC_KEY_ENV];
    if (!raw) {
      throwAppError('PRECONDITION', {
        hint: 'github-app-symmetric-key-missing',
        message: `Missing required env var: ${SYMMETRIC_KEY_ENV}.`,
      });
    }
    let bytes: Uint8Array;
    try {
      bytes = base64Decode(raw.trim());
    } catch {
      throwAppError('PRECONDITION', {
        hint: 'github-app-symmetric-key-invalid',
        message: `${SYMMETRIC_KEY_ENV} must be a base64-encoded 32-byte key.`,
      });
    }
    if (bytes.byteLength !== 32) {
      throwAppError('PRECONDITION', {
        hint: 'github-app-symmetric-key-bad-length',
        message: `${SYMMETRIC_KEY_ENV} must decode to exactly 32 bytes (got ${bytes.byteLength}).`,
      });
    }
    return crypto.subtle.importKey('raw', toArrayBuffer(bytes), { name: 'AES-GCM' }, false, [
      'encrypt',
      'decrypt',
    ]);
  })();
  return cachedSymmetricKey;
}

export async function encryptToken(plaintext: string): Promise<string> {
  const key = await getSymmetricKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const enc = new TextEncoder().encode(plaintext);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, toArrayBuffer(enc)),
  );
  const out = new Uint8Array(iv.byteLength + ct.byteLength);
  out.set(iv, 0);
  out.set(ct, iv.byteLength);
  return base64Encode(out);
}

export async function decryptToken(cipher: string): Promise<string> {
  const key = await getSymmetricKey();
  const raw = base64Decode(cipher);
  if (raw.byteLength < 12 + 16) {
    throwAppError('INTERNAL', { message: 'githubApp: ciphertext too short' });
  }
  const iv = raw.subarray(0, 12);
  const ct = raw.subarray(12);
  const pt = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(iv) }, key, toArrayBuffer(ct)),
  );
  return new TextDecoder().decode(pt);
}

function base64Encode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64Decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(value)));
}

// Signs an RS256 JWT as the GitHub App. Used as a Bearer token to mint
// installation access tokens (`POST /app/installations/{id}/access_tokens`)
// and to call other app-scoped endpoints. GitHub recommends iat backdated
// by 60s for clock skew and exp no more than 10 minutes out.
export async function signAppJwt(): Promise<string> {
  const appId = process.env[APP_ID_ENV];
  if (!appId) {
    throwAppError('PRECONDITION', {
      hint: 'github-app-id-missing',
      message: `Missing required env var: ${APP_ID_ENV}.`,
    });
  }
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat: now - 60, exp: now + 9 * 60, iss: appId };
  const message = `${base64UrlEncodeJson(header)}.${base64UrlEncodeJson(payload)}`;
  const key = await getAppPrivateKey();
  const sigBuf = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    new TextEncoder().encode(message),
  );
  return `${message}.${base64UrlEncode(new Uint8Array(sigBuf))}`;
}

// Mints a short-lived installation access token. By default the token is
// scoped to whichever repositories the installation has access to with the
// App's full granted permissions. Pass `repositoryIds` and/or `permissions`
// (issue #210 Finding 4) to mint a least-privilege token: `repository_ids`
// narrows the token to specific repos, `permissions` narrows it to a subset of
// the installation's granted permissions.
//
// A 403/422 here means the installation lacks a requested repo or permission,
// such as write before the App was escalated. We surface that as a typed
// GithubTokenScopeError so the caller can degrade to the reconnect flow rather
// than a generic worker crash.
//
// Caching belongs to the caller (backend/githubApp.ts wraps this with a
// Backend-table cache). This function always mints fresh.
export async function mintInstallationToken(
  installationId: number,
  options?: MintInstallationTokenOptions,
): Promise<MintedInstallationToken> {
  const jwt = await signAppJwt();
  const body: Record<string, unknown> = {};
  if (options?.repositoryIds && options.repositoryIds.length > 0) {
    body.repository_ids = options.repositoryIds;
  }
  if (options?.permissions && Object.keys(options.permissions).length > 0) {
    body.permissions = options.permissions;
  }
  const hasBody = Object.keys(body).length > 0;
  const res = await fetch(
    `${githubApiUrl()}/app/installations/${installationId}/access_tokens`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': USER_AGENT,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      body: hasBody ? JSON.stringify(body) : undefined,
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    // 403/422 = the requested repos/permissions exceed what the install
    // granted. The user can act on it by re-consenting; it is not transient.
    if (res.status === 403 || res.status === 422) {
      throw new GithubTokenScopeError(
        `GitHub refused to mint a scoped install token (${res.status}) for installation ${installationId}: ${text.slice(0, 300)}`,
        res.status,
      );
    }
    throwAppError('EXTERNAL_SERVICE', {
      hint: 'github-install-token',
      action: 'reconnect-github',
      message: `GitHub install-token mint failed (${res.status}) for installation ${installationId}: ${text.slice(0, 300)}`,
    });
  }
  const data = (await res.json()) as { token: string; expires_at: string };
  return {
    token: data.token,
    expiresAt: new Date(data.expires_at).getTime(),
  };
}

// Serialize a permission set into a stable cache key so a token minted with one
// permission set is never reused for a different one. Sorted so key order does
// not matter. Install-wide/no-permissions callers pass their own sentinel.
export function permissionsCacheKey(permissions?: GithubTokenPermissions): string {
  if (!permissions || Object.keys(permissions).length === 0) return 'install-default';
  return Object.keys(permissions)
    .sort()
    .map((k) => `${k}=${permissions[k]}`)
    .join(',');
}

// Lists every repository the installation can access, paginated. Used by
// the editor's repo picker and as a force-refresh source for our
// `repositoriesCache`. Pass the plaintext installation token as `token`, not
// the App JWT.
export async function listInstallationRepos(token: string): Promise<InstallationRepoEntry[]> {
  const out: InstallationRepoEntry[] = [];
  const perPage = 100;
  let page = 1;
  while (true) {
    const url = `${githubApiUrl()}/installation/repositories?per_page=${perPage}&page=${page}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
        'User-Agent': USER_AGENT,
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throwAppError('EXTERNAL_SERVICE', {
        hint: 'github-list-repos',
        action: 'reconnect-github',
        message: `GitHub installation-repositories list failed (${res.status}): ${body.slice(0, 300)}`,
      });
    }
    const data = (await res.json()) as {
      total_count: number;
      repositories: Array<{
        id: number;
        full_name: string;
        private: boolean;
        default_branch: string;
        pushed_at: string | null;
        language: string | null;
      }>;
    };
    for (const r of data.repositories) {
      out.push({
        repoId: r.id,
        fullName: r.full_name,
        private: r.private,
        defaultBranch: r.default_branch,
        pushedAt: r.pushed_at ?? undefined,
        language: r.language ?? undefined,
      });
    }
    if (data.repositories.length < perPage) break;
    page += 1;
    // Defensive cap. A user with >10k repos in one install is unrealistic and
    // likely indicates a runaway loop.
    if (page > 100) break;
  }
  // GitHub's `/installation/repositories` does not take a sort parameter, so
  // we sort by pushed_at descending here. Repos without a pushed_at (empty
  // repos) sink to the bottom.
  out.sort((a, b) => {
    const ap = a.pushedAt ? Date.parse(a.pushedAt) : 0;
    const bp = b.pushedAt ? Date.parse(b.pushedAt) : 0;
    return bp - ap;
  });
  return out;
}

// HMAC-SHA256 timing-safe verify for GitHub webhook signatures. GitHub
// sends `X-Hub-Signature-256: sha256=<hex>`; we compute the same and
// compare in constant time. Returns false for any malformed input rather
// than throwing.
export async function verifyWebhookSignature(
  body: string,
  signatureHeader: string | null,
): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const secret = process.env[WEBHOOK_SECRET_ENV];
  if (!secret) {
    throwAppError('PRECONDITION', {
      hint: 'github-app-webhook-secret-missing',
      message: `Missing required env var: ${WEBHOOK_SECRET_ENV}.`,
    });
  }
  const expectedHex = signatureHeader.slice('sha256='.length);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  const actualHex = bytesToHex(new Uint8Array(sigBuf));
  return timingSafeEqualHex(actualHex, expectedHex);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
