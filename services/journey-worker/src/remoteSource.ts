// RemoteSocketSource is the folder-import (issue #223) implementation of
// `FileSource`. The agent runs here on the Fly worker, but the files live on
// the *user's* machine. This source turns each `read_file`/`grep` into a JSON
// frame sent over a run-scoped relay socket that the user's daemon answers;
// `list_files`/glob are answered locally, zero round-trips, from a manifest
// the daemon streams once at connect (paths + sizes, already deny-list/
// gitignore filtered daemon-side).
//
// Trust: the daemon is the authoritative enforcement point (path confinement,
// symlink defeat, secret deny-list, size cap; see the Rust `folder_serve`
// module). This side re-formats results into the exact same tool output as
// `LocalFsSource` so the agent surface is identical, and treats every daemon
// response as untrusted (it is repo content) via `wrapUntrusted`.
//
// The relay (services/relay) is a transparent bridge once both sides are
// paired: it authenticates the worker (this side, via service token +
// attemptId) and the daemon (via a rendezvous secret) against Backend, matches
// them by runId, then forwards frames verbatim. See `docs`/pr-review analog.

import WebSocket from 'ws';
import type { Id } from '../../../backend/_generated/dataModel.js';
import { wrapUntrusted } from './untrusted.js';
import {
  type FileSource,
  MAX_LIST_RESULTS,
  MAX_GREP_RESULTS,
  MAX_FILE_CHARS,
  globToRegex,
} from './fileSource.js';

/**
 * Every run table whose rows can be folder-served — i.e. whose id
 * `_verifyFolderRelay` resolves and which exposes an `authorizeFolderServe`.
 * Keep in step with that query and with the `run_kind` match in the daemon's
 * `backend_client.rs`, which errors on anything it doesn't know.
 */
export type FolderRunId =
  | Id<'runs'>
  | Id<'runs'>
  // Component import and preview build.
  | Id<'runs'>;

// ---- wire protocol (must stay in sync with daemon `folder_serve.rs`) ----

interface ManifestEntry {
  path: string;
  size: number;
}

// daemon → worker, sent once right after `paired`.
interface ManifestFrame {
  type: 'manifest';
  files: ManifestEntry[];
  // True when the daemon capped the file list.
  truncated?: boolean;
  // When truncated: which directories lost files, loudest first. Surfaced to
  // the agent (see `listFiles`), since a short list is only actionable if you
  // know where it's short. Absent from daemons older than issue #249.
  truncatedDirs?: Array<{ dir: string; dropped: number }>;
}

// worker → daemon
interface ReadRequest {
  type: 'read';
  id: number;
  rel: string;
  offset: number;
  // When set, the daemon returns the file's raw bytes base64-encoded instead
  // of utf8-lossy text, binary-safe (fonts/images/etc.), used only by the
  // folder materializer for DS import (issue #223). The whole file (≤ the
  // daemon's 2MB cap) comes back in one frame; the text path is unchanged.
  encoding?: 'base64';
}
interface GrepRequest {
  type: 'grep';
  id: number;
  pattern: string;
  glob?: string;
  flags?: string;
}

// daemon → worker
interface ReadResult {
  type: 'read_result';
  id: number;
  status: 'ok' | 'denied' | 'not_found' | 'not_file' | 'too_large' | 'error';
  // present when status === 'ok'. `content` is utf8-lossy text for a normal
  // read, or base64-encoded raw bytes when the request set encoding: 'base64'.
  content?: string;
  totalChars?: number;
  // present when status === 'ok' && encoding was 'base64' — full byte length.
  totalBytes?: number;
  truncated?: boolean;
  // present when status === 'too_large'
  size?: number;
  // present when status === 'error'
  message?: string;
}
interface GrepResult {
  type: 'grep_result';
  id: number;
  status: 'ok' | 'error';
  hits?: string[];
  capped?: boolean;
  message?: string;
}

type IncomingFrame =
  | ManifestFrame
  | ReadResult
  | GrepResult
  | { type: 'paired' }
  | { type: 'error'; reason?: string };

// How long to wait for the daemon to join + stream its manifest. The daemon is
// on the user's home internet, and the tray may still be spinning up its serve
// loop when the worker claims the run, so this is generous.
const CONNECT_TIMEOUT_MS = 90_000;
// Per-request ceiling. A single file read/grep shouldn't take this long; if it
// does the socket is wedged and we'd rather surface a tool error than hang the
// whole agent turn.
const REQUEST_TIMEOUT_MS = 60_000;

interface Logger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn?: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
}

interface PendingResolver {
  resolve: (frame: ReadResult | GrepResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class RemoteSocketSource implements FileSource {
  private nextId = 1;
  private readonly pending = new Map<number, PendingResolver>();
  private closed = false;

  private constructor(
    private readonly ws: WebSocket,
    private readonly manifest: ManifestEntry[],
    private readonly log: Logger,
    private readonly truncation: {
      truncated: boolean;
      dirs: Array<{ dir: string; dropped: number }>;
    } = { truncated: false, dirs: [] },
  ) {
    ws.on('message', (data) => this.onMessage(data));
    ws.on('close', () => this.onSocketGone(new Error('relay socket closed')));
    ws.on('error', (err) => this.onSocketGone(err instanceof Error ? err : new Error(String(err))));
  }

  // Dial the relay, authenticate as the worker side, wait to be paired with the
  // user's daemon, and receive the streamed manifest. Rejects (so the caller
  // fails the run) if the daemon never shows up or auth is refused.
  static connect(opts: {
    relayUrl: string;
    // A folder-import run may live in either run table (journey or DS import).
    // Only used as a log field + the hello payload (which the relay treats as an
    // opaque string), so the union is purely for type-safety at call sites.
    runId: FolderRunId;
    serviceToken: string;
    attemptId: string;
    log: Logger;
  }): Promise<RemoteSocketSource> {
    const { relayUrl, runId, serviceToken, attemptId, log } = opts;
    return new Promise<RemoteSocketSource>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(relayUrl);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('timed out waiting for your machine to connect and send its file list'));
      }, CONNECT_TIMEOUT_MS);

      let paired = false;

      ws.on('open', () => {
        // First frame authenticates + names the run. The relay consumes it
        // (does not forward) and verifies against Backend.
        ws.send(
          JSON.stringify({
            type: 'hello',
            role: 'worker',
            runId,
            serviceToken,
            attemptId,
          }),
        );
      });

      ws.on('message', (data) => {
        if (settled) return;
        let frame: IncomingFrame;
        try {
          frame = JSON.parse(data.toString()) as IncomingFrame;
        } catch {
          return; // ignore malformed pre-handshake noise
        }
        if (frame.type === 'error') {
          settled = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            /* ignore */
          }
          reject(new Error(`relay refused the folder-import connection: ${frame.reason ?? 'unknown'}`));
          return;
        }
        if (frame.type === 'paired') {
          paired = true;
          log.info('folder-import relay paired', { runId });
          return;
        }
        if (frame.type === 'manifest') {
          settled = true;
          clearTimeout(timer);
          // Detach these bootstrap listeners; the instance installs its own.
          ws.removeAllListeners('message');
          ws.removeAllListeners('open');
          const source = new RemoteSocketSource(ws, frame.files ?? [], log, {
            truncated: frame.truncated ?? false,
            dirs: frame.truncatedDirs ?? [],
          });
          log.info('folder-import manifest received', {
            runId,
            fileCount: frame.files?.length ?? 0,
            truncated: frame.truncated ?? false,
            truncatedDirs: frame.truncatedDirs ?? [],
            paired,
          });
          resolve(source);
          return;
        }
      });

      ws.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      });

      ws.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('relay socket closed before the folder-import handshake completed'));
      });
    });
  }

  // list_files / glob answered locally from the cached manifest — no
  // round-trip. Same output shape + untrusted wrapping as LocalFsSource.
  async listFiles(pattern: string): Promise<string> {
    let regex: RegExp;
    try {
      regex = globToRegex(pattern);
    } catch {
      return `Invalid glob pattern: ${pattern}`;
    }
    const matches = this.manifest
      .map((e) => e.path)
      .filter((p) => regex.test(p))
      .sort();
    const truncated = matches.length > MAX_LIST_RESULTS;
    const head = matches.slice(0, MAX_LIST_RESULTS);
    return [
      `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${MAX_LIST_RESULTS})` : ''}:`,
      wrapUntrusted('repo file paths', head.join('\n'), { max: MAX_LIST_RESULTS * 400 }),
      // Two different truncations, and conflating them would mislead: the one
      // above is this listing's own cap, this one is that the repo was too big
      // for the daemon to advertise in full. Files it dropped are absent from
      // every listing and from the tree a build compiles, so the agent has to
      // know when a directory it cares about is short.
      this.manifestTruncationNote(),
    ]
      .filter(Boolean)
      .join('\n');
  }

  /** One line naming the directories the daemon's manifest cap dropped, or `''`. */
  private manifestTruncationNote(): string {
    if (!this.truncation.truncated) return '';
    const dirs = this.truncation.dirs;
    if (dirs.length === 0) {
      return 'NOTE: this repo is larger than the file list the daemon can serve, so some files are missing from every listing.';
    }
    const detail = dirs.map((d) => `${d.dir} (${d.dropped})`).join(', ');
    return `NOTE: this repo is larger than the file list the daemon can serve. Files were dropped from: ${detail}. Those files are also absent from the tree try_build compiles — if your design system lives in one of them, say so rather than guessing.`;
  }

  async readFile(relPath: string, offset = 0): Promise<string> {
    let res: ReadResult;
    try {
      res = (await this.request({ type: 'read', id: 0, rel: relPath, offset })) as ReadResult;
    } catch (err: any) {
      return `Error reading ${relPath}: ${err.message}`;
    }
    switch (res.status) {
      case 'ok': {
        const content = res.content ?? '';
        const total = res.totalChars ?? content.length + offset;
        const truncated = res.truncated ?? false;
        return [
          `--- ${relPath} (${total} chars${offset > 0 ? `, from ${offset}` : ''}${truncated ? `, truncated` : ''}) ---`,
          wrapUntrusted(`repo file: ${relPath}`, content, { max: MAX_FILE_CHARS + 200 }),
        ].join('\n');
      }
      case 'denied':
        // Enforcement message: the daemon refused (deny-list / confinement).
        // This surfaces to the agent as a normal tool error; it just moves on.
        return `Access to ${relPath} was denied (it matches a protected/secret path and cannot be read).`;
      case 'not_found':
        return `Error reading ${relPath}: not found`;
      case 'not_file':
        return `Not a file: ${relPath}`;
      case 'too_large':
        return `File ${relPath} is too large to read (${res.size ?? 'unknown'} bytes). Use grep or a more specific file.`;
      default:
        return `Error reading ${relPath}: ${res.message ?? 'unknown error'}`;
    }
  }

  async grep({ pattern, glob: globPat, flags }: { pattern: string; glob?: string; flags?: string }): Promise<string> {
    let res: GrepResult;
    try {
      res = (await this.request({
        type: 'grep',
        id: 0,
        pattern,
        glob: globPat,
        flags,
      })) as GrepResult;
    } catch (err: any) {
      return `grep failed: ${err.message}`;
    }
    if (res.status === 'error') {
      return res.message ?? 'grep failed.';
    }
    const hits = res.hits ?? [];
    if (hits.length === 0) return 'No matches.';
    const capped = res.capped ?? hits.length >= MAX_GREP_RESULTS;
    return `${hits.length} match${hits.length === 1 ? '' : 'es'}${capped ? ' (capped)' : ''}:\n${wrapUntrusted('repo grep results', hits.join('\n'), { max: MAX_GREP_RESULTS * 400 })}`;
  }

  async listPaths(pattern: string): Promise<string[]> {
    let regex: RegExp;
    try {
      regex = globToRegex(pattern);
    } catch {
      return [];
    }
    // Answered entirely from the streamed manifest — no round-trip, and no
    // MAX_LIST_RESULTS cap: this is the worker's own deterministic view, not
    // the agent's context-bounded one. The manifest is already deny-list and
    // .gitignore filtered daemon-side, so a path we can't read never appears.
    return this.manifest
      .map((e) => e.path)
      .filter((p) => regex.test(p))
      .sort();
  }

  async exists(relPath: string): Promise<boolean> {
    const norm = relPath.replace(/\\/g, '/');
    return this.manifest.some((e) => e.path === norm);
  }

  async readRaw(relPath: string): Promise<string | null> {
    // Skip the round-trip entirely if the manifest already says it's absent.
    if (!(await this.exists(relPath))) return null;
    try {
      const res = (await this.request({ type: 'read', id: 0, rel: relPath, offset: 0 })) as ReadResult;
      return res.status === 'ok' ? res.content ?? '' : null;
    } catch {
      return null;
    }
  }

  // The manifest the daemon streamed at connect (paths + sizes, already
  // deny-list/gitignore filtered daemon-side). Used by the folder materializer
  // (DS import, issue #223) to enumerate what to download.
  manifestEntries(): ReadonlyArray<ManifestEntry> {
    return this.manifest;
  }

  // Whether the daemon capped that manifest, and where. The materializer logs
  // this: a truncated manifest means the tree it builds is incomplete.
  manifestTruncation(): { truncated: boolean; dirs: Array<{ dir: string; dropped: number }> } {
    return this.truncation;
  }

  // Binary-safe read: returns the file's raw bytes base64-encoded so the
  // materializer can reconstruct fonts/images/package-manager binaries
  // exactly. The daemon applies the same confinement / allow-set / deny-list
  // / size gate as the text read path; only the response encoding (and,
  // since issue #249, the size ceiling) differs. A response with
  // `truncated: true` means the file exceeded one frame's worth of bytes, so
  // re-request at `offset + chunk.length` until it comes back false. Throws
  // on socket failure.
  async readBytes(
    relPath: string,
    offset = 0,
  ): Promise<{
    status: ReadResult['status'];
    base64?: string;
    totalBytes?: number;
    truncated?: boolean;
    size?: number;
    message?: string;
  }> {
    const res = (await this.request({
      type: 'read',
      id: 0,
      rel: relPath,
      offset,
      encoding: 'base64',
    })) as ReadResult;
    return {
      status: res.status,
      base64: res.content,
      totalBytes: res.totalBytes,
      truncated: res.truncated,
      size: res.size,
      message: res.message,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
    // Reject any stragglers so nothing hangs.
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('folder-import socket closed'));
    }
    this.pending.clear();
  }

  // ---- internals ----

  private request(frame: ReadRequest | GrepRequest): Promise<ReadResult | GrepResult> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('folder-import socket is not open'));
    }
    const id = this.nextId++;
    const outgoing = { ...frame, id };
    return new Promise<ReadResult | GrepResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('your machine did not answer in time'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(outgoing));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private onMessage(data: WebSocket.RawData): void {
    let frame: IncomingFrame;
    try {
      frame = JSON.parse(data.toString()) as IncomingFrame;
    } catch {
      return;
    }
    if (frame.type !== 'read_result' && frame.type !== 'grep_result') return;
    const pending = this.pending.get(frame.id);
    if (!pending) return; // late/duplicate — ignore
    this.pending.delete(frame.id);
    clearTimeout(pending.timer);
    pending.resolve(frame);
  }

  private onSocketGone(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.log.warn?.('folder-import socket dropped', { error: err.message });
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
