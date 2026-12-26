// Materialize a folder-served repo into a temp tree on the worker so the
// bundler (`try_build` / `statecraft publish`) can run against real disk.
// The daemon enforces deny-list/.gitignore/confinement; reads use binary-safe
// base64 so fonts/images/binaries reconstruct byte-for-byte; the socket closes
// once download finishes so the build runs offline against local disk.

import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { log } from '../log.js';
import { RemoteSocketSource, type FolderRunId } from '../remoteSource.js';
import { removeTree as removeBuildCopy } from '../buildHost/index.js';
import { markWorkerCopy, unmarkWorkerCopy } from '../workerCopies.js';

// Matches the daemon's binary-read ceiling (`folder_serve.rs` MAX_BINARY_FILE_BYTES).
// Sized above the text cap so committed package-manager binaries (e.g. Yarn
// Berry `.yarn/releases/*.cjs`) and fonts are materialized instead of dropped.
const MAX_FILE_BYTES = 16_000_000;

// The daemon answers a base64 read in bounded chunks (its MAX_BASE64_CHUNK_BYTES)
// because base64 inflates ~1.33× against the relay's 8 MB frame cap. Anything
// larger than one chunk comes back with `truncated: true` and is fetched by
// re-requesting at the running offset. Bounded so a daemon that never advances
// the offset can't spin forever.
const MAX_READ_CHUNKS = 32;

// Download this many files concurrently. Responses are id-matched, so the socket
// pipelines; a modest fan-out hides home-network round-trip latency without
// swamping the daemon's sequential serve loop.
const MATERIALIZE_CONCURRENCY = 8;

export interface MaterializedFolder {
  repoRoot: string;
  cleanup: () => Promise<void>;
  /**
   * sha256 of every file as downloaded (keyed by repo-relative path). Computed
   * before any agent edits so local-apply can send `sha256Before` preconditions
   * and refuse if the user's on-disk file changed since download.
   */
  hashes: Map<string, string>;
}

export async function materializeFolderToTemp(opts: {
  relayUrl: string;
  runId: FolderRunId;
  serviceToken: string;
  attemptId: string;
  /** Temp-dir prefix, so a stray directory names the run family that made it. */
  tmpPrefix?: string;
}): Promise<MaterializedFolder> {
  const { relayUrl, runId, serviceToken, attemptId, tmpPrefix = 'dsimport' } = opts;
  const hashes = new Map<string, string>();

  const source = await RemoteSocketSource.connect({
    relayUrl,
    runId,
    serviceToken,
    attemptId,
    log,
  });

  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), `${tmpPrefix}-${runId}-`));
  await markWorkerCopy(repoRoot);
  const removeTree = async () => {
    unmarkWorkerCopy(repoRoot);
    await removeBuildCopy(repoRoot);
    try {
      await fs.rm(repoRoot, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  };

  try {
    const entries = source.manifestEntries();
    // Skip oversized files up front (the daemon would refuse them anyway).
    const queue = entries.filter((e) => e.size <= MAX_FILE_BYTES);
    const skippedTooLarge = entries.length - queue.length;
    let skippedDenied = 0;
    let written = 0;

    let cursor = 0;
    const downloadOne = async (): Promise<void> => {
      // No true parallelism in JS — cursor++/counter++ between awaits is safe.
      for (;;) {
        const idx = cursor++;
        if (idx >= queue.length) return;
        const entry = queue[idx];

        // Confinement defense-in-depth: the daemon's manifest paths are already
        // relative + normalized, but never let a path escape the temp root.
        const dest = path.resolve(repoRoot, entry.path);
        if (dest !== repoRoot && !dest.startsWith(repoRoot + path.sep)) {
          skippedDenied++;
          continue;
        }

        // Read the whole file, in as many chunks as the daemon wants to send.
        const chunks: Buffer[] = [];
        let offset = 0;
        let failed = false;
        let complete = false;
        for (let i = 0; i < MAX_READ_CHUNKS && !complete; i++) {
          let res;
          try {
            res = await source.readBytes(entry.path, offset);
          } catch (err) {
            // Socket hiccup on a single file: skip it. A critical missing file
            // surfaces later as a build error the user can see.
            log.warn('ds folder materialize: read failed', {
              runId,
              path: entry.path,
              offset,
              error: err instanceof Error ? err.message : String(err),
            });
            failed = true;
            break;
          }
          if (res.status !== 'ok' || res.base64 === undefined) {
            // denied / not_found / not_file / too_large / error — the daemon's
            // enforcement decides; we just don't materialize it.
            failed = true;
            break;
          }
          const chunk = Buffer.from(res.base64, 'base64');
          chunks.push(chunk);
          offset += chunk.length;
          if (!res.truncated) {
            complete = true;
            break;
          }
          if (chunk.length === 0) {
            // No progress but "there's more": writing a partial file to disk
            // would let the build compile corrupted bytes, so bail instead.
            log.warn('ds folder materialize: read stalled', {
              runId,
              path: entry.path,
              offset,
            });
            failed = true;
            break;
          }
        }
        if (failed || !complete) {
          // Never write a partial file: the build would compile corrupted bytes
          // and fail somewhere unrecognisable.
          skippedDenied++;
          continue;
        }
        // Hash the full assembled buffer (used as the `sha256Before`
        // precondition when applying changes back to the user's tree).
        const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, buf);
        hashes.set(entry.path, createHash('sha256').update(buf).digest('hex'));
        written++;
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(MATERIALIZE_CONCURRENCY, queue.length || 1) }, () =>
        downloadOne(),
      ),
    );

    // The tree is complete, so close the socket and end the daemon's serve
    // loop. The build now runs entirely against local disk.
    await source.close();

    const truncation = source.manifestTruncation();
    if (truncation.truncated) {
      // The tree we just built is a subset of the repo, and the build will
      // compile only what's here. Say so loudly rather than letting a missing
      // file surface as an unrecognisable compile error.
      log.warn('ds folder materialize: manifest was truncated', {
        runId,
        droppedFrom: truncation.dirs,
      });
    }
    log.info('ds folder materialized', {
      runId,
      repoRoot,
      written,
      skippedTooLarge,
      skippedDenied,
      total: entries.length,
    });

    return { repoRoot, cleanup: removeTree, hashes };
  } catch (err) {
    // Failed mid-download — close the socket and drop the partial tree.
    try {
      await source.close();
    } catch {
      /* ignore */
    }
    await removeTree();
    throw err;
  }
}
