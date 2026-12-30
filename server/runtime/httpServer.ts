// MIT-licensed HTTP RPC, streaming `httpRouter` bridge, storage endpoints, and
// multiplexed reactive WebSocket (`/api/sync`) server for `StatecraftSqliteEngine`.

import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  BackendError,
  backendToJson,
  jsonToBackend,
  type Value,
} from './values.js';
import type { UserIdentity } from './server.js';
import {
  createEmptyReadSet,
  type ReadSet,
  type StatecraftSqliteEngine,
  type WriteSet,
} from './sqliteEngine.js';
import { OLD_SYNC_CLIENT } from '../../backend/lib/syncVersion.js';

const MAX_RPC_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface HttpBackendServerOptions {
  engine: StatecraftSqliteEngine;
  adminSecret?: string;
  verifyJwt: (bearer: string | null) => Promise<UserIdentity | null>;
  version?: string;
  onUpgrade?: (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => boolean;
  /**
   * Awaited before an RPC (`/api/query|mutation|action`) runs, outside the
   * writer lock. The embedded server uses it to flush in-memory Yjs room edits
   * to SQLite before functions that read the Yjs log.
   */
  beforeRpc?: (
    kind: 'query' | 'mutation' | 'action',
    path: string,
    args: Record<string, unknown>,
  ) => Promise<void>;
  /** Awaited before a custom HTTP action (`backend/http.ts`) runs. */
  beforeHttpAction?: (pathname: string) => Promise<void>;
  /** Called when sync from version 2.0.1 or earlier asks for its projects. */
  onOldSync?: (identity: UserIdentity) => Promise<void>;
  onError?: (label: string, err: unknown) => void;
}

interface IndexedSub {
  readonly client: ConnectedSyncClient;
  readonly sub: ActiveWsSubscription;
}

interface ActiveWsSubscription {
  readonly id: number;
  readonly path: string;
  readonly args: Record<string, unknown>;
  indexEntry: IndexedSub;
  readSet: ReadSet;
  lastPayloadJson: string | null;
}

interface ConnectedSyncClient {
  readonly ws: WebSocket;
  identity: UserIdentity | null;
  sessionId: string | null;
  readonly subs: Map<number, ActiveWsSubscription>;
  opChain: Promise<void>;
  readonly pendingSubIds: Set<number>;
  pendingSessionCheck: boolean;
  drainingInvalidations: boolean;
}

function addToMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}

function removeFromMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(value);
  if (set.size === 0) {
    map.delete(key);
  }
}

function extractSessionIdFromIdentity(
  identity: UserIdentity | null,
): string | null {
  if (!identity?.subject) return null;
  const parts = identity.subject.split('|');
  return parts.length >= 2 && parts[1] ? parts[1] : null;
}

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function setRpcCorsHeaders(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const origin = req.headers.origin;
  res.setHeader('Access-Control-Allow-Origin', origin || '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Backend-Client',
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function serializeErrorPayload(err: unknown): {
  status: 'error';
  errorMessage: string;
  errorData?: unknown;
} {
  if (
    err instanceof BackendError ||
    (typeof err === 'object' &&
      err !== null &&
      (err as { name?: string }).name === 'BackendError' &&
      'data' in err)
  ) {
    const data = (err as { data: Value }).data;
    return {
      status: 'error',
      errorMessage: err instanceof Error ? err.message : String(err),
      errorData: backendToJson(data),
    };
  }
  return {
    status: 'error',
    errorMessage: err instanceof Error ? err.message : String(err),
  };
}

function readBufferBody(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export class StatecraftHttpBackend {
  readonly engine: StatecraftSqliteEngine;
  private readonly adminSecret?: string;
  private readonly verifyJwt: (bearer: string | null) => Promise<UserIdentity | null>;
  private readonly version: string;
  private onUpgradeHook?: (
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => boolean;
  private readonly beforeRpc?: HttpBackendServerOptions['beforeRpc'];
  private readonly beforeHttpAction?: HttpBackendServerOptions['beforeHttpAction'];
  private readonly onOldSync?: HttpBackendServerOptions['onOldSync'];
  private readonly onError?: (label: string, err: unknown) => void;

  private readonly wss: WebSocketServer;
  private readonly clients = new Set<ConnectedSyncClient>();
  private readonly subsByTable = new Map<string, Set<IndexedSub>>();
  private readonly subsByIndexKey = new Map<string, Set<IndexedSub>>();
  private readonly subsByDoc = new Map<string, Set<IndexedSub>>();
  private readonly wildcardSubs = new Set<IndexedSub>();
  private readonly clientsBySessionId = new Map<string, Set<ConnectedSyncClient>>();
  private readonly unsubscribeEngineCommit: () => void;

  constructor(opts: HttpBackendServerOptions) {
    this.engine = opts.engine;
    this.adminSecret = opts.adminSecret;
    this.verifyJwt = opts.verifyJwt;
    this.version = opts.version ?? 'statecraft-mit-1.0.0';
    this.onUpgradeHook = opts.onUpgrade;
    this.beforeRpc = opts.beforeRpc;
    this.beforeHttpAction = opts.beforeHttpAction;
    this.onOldSync = opts.onOldSync;
    this.onError = opts.onError;

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_RPC_BODY_BYTES,
    });
    this.wss.on('connection', (ws) => this.handleWsConnection(ws));

    this.unsubscribeEngineCommit = this.engine.onCommit((writeSet) => {
      this.scheduleInvalidations(writeSet);
    });
  }

  setUpgradeHook(
    hook:
      | ((req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean)
      | undefined,
  ): void {
    this.onUpgradeHook = hook;
  }

  /**
   * Returns `true` if this backend handled the HTTP request, or `false` if the
   * caller (e.g. `server.mjs` static SPA router) should fall through to static assets.
   */
  async tryHandleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    publicOrigin?: string,
  ): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    const host = req.headers.host || '127.0.0.1';
    const protoHeader = req.headers['x-forwarded-proto'];
    const proto =
      typeof protoHeader === 'string' && protoHeader
        ? protoHeader.split(',')[0]!.trim()
        : 'http';
    const base = publicOrigin ?? `${proto}://${host}`;
    const url = new URL(req.url ?? '/', base);
    const { pathname } = url;

    // 1. Health / version probe
    if (pathname === '/version' && (method === 'GET' || method === 'HEAD')) {
      setRpcCorsHeaders(req, res);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ version: this.version }));
      return true;
    }

    // 2. Blob storage upload & cross-origin-safe streaming download
    if (pathname === '/api/storage/upload') {
      await this.engine.storage.handleUploadHttp(req, res, url, (fn) =>
        this.engine.runExclusiveRawWrite(fn),
      );
      return true;
    }
    if (pathname.startsWith('/api/storage/')) {
      let storageId: string;
      try {
        storageId = decodeURIComponent(
          pathname.slice('/api/storage/'.length),
        );
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return true;
      }
      this.engine.storage.handleDownloadHttp(
        req,
        res,
        this.engine.readerDb,
        storageId,
      );
      return true;
    }

    // 3. Core RPC endpoints: `/api/query`, `/api/mutation`, `/api/action`
    if (
      pathname === '/api/query' ||
      pathname === '/api/mutation' ||
      pathname === '/api/action'
    ) {
      setRpcCorsHeaders(req, res);
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return true;
      }
      if (method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Method not allowed' }));
        return true;
      }
      await this.handleRpcPost(
        pathname.slice('/api/'.length) as 'query' | 'mutation' | 'action',
        req,
        res,
      );
      return true;
    }

    // 3b. Admin hot online SQLite backup (`POST /api/admin/backup`)
    if (pathname === '/api/admin/backup' && method === 'POST') {
      const authHeader = req.headers.authorization?.trim() ?? '';
      const key = authHeader.replace(/^Backend\s+/i, '').trim();
      if (
        !/^Backend\s+/i.test(authHeader) ||
        !this.adminSecret ||
        !constantTimeEquals(key, this.adminSecret)
      ) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ code: 'Unauthenticated', message: 'Invalid admin key' }));
        return true;
      }
      try {
        const buf = await readBufferBody(req, 64 * 1024);
        const text = buf.toString('utf8').trim();
        const body = (text ? JSON.parse(text) : {}) as { name?: unknown };
        if (body.name !== undefined && typeof body.name !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'name must be a string' }));
          return true;
        }
        // Backups always land in `<dataDir>/backups/`; callers can only pick
        // a plain file name, never a path.
        const dest = await this.engine.backupTo(
          typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined,
        );
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, path: dest }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return true;
    }

    // 4. Custom HTTP actions (`backend/http.ts` + `auth.addHttpRoutes`)
    // Answer CORS `OPTIONS` preflights automatically for any registered HTTP action path
    // that did not explicitly register its own `OPTIONS` handler.
    if (
      method === 'OPTIONS' &&
      !this.engine.hasHttpRoute(pathname, 'OPTIONS') &&
      this.engine.hasAnyHttpRouteForPath(pathname)
    ) {
      setRpcCorsHeaders(req, res);
      res.writeHead(204);
      res.end();
      return true;
    }

    // Check route table BEFORE reading the request body stream so unmatched
    // routes (SPA pages, `/local/*`) fall through with `req` untouched.
    if (!this.engine.hasHttpRoute(pathname, method)) {
      return false;
    }
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.once('close', onClose);
    try {
      const fetchReq = await this.toFetchRequest(req, url, abortController.signal);
      if (!fetchReq) {
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Request body too large' }));
        }
        return true;
      }

      if (this.beforeHttpAction) {
        try {
          await this.beforeHttpAction(pathname);
        } catch (err) {
          this.onError?.('beforeHttpAction', err);
        }
      }
      const webRes = await this.engine.runHttpAction(fetchReq);
      if (!webRes) {
        return false;
      }
      await this.writeFetchResponse(webRes, res);
      return true;
    } finally {
      res.off('close', onClose);
    }
  }

  private async toFetchRequest(
    req: http.IncomingMessage,
    url: URL,
    signal: AbortSignal,
  ): Promise<Request | null> {
    const method = (req.method ?? 'GET').toUpperCase();
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else {
        headers.set(k, v);
      }
    }
    let body: Uint8Array | undefined;
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      try {
        body = await readBufferBody(req, MAX_RPC_BODY_BYTES);
      } catch {
        return null;
      }
    }
    return new Request(url.toString(), {
      method,
      headers,
      signal,
      ...(body !== undefined ? { body } : {}),
    });
  }

  private async writeFetchResponse(
    webRes: Response,
    res: http.ServerResponse,
  ): Promise<void> {
    const headersObj: Record<string, string | string[]> = {};
    webRes.headers.forEach((value, key) => {
      headersObj[key] = value;
    });
    // Support multi-value Set-Cookie headers if ever present.
    const getSetCookie = (webRes.headers as unknown as { getSetCookie?: () => string[] })
      .getSetCookie;
    if (typeof getSetCookie === 'function') {
      const cookies = getSetCookie.call(webRes.headers);
      if (cookies.length > 0) headersObj['set-cookie'] = cookies;
    }

    res.writeHead(webRes.status, headersObj);
    if (!webRes.body) {
      res.end();
      return;
    }

    // Stream unbuffered chunks (critical for `/api/editor-agent/stream` SSE!).
    const reader = webRes.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (res.destroyed) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (value && value.byteLength > 0) {
          const canContinue = res.write(value);
          if (!canContinue) {
            await new Promise<void>((resolve) => {
              const done = () => {
                res.off('drain', done);
                res.off('close', done);
                res.off('error', done);
                resolve();
              };
              res.once('drain', done);
              res.once('close', done);
              res.once('error', done);
            });
            if (res.destroyed || res.writableEnded) {
              await reader.cancel().catch(() => {});
              return;
            }
          }
        }
      }
      res.end();
    } catch (err) {
      this.onError?.('httpStream', err);
      if (!res.destroyed) res.destroy();
    }
  }

  private async handleRpcPost(
    kind: 'query' | 'mutation' | 'action',
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    // 1. Authenticate header BEFORE dispatching (expired Bearer JWT MUST return HTTP 401
    // so Rust `backend_client.rs` and `extension/src/backendHttp.ts` trigger token refresh).
    const authHeader = req.headers.authorization;
    let allowInternal = false;
    let identity: UserIdentity | null = null;

    if (typeof authHeader === 'string' && authHeader.trim() !== '') {
      const trimmed = authHeader.trim();
      if (/^Backend\s+/i.test(trimmed)) {
        const key = trimmed.replace(/^Backend\s+/i, '').trim();
        if (!this.adminSecret || !constantTimeEquals(key, this.adminSecret)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              code: 'Unauthenticated',
              message: 'Invalid admin key',
            }),
          );
          return;
        }
        allowInternal = true;
      } else if (/^Bearer\s+/i.test(trimmed)) {
        const jwt = trimmed.replace(/^Bearer\s+/i, '').trim();
        identity = await this.verifyJwt(jwt);
        if (!identity) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(
            JSON.stringify({
              code: 'Unauthenticated',
              message: 'Invalid or expired authentication token',
            }),
          );
          return;
        }
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            code: 'Unauthenticated',
            message: 'Unsupported Authorization scheme',
          }),
        );
        return;
      }
    }

    // 2. Parse body
    let rawBuf: Buffer;
    try {
      rawBuf = await readBufferBody(req, MAX_RPC_BODY_BYTES);
    } catch {
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Request body too large' }));
      return;
    }

    let parsed: {
      path?: unknown;
      args?: unknown;
      format?: unknown;
    };
    try {
      parsed = JSON.parse(rawBuf.toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    if (typeof parsed.path !== 'string' || !parsed.path) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Missing function path' }));
      return;
    }

    let rawArgsObj: unknown;
    if (Array.isArray(parsed.args)) {
      rawArgsObj = parsed.args[0] ?? {};
    } else {
      rawArgsObj = parsed.args ?? {};
    }

    let decodedArgs: Record<string, unknown>;
    try {
      decodedArgs = (jsonToBackend(rawArgsObj) as Record<string, unknown>) ?? {};
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'error',
          errorMessage: err instanceof Error ? err.message : String(err),
        }),
      );
      return;
    }

    // Sync from 2.0.1 or earlier. The functions refuse its other calls, but
    // `append` accepts a call with no version from an open browser tab.
    if (req.headers['backend-client'] === OLD_SYNC_CLIENT) {
      if (parsed.path === 'projects:listAllAccessible' && identity && this.onOldSync) {
        try {
          await this.onOldSync(identity);
        } catch (err) {
          this.onError?.('onOldSync', err);
        }
      }
      if (parsed.path === 'yjsUpdates:append') {
        decodedArgs.syncVersion = 0;
      }
    }

    // 3. Execute function & return `{ status: "success", value }` or `{ status: "error", ... }`
    if (this.beforeRpc) {
      try {
        await this.beforeRpc(kind, parsed.path, decodedArgs);
      } catch (err) {
        this.onError?.('beforeRpc', err);
      }
    }
    try {
      let value: unknown;
      if (kind === 'query') {
        value = await this.engine.runQuery(parsed.path, decodedArgs, {
          allowInternal,
          identity,
        });
      } else if (kind === 'mutation') {
        value = await this.engine.runMutation(parsed.path, decodedArgs, {
          allowInternal,
          identity,
        });
      } else {
        value = await this.engine.runAction(parsed.path, decodedArgs, {
          allowInternal,
          identity,
        });
      }
      const wireVal = backendToJson(value);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          status: 'success',
          // Always include `value` (null when undefined) so Rust `resp.get("value")` succeeds!
          value: wireVal === undefined ? null : wireVal,
        }),
      );
    } catch (err) {
      const errBody = serializeErrorPayload(err);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(errBody));
    }
  }

  // -------------------------------------------------------------------------
  // Multiplexed Reactive WebSocket (`/api/sync`)
  // -------------------------------------------------------------------------

  tryHandleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): boolean {
    if (this.onUpgradeHook?.(req, socket, head)) {
      return true;
    }
    const pathname = (req.url ?? '/').split('?')[0];
    if (pathname !== '/api/sync') {
      return false;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
    return true;
  }

  private enqueueClientOp(
    client: ConnectedSyncClient,
    fn: () => Promise<void>,
  ): void {
    const run = async () => {
      if (client.ws.readyState !== WebSocket.OPEN) return;
      try {
        await fn();
      } catch (err) {
        this.onError?.('wsOp', err);
      }
    };
    client.opChain = client.opChain.then(run, run);
  }

  private indexSub(sub: ActiveWsSubscription): void {
    const entry = sub.indexEntry;
    for (const table of sub.readSet.tables) {
      if (table === '*') {
        this.wildcardSubs.add(entry);
      } else {
        addToMapSet(this.subsByTable, table, entry);
      }
    }
    for (const key of sub.readSet.indexKeys) {
      addToMapSet(this.subsByIndexKey, key, entry);
    }
    for (const docKey of sub.readSet.docs) {
      addToMapSet(this.subsByDoc, docKey, entry);
    }
  }

  private unindexSub(sub: ActiveWsSubscription): void {
    const entry = sub.indexEntry;
    for (const table of sub.readSet.tables) {
      if (table === '*') {
        this.wildcardSubs.delete(entry);
      } else {
        removeFromMapSet(this.subsByTable, table, entry);
      }
    }
    for (const key of sub.readSet.indexKeys) {
      removeFromMapSet(this.subsByIndexKey, key, entry);
    }
    for (const docKey of sub.readSet.docs) {
      removeFromMapSet(this.subsByDoc, docKey, entry);
    }
  }

  private setClientSessionId(
    client: ConnectedSyncClient,
    nextSessionId: string | null,
  ): void {
    if (client.sessionId === nextSessionId) return;
    if (client.sessionId !== null) {
      removeFromMapSet(this.clientsBySessionId, client.sessionId, client);
    }
    client.sessionId = nextSessionId;
    if (nextSessionId !== null && this.clients.has(client)) {
      addToMapSet(this.clientsBySessionId, nextSessionId, client);
    }
  }

  private cleanupClient(client: ConnectedSyncClient): void {
    this.clients.delete(client);
    this.setClientSessionId(client, null);
    for (const sub of client.subs.values()) {
      this.unindexSub(sub);
    }
    client.subs.clear();
    client.pendingSubIds.clear();
    client.pendingSessionCheck = false;
  }

  /** Diagnostic snapshot of inverted index sizes (primarily for unit tests). */
  getSubscriptionIndexStats(): {
    tables: number;
    indexKeys: number;
    docs: number;
    wildcards: number;
    sessions: number;
  } {
    return {
      tables: this.subsByTable.size,
      indexKeys: this.subsByIndexKey.size,
      docs: this.subsByDoc.size,
      wildcards: this.wildcardSubs.size,
      sessions: this.clientsBySessionId.size,
    };
  }

  private handleWsConnection(ws: WebSocket): void {
    const client: ConnectedSyncClient = {
      ws,
      identity: null,
      sessionId: null,
      subs: new Map(),
      opChain: Promise.resolve(),
      pendingSubIds: new Set(),
      pendingSessionCheck: false,
      drainingInvalidations: false,
    };
    this.clients.add(client);

    ws.on('message', (data: RawData) => {
      let msg: Record<string, unknown>;
      try {
        const str =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data as ArrayBuffer).toString('utf8');
        msg = JSON.parse(str);
      } catch {
        return;
      }
      if (msg.type === 'ping') {
        this.sendWsJson(client.ws, { type: 'pong' });
        return;
      }
      this.enqueueClientOp(client, () => this.handleWsMessage(client, msg));
    });
    ws.on('close', () => {
      this.cleanupClient(client);
    });
    ws.on('error', () => {
      this.cleanupClient(client);
    });
  }

  private sendWsJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Socket closed mid-send
    }
  }

  private async evaluateSub(
    client: ConnectedSyncClient,
    sub: ActiveWsSubscription,
  ): Promise<{
    changed: boolean;
    frame: Record<string, unknown>;
  }> {
    const readSet = createEmptyReadSet();
    try {
      const { value } = await this.engine.executeQueryWithReadSet(
        sub.path,
        sub.args,
        { identity: client.identity, readSet },
      );
      this.unindexSub(sub);
      sub.readSet = readSet;
      if (this.clients.has(client) && client.subs.get(sub.id) === sub) {
        this.indexSub(sub);
      }
      const wireVal = backendToJson(value);
      const frame = {
        id: sub.id,
        status: 'success' as const,
        value: wireVal === undefined ? null : wireVal,
      };
      const serialized = JSON.stringify(frame);
      if (serialized === sub.lastPayloadJson) {
        return { changed: false, frame };
      }
      sub.lastPayloadJson = serialized;
      return { changed: true, frame };
    } catch (err) {
      // Retain every partial table/doc/indexKey read performed prior to throwing;
      // if nothing was read yet, mark wildcard-dirty (`'*'`) until first recovery.
      if (
        readSet.tables.size === 0 &&
        readSet.indexKeys.size === 0 &&
        readSet.docs.size === 0
      ) {
        readSet.tables.add('*');
      }
      this.unindexSub(sub);
      sub.readSet = readSet;
      if (this.clients.has(client) && client.subs.get(sub.id) === sub) {
        this.indexSub(sub);
      }
      const errInfo = serializeErrorPayload(err);
      const frame = {
        id: sub.id,
        ...errInfo,
      };
      const serialized = JSON.stringify(frame);
      if (serialized === sub.lastPayloadJson) {
        return { changed: false, frame };
      }
      sub.lastPayloadJson = serialized;
      return { changed: true, frame };
    }
  }

  private async handleWsMessage(
    client: ConnectedSyncClient,
    msg: Record<string, unknown>,
  ): Promise<void> {
    switch (msg.type) {
      case 'ping': {
        this.sendWsJson(client.ws, { type: 'pong' });
        return;
      }

      case 'auth': {
        const token = typeof msg.token === 'string' && msg.token ? msg.token : null;
        const reqId = typeof msg.reqId === 'number' ? msg.reqId : undefined;
        const prevSubject = client.identity?.subject ?? null;
        const prevSessionId = client.sessionId;
        if (!token) {
          client.identity = null;
          this.setClientSessionId(client, null);
          this.sendWsJson(client.ws, { type: 'authAck', ok: true, reqId });
        } else {
          const id = await this.verifyJwt(token);
          if (!id) {
            client.identity = null;
            this.setClientSessionId(client, null);
            this.sendWsJson(client.ws, {
              type: 'authError',
              reason: 'token_expired',
              reqId,
            });
            return;
          }
          client.identity = id;
          this.setClientSessionId(client, extractSessionIdFromIdentity(id));
          this.sendWsJson(client.ws, { type: 'authAck', ok: true, reqId });
        }
        const nextSubject = client.identity?.subject ?? null;
        const nextSessionId = client.sessionId;
        if (
          prevSubject !== null &&
          nextSubject === prevSubject &&
          nextSessionId === prevSessionId
        ) {
          return;
        }
        // Re-evaluate all existing subscriptions under the new auth identity.
        const updates: Record<string, unknown>[] = [];
        for (const sub of client.subs.values()) {
          sub.lastPayloadJson = null;
          const res = await this.evaluateSub(client, sub);
          if (res.changed) updates.push(res.frame);
        }
        if (updates.length > 0) {
          this.sendWsJson(client.ws, { type: 'batch', updates });
        }
        return;
      }

      case 'sub': {
        const id = Number(msg.id);
        const path = String(msg.path ?? '');
        if (!Number.isFinite(id) || !path) return;
        let decodedArgs: Record<string, unknown> = {};
        try {
          decodedArgs =
            (jsonToBackend(msg.args ?? {}) as Record<string, unknown>) ?? {};
        } catch (err) {
          this.sendWsJson(client.ws, {
            type: 'batch',
            updates: [{ id, ...serializeErrorPayload(err) }],
          });
          return;
        }
        const prev = client.subs.get(id);
        if (prev) {
          this.unindexSub(prev);
        }
        const sub: ActiveWsSubscription = {
          id,
          path,
          args: decodedArgs,
          indexEntry: null as unknown as IndexedSub,
          readSet: createEmptyReadSet(),
          lastPayloadJson: null,
        };
        sub.indexEntry = { client, sub };
        client.subs.set(id, sub);
        const { frame } = await this.evaluateSub(client, sub);
        this.sendWsJson(client.ws, { type: 'batch', updates: [frame] });
        return;
      }

      case 'unsub': {
        const id = Number(msg.id);
        const existing = client.subs.get(id);
        if (existing) {
          this.unindexSub(existing);
          client.subs.delete(id);
          client.pendingSubIds.delete(id);
        }
        return;
      }

      default:
        return;
    }
  }

  private scheduleInvalidations(writeSet: WriteSet): void {
    const touchedClients = new Set<ConnectedSyncClient>();
    const markSubDirty = (entry: IndexedSub): void => {
      if (entry.client.ws.readyState !== WebSocket.OPEN) return;
      entry.client.pendingSubIds.add(entry.sub.id);
      touchedClients.add(entry.client);
    };

    for (const table of writeSet.tables) {
      const subs = this.subsByTable.get(table);
      if (subs) {
        for (const entry of subs) markSubDirty(entry);
      }
    }

    for (const key of writeSet.indexKeys) {
      const subs = this.subsByIndexKey.get(key);
      if (subs) {
        for (const entry of subs) markSubDirty(entry);
      }
    }

    let sawAuthSessionDoc = false;
    for (const docKey of writeSet.docs) {
      const subs = this.subsByDoc.get(docKey);
      if (subs) {
        for (const entry of subs) markSubDirty(entry);
      }
      if (docKey.startsWith('authSessions:')) {
        sawAuthSessionDoc = true;
        const sid = docKey.slice('authSessions:'.length);
        const sessionClients = this.clientsBySessionId.get(sid);
        if (sessionClients) {
          for (const client of sessionClients) {
            if (client.ws.readyState !== WebSocket.OPEN) continue;
            client.pendingSessionCheck = true;
            touchedClients.add(client);
          }
        }
      }
    }

    if (writeSet.tables.has('authSessions') && !sawAuthSessionDoc) {
      for (const sessionClients of this.clientsBySessionId.values()) {
        for (const client of sessionClients) {
          if (client.ws.readyState !== WebSocket.OPEN) continue;
          client.pendingSessionCheck = true;
          touchedClients.add(client);
        }
      }
    }

    if (this.wildcardSubs.size > 0) {
      for (const entry of this.wildcardSubs) markSubDirty(entry);
    }

    for (const client of touchedClients) {
      if (!client.drainingInvalidations) {
        client.drainingInvalidations = true;
        this.enqueueClientOp(client, () => this.drainClientInvalidations(client));
      }
    }
  }

  private async drainClientInvalidations(
    client: ConnectedSyncClient,
  ): Promise<void> {
    try {
      while (
        (client.pendingSessionCheck || client.pendingSubIds.size > 0) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        const checkSession = client.pendingSessionCheck;
        client.pendingSessionCheck = false;
        const dirtySubIds = Array.from(client.pendingSubIds);
        client.pendingSubIds.clear();

        // Immediately evict identity if this client's `authSessions` row was deleted or expired.
        let sessionRevoked = false;
        if (checkSession && client.sessionId !== null) {
          if (!this.engine.isAuthSessionLive(client.sessionId)) {
            client.identity = null;
            this.setClientSessionId(client, null);
            sessionRevoked = true;
            this.sendWsJson(client.ws, {
              type: 'authError',
              reason: 'session_revoked',
            });
          }
        }

        if (client.subs.size === 0) continue;
        const updates: Record<string, unknown>[] = [];
        if (sessionRevoked) {
          for (const sub of client.subs.values()) {
            sub.lastPayloadJson = null;
            const res = await this.evaluateSub(client, sub);
            if (res.changed) updates.push(res.frame);
          }
        } else {
          for (const subId of dirtySubIds) {
            const sub = client.subs.get(subId);
            if (!sub) continue;
            const res = await this.evaluateSub(client, sub);
            if (res.changed) updates.push(res.frame);
          }
        }
        if (updates.length > 0) {
          this.sendWsJson(client.ws, { type: 'batch', updates });
        }
      }
    } finally {
      client.drainingInvalidations = false;
      if (
        (client.pendingSessionCheck || client.pendingSubIds.size > 0) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        client.drainingInvalidations = true;
        this.enqueueClientOp(client, () => this.drainClientInvalidations(client));
      }
    }
  }

  /** Attach directly to a standalone `http.Server` (for tests or dedicated port mode). */
  attachToServer(server: http.Server, publicOrigin?: string): void {
    server.on('request', (req, res) => {
      void this.tryHandleHttp(req, res, publicOrigin)
        .then((handled) => {
          if (!handled && !res.headersSent) {
            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Not found');
          }
        })
        .catch((err) => {
          this.onError?.('httpRequest', err);
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Internal server error');
          } else if (!res.destroyed) {
            res.destroy();
          }
        });
    });
    server.on('upgrade', (req, socket, head) => {
      try {
        if (!this.tryHandleUpgrade(req, socket, head)) {
          socket.destroy();
        }
      } catch (err) {
        this.onError?.('wsUpgrade', err);
        socket.destroy();
      }
    });
  }

  close(): void {
    this.unsubscribeEngineCommit();
    for (const c of this.clients) {
      try {
        c.ws.close();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
    this.subsByTable.clear();
    this.subsByIndexKey.clear();
    this.subsByDoc.clear();
    this.wildcardSubs.clear();
    this.clientsBySessionId.clear();
    this.wss.close();
  }
}
