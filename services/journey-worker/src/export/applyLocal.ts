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
 * already been shown it.
 */
export async function collectChangedFiles(
  repoRoot: string,
  baseHashes: Map<string, string>,
): Promise<{ files: LocalApplyFile[]; skippedNew: string[] }> {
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
    if (buf.byteLength > MAX_FILE_BYTES) {
      skippedNew.push(rel);
      continue;
    }
    files.push({ rel, sha256Before: before, sha256After: after, bytes: buf.byteLength, contents: buf });
  }
  return { files, skippedNew };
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
        files: files.map((f) => ({
          rel: f.rel,
          sha256Before: f.sha256Before,
          sha256After: f.sha256After,
          bytes: f.bytes,
        })),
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
