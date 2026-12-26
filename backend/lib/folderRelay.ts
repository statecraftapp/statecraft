// Shared folder-serve rendezvous helpers for run kinds that read from the
// user's machine (journey/DS/component import, preview build). The user's
// daemon authenticates with a per-run rendezvous secret and the worker with
// its service token + `attemptId`; the relay verifies both via
// `POST /api/folder-relay/verify` and bridges them by `runId`.
// Per-kind registration and DB access stay in each kind's module.

import type { QueryCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { peekRunToken } from '../serviceTokens';
import { throwAppError } from './appErrors';
import { localSingleUserEnabled } from '../localUser';

// Rendezvous secret TTL; bounds import duration and limits replay.
export const RENDEZVOUS_TTL_MS = 2 * 60 * 60 * 1000; // 2h

// Freshness window for "folder is being served now": wider than the serve→publish
// gap and within the daemon's 150s relay wait.
export const FOLDER_SERVE_FRESH_MS = 3 * 60 * 1000;

// How long a publish or refinement of a folder run waits for a serve to start
// before it fails. A client that serves does so within a second of asking;
// anything longer means nothing is going to.
export const FOLDER_DISPATCH_WAIT_MS = 60 * 1000;

export const FOLDER_NOT_SERVED_MESSAGE =
  'This import reads a folder on your computer, and Statecraft could not reach it. Keep the Statecraft desktop app or `statecraft local start` running on that computer, then try again.';

// Whether a folder run's folder is being served now. Derived from the grant's
// expiry rather than stored, because every kind that can be folder-served
// shares this field and the TTL is a constant. Always true for a run that does
// not read a folder.
export function folderServedRecently(
  row: {
    repoSource?: { kind: string };
    folderRendezvous?: { expiresAt: number };
    folderLocalPath?: string;
  },
  now: number,
): boolean {
  if (row.repoSource?.kind !== 'folder') return true;
  // Local mode: the worker reads the recorded path itself, so nothing needs
  // to be serving it.
  if (row.folderLocalPath) return true;
  const rz = row.folderRendezvous;
  if (!rz) return false;
  const mintedAt = rz.expiresAt - RENDEZVOUS_TTL_MS;
  return now - mintedAt <= FOLDER_SERVE_FRESH_MS;
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const view = new Uint8Array(buf);
  let hex = '';
  for (const b of view) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export function newRendezvousSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return 'fri_' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// `read` permits manifest/read/grep; `apply` also permits component-handoff
// write frames. Audit/signal only—the relay forwards frames verbatim, and
// enforcement is daemon-side (`ServeMode::Apply` requires the native confirm dialog).
export type FolderServeMode = 'read' | 'apply';

// Subset of a folder-serve run row shared across run kinds.
export interface FolderRunRow {
  _id: Id<'runs'>;
  repoSource?: { kind: string };
  status: string;
  folderRendezvous?: { secretHash: string; expiresAt: number; mode?: FolderServeMode };
  attemptId?: string;
  workspaceId: Id<'workspaces'>;
}

// Validate that a run may be served, then mint a fresh rendezvous secret. The
// caller has already checked ownership and patches `folderRendezvous` onto the row.
export async function mintFolderGrant(
  row: { repoSource?: { kind: string }; status: string },
  resource: string,
  opts: { mode?: FolderServeMode; allowFailed?: boolean } = {},
): Promise<{
  secret: string;
  secretHash: string;
  expiresAt: number;
  relayUrl: string;
  mode: FolderServeMode;
}> {
  if (row.repoSource?.kind !== 'folder') {
    throwAppError('VALIDATION', { resource, hint: 'not-a-folder-run' });
  }
  // Refuse grants on `done` runs (no worker will pair). `failed` is allowed
  // when `opts.allowFailed` is set because `refineRun` and `publishToWorkspace`
  // re-queue failed runs and need a fresh grant before dispatching.
  const terminal = opts.allowFailed ? row.status === 'done' : row.status === 'done' || row.status === 'failed';
  if (terminal) {
    throwAppError('VALIDATION', { resource, hint: 'run-already-finished' });
  }
  const relayUrl = process.env.FOLDER_RELAY_URL;
  if (!relayUrl) {
    throwAppError('INTERNAL', { resource, hint: 'relay-not-configured' });
  }
  const secret = newRendezvousSecret();
  const expiresAt = Date.now() + RENDEZVOUS_TTL_MS;
  return {
    secret,
    secretHash: await sha256Hex(secret),
    expiresAt,
    relayUrl,
    mode: opts.mode ?? 'read',
  };
}

// Local mode only: validate the canonical absolute folder path recorded by the
// daemon so the local worker can read it directly instead of over the relay.
// Refused on team servers and on terminal runs (same rule as `mintFolderGrant`).
export function recordLocalFolder(
  row: { repoSource?: { kind: string }; status: string },
  resource: string,
  localPath: string,
  opts: { allowFailed?: boolean } = {},
): { folderLocalPath: string } {
  if (!localSingleUserEnabled()) {
    throwAppError('VALIDATION', { resource, hint: 'local-path-needs-local-mode' });
  }
  if (row.repoSource?.kind !== 'folder') {
    throwAppError('VALIDATION', { resource, hint: 'not-a-folder-run' });
  }
  const terminal = opts.allowFailed ? row.status === 'done' : row.status === 'done' || row.status === 'failed';
  if (terminal) {
    throwAppError('VALIDATION', { resource, hint: 'run-already-finished' });
  }
  return { folderLocalPath: checkLocalPath(localPath, resource) };
}

// Local mode: hold folder runs from worker claims until the daemon records
// `folderLocalPath`. Legacy runs with a `folderRendezvous` grant stay claimable
// so the worker fails them cleanly (`folderPathNotRecorded` in `localFolder.ts`).
export function waitingForLocalFolder(
  row: { repoSource?: { kind: string }; folderLocalPath?: string; folderRendezvous?: unknown },
  local: boolean = localSingleUserEnabled(),
): boolean {
  return (
    local &&
    row.repoSource?.kind === 'folder' &&
    !row.folderLocalPath &&
    row.folderRendezvous === undefined
  );
}

// Folder fields copied from a parent run to child runs (e.g. `markJourneysPicked`).
// In Local mode, children must inherit `folderLocalPath` to become claimable.
export function inheritedFolderFields(parent: { folderLocalPath?: string }): { folderLocalPath?: string } {
  return parent.folderLocalPath ? { folderLocalPath: parent.folderLocalPath } : {};
}

// An absolute path with no `.`/`..` segments and no NUL byte. The daemon sends
// the canonical path, so anything else is a bug or a forged call.
export function checkLocalPath(localPath: string, resource: string): string {
  const p = localPath.trim();
  const absolute = p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
  const segments = p.split(/[\\/]/);
  if (
    !absolute ||
    p.length > 4096 ||
    p.includes('\0') ||
    segments.some((s) => s === '.' || s === '..')
  ) {
    throwAppError('VALIDATION', { resource, hint: 'bad-local-path' });
  }
  return p;
}

// Verify one side of a rendezvous against a run row. Returns the same
// `{ ok, workspaceId?, reason? }` shape the relay expects. Kind-agnostic: the
// caller resolves `runId` to its `runs` row and passes it.
export async function verifyFolderRow(
  ctx: QueryCtx,
  row: FolderRunRow | null,
  args: {
    role: 'serve' | 'worker';
    secret?: string;
    serviceToken?: string;
    attemptId?: string;
  },
): Promise<{
  ok: boolean;
  workspaceId?: Id<'workspaces'>;
  reason?: string;
  mode?: FolderServeMode;
}> {
  if (!row) return { ok: false, reason: 'run-not-found' };
  if (row.repoSource?.kind !== 'folder') {
    return { ok: false, reason: 'not-a-folder-run' };
  }
  if (args.role === 'serve') {
    const rz = row.folderRendezvous;
    if (!rz || !args.secret) return { ok: false, reason: 'no-rendezvous' };
    if (rz.expiresAt < Date.now()) return { ok: false, reason: 'rendezvous-expired' };
    // Compare hashes rather than the raw secret: a timing leak here only
    // reveals how many leading hex chars of sha256(guess) match the stored
    // hash, and inverting that needs a SHA-256 preimage. The secret is 256-bit
    // and TTL-bound.
    const presented = await sha256Hex(args.secret);
    if (presented !== rz.secretHash) return { ok: false, reason: 'bad-secret' };
    return { ok: true, workspaceId: row.workspaceId, mode: rz.mode ?? 'read' };
  }
  // worker side
  if (!args.serviceToken) return { ok: false, reason: 'no-token' };
  try {
    // Every kind that can be served from a folder runs under `journey:run`.
    await peekRunToken(ctx, args.serviceToken, row._id, 'journey:run');
  } catch {
    return { ok: false, reason: 'bad-token' };
  }
  // attemptId fences the socket to the current claim of this run, so a stale
  // worker whose row was re-claimed by a fresh ephemeral machine cannot keep
  // streaming a user's files.
  if (!args.attemptId || row.attemptId !== args.attemptId) {
    return { ok: false, reason: 'stale-attempt' };
  }
  return {
    ok: true,
    workspaceId: row.workspaceId,
    mode: row.folderRendezvous?.mode ?? 'read',
  };
}
