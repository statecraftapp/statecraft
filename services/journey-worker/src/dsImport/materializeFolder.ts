// Folder import (issue #223) for DS import: materialize a user's local folder
// into a temp tree on the worker, so the existing bundler path
// (`try_build`/`statecraft publish`), which needs a real on-disk tree (npm
// install + Vite), runs unchanged. Journey import can stream reads on demand
// because it never bundles; DS import must compile, so the whole filtered
// tree is downloaded up front and then run against like a github clone.
//
// The daemon is still the enforcement point: it only serves paths in its
// deny-list/.gitignore/confinement-filtered allow-set, so the temp tree can
// only ever contain files the daemon agreed to expose. Each file is read with
// the binary-safe base64 mode (RemoteSocketSource.readBytes) so fonts/images
// and other assets the build needs reconstruct byte-for-byte (a utf8-lossy
// read would corrupt them). The socket is closed as soon as the download
// finishes, so the build then runs entirely against local disk and the app
// only has to stay open through the (fast) download, not the whole build.

import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { log } from '../log.js';
import { RemoteSocketSource, type FolderRunId } from '../remoteSource.js';
import { removeTree as removeBuildCopy } from '../buildHost/index.js';
import { markWorkerCopy, unmarkWorkerCopy } from '../workerCopies.js';

// Matches the daemon's ceiling for the binary read path (folder_serve.rs
// MAX_BINARY_FILE_BYTES). Files above it are refused daemon-side (too_large);
// they are skipped here too so a huge generated artifact doesn't stall the
// download. A skipped lockfile can change install resolution, so it is logged
// so it's diagnosable.
//
// This is deliberately far above the daemon's *text* ceiling: these bytes go
// to disk as build inputs, not into anyone's context. Under the old shared
// 2 MB cap a repo's committed package-manager binary (Yarn Berry's
// `.yarn/releases/yarn-4.x.cjs`, ~5.8 MB), a large font or an icon sprite were
// all silently dropped and the build failed downstream with no visible cause
// (issue #249).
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
   * sha256 of every file as downloaded, keyed by repo-relative path.
   *
   * Computed here rather than by a later pass over the temp tree, because by
   * then an agent may have rewritten files, and hashing then would capture
   * the edited bytes rather than the original. Component handoff (issue
   * #244) uses these as the `sha256Before` precondition when writing changes
   * back to the user's real working tree: if the on-disk file no longer
   * matches, someone edited it since it was read, and the apply must refuse
   * rather than clobber.
   */
  hashes: Map<string, string>;
}

// The materializer only ever passes the run id through to
// `RemoteSocketSource.connect` and the temp-dir name, so it is generic in
// everything but that type. Widened for issue #244 so the preview build can
// materialize a folder-imported design system exactly as DS publish does.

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
        // Hash and write the assembled bytes. `hashes` is the `sha256Before`
        // precondition for writing back to the user's tree (issue #244), so
        // it has to describe the whole file, not its first chunk.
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
