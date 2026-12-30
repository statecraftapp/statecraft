// MIT-licensed local filesystem blob storage (`_storage` table + signed upload/download URLs).

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  mintDocumentId,
  normalizeIdForTable,
  type GenericId,
} from './values.js';
import type {
  FileMetadata,
  StorageActionWriter,
  StorageReader,
  StorageWriter,
} from './server.js';
import type { WriteSet } from './sqliteEngine.js';

export type ExclusiveWriteRunner = <T>(
  fn: (writerDb: DatabaseSync, postCommitUnlinks: string[], writeSet: WriteSet) => T,
) => Promise<T>;

function recordStorageWrite(writeSet: WriteSet | undefined, id: string): void {
  if (!writeSet) return;
  writeSet.tables.add('_storage');
  writeSet.docs.add(`_storage:${id}`);
}

const UPLOAD_TTL_MS = 60 * 60 * 1000; // 1 hour
const MB = 1024 * 1024;

function positiveInt(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return n > 0 ? n : fallback;
}

function resolveDefaultMaxUploadBytes(env: NodeJS.ProcessEnv = process.env): number {
  if (env.LOCAL_SINGLE_USER === '1') return Number.POSITIVE_INFINITY;
  const js = positiveInt(env.STATECRAFT_BUNDLE_JS_MAX_MB, 30);
  const css = positiveInt(env.STATECRAFT_BUNDLE_CSS_MAX_MB, 16);
  const total = positiveInt(env.STATECRAFT_BUNDLE_TOTAL_MAX_MB, 40);
  return Math.max(js, css, total) * MB;
}

export interface StorageRow {
  _id: GenericId<'_storage'>;
  _creationTime: number;
  sha256: string;
  size: number;
  contentType?: string;
  relPath: string;
}

export interface StorageManagerOptions {
  storageDir: string;
  signingSecret: string;
  getPublicBaseUrl: () => string;
  nextCreationTime: () => number;
  maxUploadBytes?: number;
}

export class LocalStorageManager {
  readonly storageDir: string;
  private readonly signingSecret: string;
  private readonly getPublicBaseUrl: () => string;
  private readonly nextCreationTime: () => number;
  private readonly maxUploadBytes: number;
  /** Single-use upload token tracking (`nonce -> expMs`) to prevent upload URL replay. */
  private readonly consumedNonces = new Map<string, number>();

  constructor(opts: StorageManagerOptions) {
    this.storageDir = opts.storageDir;
    this.signingSecret = opts.signingSecret;
    this.getPublicBaseUrl = opts.getPublicBaseUrl;
    this.nextCreationTime = opts.nextCreationTime;
    this.maxUploadBytes = opts.maxUploadBytes ?? resolveDefaultMaxUploadBytes();
    fs.mkdirSync(this.storageDir, { recursive: true });
  }

  initSchema(writerDb: DatabaseSync): void {
    writerDb.exec(`
      CREATE TABLE IF NOT EXISTS "_storage" (
        _id TEXT PRIMARY KEY,
        _creationTime REAL NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        contentType TEXT,
        relPath TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS "idx__storage__by_creation_time"
        ON "_storage" (_creationTime);
    `);
  }

  private diskPathForRel(relPath: string): string {
    const resolved = path.resolve(this.storageDir, relPath);
    const base = path.resolve(this.storageDir);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new Error('Invalid storage relative path');
    }
    return resolved;
  }

  private signUploadToken(expMs: number, nonce: string): string {
    return createHmac('sha256', this.signingSecret)
      .update(`upload:${expMs}:${nonce}`)
      .digest('base64url');
  }

  verifyUploadToken(expRaw: string | null, nonce: string | null, sig: string | null): boolean {
    if (!expRaw || !nonce || !sig) return false;
    const expMs = Number(expRaw);
    const now = Date.now();
    if (!Number.isFinite(expMs) || now > expMs) return false;
    if (this.consumedNonces.has(nonce)) return false;
    const expected = this.signUploadToken(expMs, nonce);
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  consumeUploadToken(
    expRaw: string | null,
    nonce: string | null,
    sig: string | null,
  ): boolean {
    const now = Date.now();
    for (const [k, exp] of this.consumedNonces) {
      if (now > exp) this.consumedNonces.delete(k);
    }
    if (!this.verifyUploadToken(expRaw, nonce, sig) || !nonce) {
      return false;
    }
    this.consumedNonces.set(nonce, Number(expRaw));
    return true;
  }

  generateUploadUrl(): string {
    const exp = Date.now() + UPLOAD_TTL_MS;
    const nonce = mintDocumentId('_upload_nonce');
    const sig = this.signUploadToken(exp, nonce);
    const base = this.getPublicBaseUrl().replace(/\/+$/, '');
    return `${base}/api/storage/upload?exp=${exp}&nonce=${encodeURIComponent(nonce)}&sig=${encodeURIComponent(sig)}`;
  }

  getRow(db: DatabaseSync, rawId: string): StorageRow | null {
    const id = normalizeIdForTable('_storage', rawId);
    if (!id) return null;
    const row = db
      .prepare(
        `SELECT _id, _creationTime, sha256, size, contentType, relPath FROM "_storage" WHERE _id = ?`,
      )
      .get(id) as
      | {
          _id: string;
          _creationTime: number;
          sha256: string;
          size: number;
          contentType: string | null;
          relPath: string;
        }
      | undefined;
    if (!row) return null;
    return {
      _id: row._id as GenericId<'_storage'>,
      _creationTime: row._creationTime,
      sha256: row.sha256,
      size: row.size,
      ...(row.contentType !== null ? { contentType: row.contentType } : {}),
      relPath: row.relPath,
    };
  }

  getUrl(db: DatabaseSync, rawId: string): string | null {
    const row = this.getRow(db, rawId);
    if (!row) return null;
    const base = this.getPublicBaseUrl().replace(/\/+$/, '');
    return `${base}/api/storage/${row._id}`;
  }

  getMetadata(db: DatabaseSync, rawId: string): FileMetadata | null {
    const row = this.getRow(db, rawId);
    if (!row) return null;
    return {
      storageId: row._id,
      sha256: row.sha256,
      size: row.size,
      contentType: row.contentType ?? null,
    };
  }

  /**
   * Stage a blob deletion inside an active `writerDb` transaction.
   * The SQLite row is deleted immediately inside the transaction; physical disk
   * unlink is queued onto `postCommitUnlinks` so a rolled-back mutation leaves
   * both the metadata row and disk file intact.
   */
  deleteInTransaction(
    writerDb: DatabaseSync,
    rawId: string,
    postCommitUnlinks: string[],
    writeSet?: WriteSet,
  ): void {
    const id = normalizeIdForTable('_storage', rawId);
    if (!id) {
      throw new Error(`Invalid _storage ID: "${rawId}"`);
    }
    const row = this.getRow(writerDb, id);
    if (!row) {
      throw new Error(`Storage id "${id}" not found`);
    }
    writerDb.prepare(`DELETE FROM "_storage" WHERE _id = ?`).run(id);
    postCommitUnlinks.push(this.diskPathForRel(row.relPath));
    recordStorageWrite(writeSet, id);
  }

  storeBuffer(
    writerDb: DatabaseSync,
    bytes: Uint8Array,
    contentType?: string | null,
    expectedSha256?: string,
    writeSet?: WriteSet,
  ): GenericId<'_storage'> {
    const sha256 = createHash('sha256').update(bytes).digest('base64');
    if (expectedSha256 && expectedSha256 !== sha256) {
      throw new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${sha256}`);
    }
    const id = mintDocumentId('_storage');
    const shard = id.slice(6, 8);
    const relPath = `${shard}/${id}`;
    const fullPath = this.diskPathForRel(relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, bytes);
    fs.renameSync(tmpPath, fullPath);

    const creationTime = this.nextCreationTime();
    writerDb
      .prepare(
        `INSERT INTO "_storage" (_id, _creationTime, sha256, size, contentType, relPath) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        creationTime,
        sha256,
        bytes.byteLength,
        contentType && contentType.trim() ? contentType.trim() : null,
        relPath,
      );
    recordStorageWrite(writeSet, id);
    return id;
  }

  readBlob(db: DatabaseSync, rawId: string): Blob | null {
    const row = this.getRow(db, rawId);
    if (!row) return null;
    const fullPath = this.diskPathForRel(row.relPath);
    if (!fs.existsSync(fullPath)) return null;
    const buf = fs.readFileSync(fullPath);
    return new Blob([buf], {
      type: row.contentType ?? 'application/octet-stream',
    });
  }

  createReader(
    db: DatabaseSync,
    onRead?: (id: string) => void,
  ): StorageReader {
    return {
      getUrl: async (storageId) => {
        onRead?.(String(storageId));
        return this.getUrl(db, String(storageId));
      },
      getMetadata: async (storageId) => {
        onRead?.(String(storageId));
        return this.getMetadata(db, String(storageId));
      },
    };
  }

  createMutationWriter(
    writerDb: DatabaseSync,
    postCommitUnlinks: string[],
    onRead?: (id: string) => void,
    onWrite?: (id: string) => void,
  ): StorageWriter {
    const reader = this.createReader(writerDb, onRead);
    return {
      ...reader,
      generateUploadUrl: async () => this.generateUploadUrl(),
      delete: async (storageId) => {
        const idStr = String(storageId);
        this.deleteInTransaction(writerDb, idStr, postCommitUnlinks);
        onWrite?.(idStr);
      },
    };
  }

  createActionWriter(
    readerDb: DatabaseSync,
    runExclusiveWrite: ExclusiveWriteRunner,
  ): StorageActionWriter {
    return {
      getUrl: async (storageId) => this.getUrl(readerDb, String(storageId)),
      getMetadata: async (storageId) =>
        this.getMetadata(readerDb, String(storageId)),
      generateUploadUrl: async () => this.generateUploadUrl(),
      delete: async (storageId) => {
        await runExclusiveWrite((writerDb, unlinks, writeSet) => {
          this.deleteInTransaction(writerDb, String(storageId), unlinks, writeSet);
        });
      },
      get: async (storageId) => this.readBlob(readerDb, String(storageId)),
      store: async (blob, options) => {
        const ab = await blob.arrayBuffer();
        const bytes = new Uint8Array(ab);
        return runExclusiveWrite((writerDb, _unlinks, writeSet) =>
          this.storeBuffer(
            writerDb,
            bytes,
            blob.type || null,
            options?.sha256,
            writeSet,
          ),
        );
      },
    };
  }

  // -------------------------------------------------------------------------
  // HTTP Upload & Cross-Origin-Safe Streaming Download Handlers
  // -------------------------------------------------------------------------

  private setStorageCors(res: http.ServerResponse): void {
    // Canvas iframes load single-file design-system ESM bundles and images cross-origin.
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  async handleUploadHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
    runExclusiveWrite: ExclusiveWriteRunner,
  ): Promise<void> {
    this.setStorageCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    const exp = url.searchParams.get('exp');
    const nonce = url.searchParams.get('nonce');
    const sig = url.searchParams.get('sig');
    if (!this.consumeUploadToken(exp, nonce, sig)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid, expired, or already-used upload URL' }));
      return;
    }

    const id = mintDocumentId('_storage');
    const shard = id.slice(6, 8);
    const relPath = `${shard}/${id}`;
    const fullPath = this.diskPathForRel(relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const tmpPath = `${fullPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    const hash = createHash('sha256');
    const ws = fs.createWriteStream(tmpPath);
    let total = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          ws.destroy();
          reject(err);
        };
        ws.on('error', fail);
        ws.on('finish', () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
        req.on('data', (chunk: Buffer) => {
          if (settled) return;
          total += chunk.byteLength;
          if (total > this.maxUploadBytes) {
            req.destroy();
            fail(Object.assign(new Error('Upload exceeds maximum size'), { statusCode: 413 }));
            return;
          }
          hash.update(chunk);
          if (!ws.write(chunk)) {
            req.pause();
            ws.once('drain', () => {
              if (!settled) req.resume();
            });
          }
        });
        req.on('end', () => {
          if (!settled) ws.end();
        });
        req.on('error', fail);
        req.on('aborted', () => fail(new Error('Upload aborted')));
        req.on('close', () => {
          if (!req.complete) fail(new Error('Upload aborted'));
        });
      });
    } catch (err) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // best effort
      }
      const code = (err as { statusCode?: number })?.statusCode ?? 400;
      if (!res.headersSent) {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Upload failed' }));
      }
      return;
    }

    const sha256 = hash.digest('base64');
    const contentType =
      typeof req.headers['content-type'] === 'string' && req.headers['content-type'].trim()
        ? req.headers['content-type'].trim()
        : null;
    let renamed = false;
    try {
      await runExclusiveWrite((writerDb, _unlinks, writeSet) => {
        fs.renameSync(tmpPath, fullPath);
        renamed = true;
        const creationTime = this.nextCreationTime();
        writerDb
          .prepare(
            `INSERT INTO "_storage" (_id, _creationTime, sha256, size, contentType, relPath) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(id, creationTime, sha256, total, contentType, relPath);
        recordStorageWrite(writeSet, id);
        return id;
      });
    } catch (err) {
      try {
        fs.unlinkSync(renamed ? fullPath : tmpPath);
      } catch {
        // best effort
      }
      throw err;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ storageId: id }));
  }

  handleDownloadHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    readerDb: DatabaseSync,
    storageId: string,
  ): void {
    this.setStorageCors(res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end();
      return;
    }
    const row = this.getRow(readerDb, storageId);
    if (!row) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const fullPath = this.diskPathForRel(row.relPath);
    if (!fs.existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const etag = `"${row.sha256}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304);
      res.end();
      return;
    }

    const contentType = row.contentType ?? 'application/octet-stream';
    const rangeHeader = req.headers.range;
    if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!m || (m[1] === '' && m[2] === '') || row.size === 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${row.size}` });
        res.end();
        return;
      }
      let start: number;
      let end: number;
      if (m[1] === '') {
        const suffixLen = Number(m[2]);
        start = Math.max(0, row.size - suffixLen);
        end = row.size - 1;
      } else {
        start = Number(m[1]);
        end = m[2] === '' ? row.size - 1 : Math.min(row.size - 1, Number(m[2]));
      }
      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        start > end ||
        start >= row.size
      ) {
        res.writeHead(416, { 'Content-Range': `bytes */${row.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${row.size}`,
        'Accept-Ranges': 'bytes',
        ETag: etag,
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const rangeStream = fs.createReadStream(fullPath, { start, end });
      rangeStream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.destroy();
      });
      rangeStream.pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(row.size),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(fullPath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.destroy();
    });
    stream.pipe(res);
  }
}
