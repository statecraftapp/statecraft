// Shared folder-serve rendezvous logic (issue #223), used by every run kind
// whose files can come from the user's own machine: journey import, DS import,
// and, since issue #244, component import and preview build, which extend
// component editing (#164) to folder-imported design systems.
//
// The daemon on the user's machine serves the chosen folder's files to the
// agent worker over a run-scoped relay socket. Two independent sides connect to the
// always-on relay and it bridges them by `runId`:
//
//   - the serve side (the user's daemon) authenticates with a short-lived
//     rendezvous secret minted per run (user-JWT gated, run-ownership checked);
//   - the worker side authenticates with its `journey:run` service token + the
//     run's current `attemptId`.
//
// The relay calls `_verifyFolderRelay` (via `POST /api/folder-relay/verify`) for
// each side and only bridges a serve+worker pair that name the same run and each
// verify, so one user's worker can never be paired to another user's daemon.
//
// Registration, arg validators and db access stay in each kind's module
// (`journeyImports.ts`, `designSystemImports.ts`, ...); the shared logic lives
// here as helpers over the structural shape those run rows satisfy.

import type { QueryCtx } from '../_generated/server';
import type { Id } from '../_generated/dataModel';
import { normalizeBearer, peekServiceToken, type ServiceTokenScope } from '../serviceTokens';
import { throwAppError } from './appErrors';
import { localSingleUserEnabled } from '../localUser';

// Lifetime of a rendezvous secret. The whole import must complete within this
// window (the issue explicitly licenses "requiring the machine to stay awake"),
// and a stale secret cannot be replayed to hijack a later run of the same id.
export const RENDEZVOUS_TTL_MS = 2 * 60 * 60 * 1000; // 2h

// How recently a grant must have been minted to count as "the folder is being
// served now". Every serve mints a fresh grant, so a recent mint means a daemon
// or CLI has just started serving. The window is wider than the gap between a
// client's serve and its publish call, and inside the daemon's 150 s wait at
// the relay, so a worker dispatched on the strength of it finds the daemon
// still parked there.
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

// What a rendezvous grant permits. `read` is every import/inline/preview run:
// the daemon answers manifest/read/grep and nothing else. `apply` additionally
// permits the write frames of the component handoff (issue #244).
//
// This field is audit and defence in depth; it does not enforce anything. The
// relay verifies each side once at `hello` and then forwards frames verbatim,
// so it is not a policy point. Enforcement is daemon-side and local:
// `serve_folder_run` takes a `ServeMode` enum whose `Apply` variant is
// constructible only by the tray command that shows the native confirm dialog.
// A compromised server could mint an `apply` grant and still not get a byte
// written. The enum enforces; this field signals.
export type FolderServeMode = 'read' | 'apply';

// The subset of a folder-serve run row this module needs. Every run kind
// that can be folder-served satisfies it structurally.
export interface FolderRunRow {
  repoSource?: { kind: string };
  status: string;
  folderRendezvous?: { secretHash: string; expiresAt: number; mode?: FolderServeMode };
  attemptId?: string;
  workspaceId: Id<'workspaces'>;
}

// Validate that a run may be served, then mint a fresh rendezvous secret. The
// caller (a per-kind mutation) has already checked ownership and does its own
// typed `db.patch(runId, { folderRendezvous: { secretHash, expiresAt, mode } })`.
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
  // Do not mint a fresh serve grant for a run that is already over. A terminal
  // run has no worker to pair with, so a grant could only be replayed.
  //
  // `failed` is the exception, opted into per call site. It reads terminal but
  // is resumable: `refineRun` accepts it by design ("the user's escape hatch"),
  // and `publishToWorkspace` accepts it too. Both re-queue the run, and a worker
  // then does pair. Refusing the grant here made that permission a dead letter
  // for folder runs, and it failed late in a way that looks like the user's
  // fault: the caller serves first, gets refused, submits the refinement anyway,
  // and the run dies ~7 minutes later at the relay timeout with "Make sure the
  // Statecraft desktop app stayed open". Observed on a real refine-after-
  // failure. `done` stays refused, since nothing resumes it.
  const terminal = opts.allowFailed ? row.status === 'done' : row.status === 'done' || row.status === 'failed';
  if (terminal) {
    throwAppError('VALIDATION', { resource, hint: 'run-already-finished' });
  }
  const relayUrl = process.env.FOLDER_RELAY_URL;
  if (!relayUrl) {
    // Misconfiguration rather than user error, so surface it clearly.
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

// Local mode only: validate a folder path the daemon recorded for a run.
//
// In Local mode the worker runs on the same machine as the folder, so it reads
// the folder directly instead of over the relay. The daemon sends the folder's
// canonical absolute path, which the user chose through its picker, and this
// returns the fields to patch onto the row. A team server refuses, because its
// worker is on another machine and a path from someone's laptop means nothing
// there. The same terminal-run rule as `mintFolderGrant` applies.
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

// Local mode: a folder run is not given to the worker until the daemon has
// recorded its path. The editor creates the run and then asks the daemon to
// record the folder, so a worker polling in between would otherwise claim a
// run it cannot read. A run that already has a relay grant (one served before
// Local mode read folders directly) is claimable, and the worker fails it at
// once and asks the user to start it again (`folderPathNotRecorded` in
// `services/journey-worker/src/localFolder.ts`). Team servers are unaffected.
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

// The folder fields a child run copies from its parent, such as each build
// that `markJourneysPicked` starts from a survey. In Local mode the parent has
// the folder's recorded path. Without it the child would never be claimed (see
// `waitingForLocalFolder`). A team server records no path, so this copies
// nothing there.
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
  // The scope the worker side must hold. `journey:run` is correct for every
  // folder-servable kind today, since they are processed by the same
  // journey-worker under the same service token. Naming it here rather than
  // burying it in the check means a separately-deployed worker would pass its
  // own scope instead of inheriting one it should not have.
  opts: { requiredScope?: ServiceTokenScope } = {},
): Promise<{
  ok: boolean;
  workspaceId?: Id<'workspaces'>;
  reason?: string;
  mode?: FolderServeMode;
}> {
  const requiredScope = opts.requiredScope ?? 'journey:run';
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
  const resolved = await peekServiceToken(ctx, normalizeBearer(args.serviceToken));
  if (!resolved || !resolved.scopes.includes(requiredScope)) {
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
