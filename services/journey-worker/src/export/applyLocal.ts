// Writing a verified change back into the user's own working tree (issue #244).
//
// The counterpart to `RemoteSocketSource`, and the only place the worker sends
// file content over the relay rather than receiving it. It exists because a
// folder-imported design system has no repo identity and no installation, so
// there is nothing to open a pull request against. The change goes where the
// code lives, and the engineer reviews it with `git diff`.
//
// ## What this side is not responsible for
//
// The daemon enforces everything that matters:
//
//   - whether this socket may write at all (a Rust enum rather than a flag)
//   - which paths are writable (re-derived from the local manifest, never from
//     anything sent from here)
//   - `.git`/CI/build-config refusal, extension allow-list, symlink refusal
//   - the user's confirmation
//
// Nothing here is a security control, so do not read this file as one. Its job
// is to describe the change accurately and report back honestly.
//
// ## Two phases
//
// `apply_plan` carries metadata only: paths and hashes. Every gate runs against
// it, and the user's confirmation dialog is rendered from it, all before a
// single byte of content has moved. Bodies follow only once the plan is
// accepted. A one-phase protocol would ship content the user has not agreed to
// receive.

import WebSocket from 'ws';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { log } from '../log.js';

/** Matches the daemon's `MAX_APPLY_*` ceilings; refuse early with a clear message. */
const MAX_FILES = 64;
const MAX_FILE_BYTES = 2_000_000;
const MAX_TOTAL_BYTES = 8_000_000;
/** How long to wait for the daemon to appear at the relay before giving up. */
const PAIR_WAIT_MS = 90_000;
/** The user has to read a file list and click. Give them time. */
const CONFIRM_TIMEOUT_MS = 5 * 60_000;
const FRAME_TIMEOUT_MS = 60_000;

export interface LocalApplyFile {
  rel: string;
  sha256Before: string;
  sha256After: string;
  bytes: number;
  contents: Buffer;
  /**
   * A new file: an image copied from the design into the assets folder. The
   * daemon accepts a new file only when it is an image that does not exist
   * yet, and every new file is in one folder.
   */
  create?: boolean;
}

/** The plan entry for a file: metadata only, no content. */
function planEntry(f: LocalApplyFile) {
  return {
    rel: f.rel,
    sha256Before: f.sha256Before,
    sha256After: f.sha256After,
    bytes: f.bytes,
    ...(f.create ? { create: true } : {}),
  };
}

export interface LocalApplyResult {
  ok: boolean;
  /** Paths actually written to the user's tree, in order. */
  written: string[];
  /** Where the daemon's journal landed, for recovery. */
  journalPath?: string;
  /** Present on refusal — which paths and why. */
  rejected?: Array<{ rel: string; reason: string }>;
  /** Present when files drifted since the tree was materialized. */
  conflicts?: string[];
  message?: string;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Diff the agent's edited tree against the hashes captured when it was
 * downloaded, and read back the files that changed.
 *
 * Creation is deliberately not detected. The daemon refuses any path it did
 * not serve, so a new file could only be rejected. Surfacing that here as an
 * explicit skip is clearer than letting the daemon reject it after the user has
 * already been shown it. The one kind of new file the daemon accepts, an
 * image copied from the design, comes from `collectNewImages`.
 */
export async function collectChangedFiles(
  repoRoot: string,
  baseHashes: Map<string, string>,
  // Per-file ceiling. `null` (Local mode) means none; the relay path keeps
  // the daemon's 2 MB.
  opts: { maxFileBytes?: number | null } = {},
): Promise<{ files: LocalApplyFile[]; skippedNew: string[] }> {
  const maxFileBytes = opts.maxFileBytes === undefined ? MAX_FILE_BYTES : opts.maxFileBytes;
  const files: LocalApplyFile[] = [];
  const skippedNew: string[] = [];
  for (const [rel, before] of baseHashes) {
    const abs = path.join(repoRoot, rel);
    let buf: Buffer;
    try {
      buf = await fs.readFile(abs);
    } catch {
      // The agent deleted it. Deletes are refused daemon-side and we do not
      // propose them, because deleting an untracked file is unrecoverable from
      // `git diff`. An agent that wants one says so in prose.
      continue;
    }
    const after = sha256(buf);
    if (after === before) continue;
    if (maxFileBytes !== null && buf.byteLength > maxFileBytes) {
      skippedNew.push(rel);
      continue;
    }
    files.push({ rel, sha256Before: before, sha256After: after, bytes: buf.byteLength, contents: buf });
  }
  return { files, skippedNew };
}

/**
 * The images copied from the design that the folder does not have yet, as new
 * files for the plan. Reads each one back from the edited tree. An image at a
 * path the folder already has is left to `collectChangedFiles`.
 */
export async function collectNewImages(
  repoRoot: string,
  imagePaths: string[],
  baseHashes: Map<string, string>,
  opts: { maxFileBytes?: number | null } = {},
): Promise<{ files: LocalApplyFile[]; skipped: string[] }> {
  const maxFileBytes = opts.maxFileBytes === undefined ? MAX_FILE_BYTES : opts.maxFileBytes;
  const files: LocalApplyFile[] = [];
  const skipped: string[] = [];
  for (const rel of imagePaths) {
    if (baseHashes.has(rel)) continue;
    let buf: Buffer;
    try {
      buf = await fs.readFile(path.join(repoRoot, rel));
    } catch {
      continue;
    }
    if (maxFileBytes !== null && buf.byteLength > maxFileBytes) {
      skipped.push(rel);
      continue;
    }
    files.push({ rel, sha256Before: '', sha256After: sha256(buf), bytes: buf.byteLength, contents: buf, create: true });
  }
  return { files, skipped };
}

/**
 * Open an apply-mode socket, propose the change, and, if the user approves,
 * send the bodies and commit.
 */
export async function applyToLocalFolder(args: {
  relayUrl: string;
  runId: string;
  serviceToken: string;
  attemptId: string;
  files: LocalApplyFile[];
  summary: string;
}): Promise<LocalApplyResult> {
  const { relayUrl, runId, serviceToken, attemptId, files, summary } = args;

  if (files.length === 0) {
    return { ok: false, written: [], message: 'No files changed, so there was nothing to apply.' };
  }
  if (files.length > MAX_FILES) {
    return {
      ok: false,
      written: [],
      message: `This change touches ${files.length} files, more than a component edit should. Nothing was written.`,
    };
  }
  const total = files.reduce((n, f) => n + f.bytes, 0);
  if (total > MAX_TOTAL_BYTES) {
    return { ok: false, written: [], message: 'The change is too large to apply. Nothing was written.' };
  }

  const ws = new WebSocket(relayUrl);
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  let nextId = 1;

  const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify(frame));
  const request = (frame: Record<string, unknown>, timeoutMs: number) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('the desktop app did not respond in time'));
      }, timeoutMs);
      pending.set(id, (v) => {
        clearTimeout(timer);
        resolve(v);
      });
      send({ ...frame, id });
    });

  try {
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (e) => reject(e));
    });

    // The relay only starts forwarding once both sides have said hello and
    // verified, since it has no message handler attached while a side sits in
    // `waiting`. Anything sent between `hello` and `paired` is dropped, and the
    // request that followed it would time out. Wait for the pairing frame,
    // exactly as the read path does.
    let onPaired: (() => void) | null = null;
    const paired = new Promise<void>((resolve, reject) => {
      onPaired = resolve;
      ws.once('close', () => reject(new Error('the relay closed before your machine connected')));
      ws.once('error', (e) => reject(e));
    });

    ws.on('message', (data) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(data));
      } catch {
        return;
      }
      if (frame.type === 'paired') {
        onPaired?.();
        return;
      }
      const id = typeof frame.id === 'number' ? frame.id : null;
      if (id !== null && pending.has(id)) {
        pending.get(id)!(frame);
        pending.delete(id);
      }
    });

    // Authenticate as the worker side of this run, exactly as the read path
    // does. The relay pairs us with the daemon that named the same runId.
    send({ type: 'hello', role: 'worker', runId, serviceToken, attemptId });

    await Promise.race([
      paired,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('your machine did not connect in time')),
          PAIR_WAIT_MS,
        ),
      ),
    ]);

    // -- Phase 1: propose. Metadata only, with no content leaving here yet. --
    const plan = await request(
      {
        type: 'apply_plan',
        summary,
        files: files.map(planEntry),
      },
      CONFIRM_TIMEOUT_MS,
    );

    if (plan.status !== 'accepted') {
      return {
        ok: false,
        written: [],
        rejected: plan.rejectedPaths as LocalApplyResult['rejected'],
        conflicts: plan.conflicts as string[] | undefined,
        message: (plan.reason as string) ?? 'The change was not applied.',
      };
    }

    // -- Phase 2: bodies, then commit. ---------------------------------------
    for (const f of files) {
      send({
        type: 'apply_chunk',
        rel: f.rel,
        seq: 0,
        last: true,
        contentBase64: f.contents.toString('base64'),
      });
    }

    const result = await request({ type: 'apply_commit' }, FRAME_TIMEOUT_MS);
    const written = (result.written as string[]) ?? [];
    if (result.status === 'applied') {
      return { ok: true, written, journalPath: result.journalPath as string | undefined };
    }
    // `partial` is a real outcome rather than an error to swallow. Per-file
    // renames are atomic but the pass as a whole is not, so say how far it got.
    return {
      ok: false,
      written,
      journalPath: result.journalPath as string | undefined,
      message:
        (result.reason as string) ??
        `Applied ${written.length} of ${files.length} files before stopping.`,
    };
  } catch (err) {
    log.error('apply_local failed', { runId, error: String(err) });
    return {
      ok: false,
      written: [],
      message: `Couldn't reach your machine to apply the change: ${
        err instanceof Error ? err.message : String(err)
      }. Nothing was written.`,
    };
  } finally {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
}

// ---- Local mode: hand the change to the daemon through a directory ------------
//
// In Local mode the worker and the daemon are on the same machine, so the
// change goes through a directory the daemon owns (`folderApplyDir` on the
// run) instead of the relay. The steps are the same as above, and the daemon
// still does every check and asks the user:
//
//   1. The daemon writes `daemon.json` and refreshes it while it waits.
//   2. This side writes `plan.json`: paths and hashes, no content.
//   3. The daemon checks the plan, asks the user, and writes `plan-result.json`.
//   4. If accepted, this side writes the bodies under `staging/` and then
//      `commit.json`.
//   5. The daemon re-checks the staged bodies against the plan, writes them
//      into the folder, and writes `result.json`.
//
// There is no file-count or size cap here; the relay's caps exist because of
// its message size.

/** How long to wait for the daemon to show it is watching the directory. */
const MAILBOX_PAIR_WAIT_MS = 90_000;
/** A heartbeat older than this means the daemon is not watching. */
const MAILBOX_HEARTBEAT_STALE_MS = 15_000;
/** How long the daemon may take to write the change once committed. */
const MAILBOX_COMMIT_TIMEOUT_MS = 10 * 60_000;
const MAILBOX_POLL_MS = 500;

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), 'utf8');
  await fs.rename(tmp, file);
}

async function readJsonIfPresent(file: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function waitFor<T>(
  check: () => Promise<T | null>,
  timeoutMs: number,
  pollMs = MAILBOX_POLL_MS,
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v !== null) return v;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

export async function applyViaMailbox(args: {
  applyDir: string;
  runId: string;
  files: LocalApplyFile[];
  summary: string;
  /** Test hook. */
  timeouts?: { pairMs?: number; confirmMs?: number; commitMs?: number; pollMs?: number };
}): Promise<LocalApplyResult> {
  const { applyDir, runId, files, summary } = args;
  const pollMs = args.timeouts?.pollMs ?? MAILBOX_POLL_MS;
  if (files.length === 0) {
    return { ok: false, written: [], message: 'No files changed, so there was nothing to apply.' };
  }
  const notWritten = (message: string): LocalApplyResult => ({ ok: false, written: [], message });
  try {
    const watching = await waitFor(async () => {
      const hb = await readJsonIfPresent(path.join(applyDir, 'daemon.json'));
      const at = typeof hb?.updatedAt === 'number' ? hb.updatedAt : 0;
      return Date.now() - at <= MAILBOX_HEARTBEAT_STALE_MS ? true : null;
    }, args.timeouts?.pairMs ?? MAILBOX_PAIR_WAIT_MS, pollMs);
    if (!watching) {
      return notWritten(
        'Statecraft could not reach the app on this computer to confirm the change. Nothing was written. Open Statecraft, then try again.',
      );
    }

    // -- Phase 1: propose. Metadata only. ------------------------------------
    await fs.rm(path.join(applyDir, 'plan-result.json'), { force: true });
    await fs.rm(path.join(applyDir, 'result.json'), { force: true });
    await writeJsonAtomic(path.join(applyDir, 'plan.json'), {
      summary,
      files: files.map(planEntry),
    });
    const plan = await waitFor(
      () => readJsonIfPresent(path.join(applyDir, 'plan-result.json')),
      args.timeouts?.confirmMs ?? CONFIRM_TIMEOUT_MS,
      pollMs,
    );
    if (!plan) return notWritten('No one confirmed the change in time. Nothing was written.');
    if (plan.status !== 'accepted') {
      return {
        ok: false,
        written: [],
        rejected: plan.rejectedPaths as LocalApplyResult['rejected'],
        conflicts: plan.conflicts as string[] | undefined,
        message: (plan.reason as string) ?? 'The change was not applied.',
      };
    }

    // -- Phase 2: bodies, then commit. ---------------------------------------
    const staging = path.join(applyDir, 'staging');
    for (const f of files) {
      const dest = path.resolve(staging, f.rel);
      if (!dest.startsWith(staging + path.sep)) {
        return notWritten(`Refusing to stage ${f.rel}: it is outside the staging directory. Nothing was written.`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, f.contents);
    }
    await writeJsonAtomic(path.join(applyDir, 'commit.json'), {});
    const result = await waitFor(
      () => readJsonIfPresent(path.join(applyDir, 'result.json')),
      args.timeouts?.commitMs ?? MAILBOX_COMMIT_TIMEOUT_MS,
      pollMs,
    );
    if (!result) {
      return notWritten('The app on this computer did not report back after the change was approved. Check the folder with `git diff`.');
    }
    const written = (result.written as string[]) ?? [];
    if (result.status === 'applied') {
      return { ok: true, written, journalPath: result.journalPath as string | undefined };
    }
    return {
      ok: false,
      written,
      journalPath: result.journalPath as string | undefined,
      message:
        (result.reason as string) ??
        `Applied ${written.length} of ${files.length} files before stopping.`,
    };
  } catch (err) {
    log.error('apply_local (mailbox) failed', { runId, error: String(err) });
    return notWritten(
      `Couldn't hand the change to the app on this computer: ${err instanceof Error ? err.message : String(err)}. Nothing was written.`,
    );
  }
}
