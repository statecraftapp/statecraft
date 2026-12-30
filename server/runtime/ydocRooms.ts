// MIT-licensed in-memory binary Yjs room coordinator (`WS /api/yjs/:projectId`).
//
// Peers (browser tabs and the Rust sync daemon) exchange raw binary Yjs v1
// state-vector diffs (`0x01`) and incremental updates (`0x02`). The room
// coalesces persistence into `yjsUpdates` rows and stays synchronized with
// server-side log writes (`mcpWrite`, worker imports, compaction, rebases).
//
// Log generations. A project's log generation is the id of its oldest row
// (`readYjsGeneration`): compaction never removes it, a reset replaces it.
// Every peer reports the generation its doc was built from; the room refuses
// peers and flushes from an older generation and tells them to rebuild with a
// `{"type":"reset"}` control frame. That is what keeps content from before a
// rebase from being merged back into the new log.

import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import * as Y from 'yjs';
import type { UserIdentity } from './server.js';
import {
  formatIndexPartitionKey,
  type StatecraftSqliteEngine,
  type WriteSet,
} from './sqliteEngine.js';
import { SYNC_VERSION } from '../../backend/lib/syncVersion.js';
import { orderedFrames, visibleTransitions } from '../../backend/yjsSchema.js';

export const YJS_WS_OP_SYNC_STEP_1 = 0x01; // 0x01 || stateVectorBytes
export const YJS_WS_OP_UPDATE = 0x02; // 0x02 || updateBytes

const ORIGIN_DB_SYNC = Symbol('ydoc-room-db-sync');
const DEFAULT_FLUSH_DEBOUNCE_MS = 50;
const DEFAULT_IDLE_EVICT_MS = 60_000;
const DEFAULT_ACCESS_RECHECK_MS = 60_000;
const SAVE_RETRY_MS = 1000;
const MAX_YJS_WS_PAYLOAD = 32 * 1024 * 1024; // 32 MiB

/** Close code sent with a reset, so clients can tell it from a network drop. */
export const YJS_WS_CLOSE_RESET = 4000;
/** Close code sent when access is revoked or the project is gone. */
export const YJS_WS_CLOSE_FORBIDDEN = 4003;

export interface YDocRoomManagerOptions {
  engine: StatecraftSqliteEngine;
  verifyJwt: (bearer: string | null) => Promise<UserIdentity | null>;
  flushDebounceMs?: number;
  idleEvictMs?: number;
  accessRecheckMs?: number;
  onError?: (label: string, err: unknown) => void;
}

interface RoomPeer {
  readonly ws: WebSocket;
  readonly projectId: string;
  identity: UserIdentity | null;
  sessionId: string | null;
  clientId: string;
  authenticated: boolean;
  canWrite: boolean;
  opChain: Promise<void>;
}

interface RoomLogMeta {
  _id: string;
  _creationTime: number;
  clientId: string;
}

interface RoomLogResult {
  generation: string | null;
  metas: RoomLogMeta[];
  rows: Array<{ _id: string; bytes: ArrayBuffer }>;
}

interface RoomAccess {
  canRead: boolean;
  canWrite: boolean;
  isEmpty: boolean;
  projectExists: boolean;
  inTrash: boolean;
  workspaceId: string | null;
}

type FlushResult =
  | { status: 'ok'; updateId: string }
  | { status: 'missing' }
  | { status: 'stale' };

const MAX_FLUSH_RETRIES = 8;
const MAX_FLUSH_BACKOFF_MS = 30_000;

interface ActiveProjectRoom {
  readonly projectId: string;
  /** Unique per room instance; tags this room's own flushed rows. */
  readonly clientId: string;
  readonly partitionKey: string;
  doc: Y.Doc;
  detachObserver: () => void;
  readonly peers: Set<RoomPeer>;
  appliedDbIds: Set<string>;
  lastDbCreationTime: number;
  generation: string | null;
  hydrationPromise: Promise<void> | null;
  hydrated: boolean;
  pendingUpdates: Uint8Array[];
  flushTimer: ReturnType<typeof setTimeout> | null;
  flushPromise: Promise<void> | null;
  flushFailures: number;
  idleEvictTimer: ReturnType<typeof setTimeout> | null;
  selfWritingCount: number;
  /** Commits that touched the project row during this room's current save. */
  projectCommitsWhileSaving: number;
  /** `yjsUpdates` ids named in commits since the last sync (inserts, patches, deletes). */
  candidateIds: Set<string>;
  syncRunning: boolean;
  syncDirty: boolean;
  syncPromise: Promise<void> | null;
  accessRecheckRunning: boolean;
  accessRecheckDirty: boolean;
  /** In Trash: takes no more edits, and closes once everything is saved. */
  closing: boolean;
  closed: boolean;
}

function extractSessionId(identity: UserIdentity | null): string | null {
  if (!identity?.subject) return null;
  const parts = identity.subject.split('|');
  return parts.length >= 2 && parts[1] ? parts[1] : null;
}

function prefixFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength);
  out[0] = opcode;
  out.set(payload, 1);
  return out;
}

function toExactArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

export class YDocRoomManager {
  private readonly engine: StatecraftSqliteEngine;
  private readonly verifyJwt: (bearer: string | null) => Promise<UserIdentity | null>;
  private readonly flushDebounceMs: number;
  private readonly idleEvictMs: number;
  private readonly onError?: (label: string, err: unknown) => void;

  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, ActiveProjectRoom>();
  private readonly allPeers = new Set<RoomPeer>();
  private readonly unsubscribeCommit: () => void;
  private readonly accessRecheckTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(opts: YDocRoomManagerOptions) {
    this.engine = opts.engine;
    this.verifyJwt = opts.verifyJwt;
    this.flushDebounceMs = opts.flushDebounceMs ?? DEFAULT_FLUSH_DEBOUNCE_MS;
    this.idleEvictMs = opts.idleEvictMs ?? DEFAULT_IDLE_EVICT_MS;
    this.onError = opts.onError;

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_YJS_WS_PAYLOAD,
    });

    this.unsubscribeCommit = this.engine.onCommit((writeSet) => {
      this.handleEngineCommit(writeSet);
    });

    // Backstop: re-check every open room's access periodically, covering
    // changes the commit-driven re-check deliberately skips.
    this.accessRecheckTimer = setInterval(() => {
      for (const room of this.rooms.values()) {
        if (room.peers.size > 0) this.scheduleAccessRecheck(room);
      }
    }, opts.accessRecheckMs ?? DEFAULT_ACCESS_RECHECK_MS);
    this.accessRecheckTimer.unref?.();
  }

  /** Handle `WS /api/yjs/:projectId` HTTP upgrade requests. */
  tryHandleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): boolean {
    if (this.closed) return false;
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    const prefix = '/api/yjs/';
    if (!pathname.startsWith(prefix)) return false;
    let projectId: string;
    try {
      projectId = decodeURIComponent(pathname.slice(prefix.length)).trim();
    } catch {
      return false;
    }
    if (!projectId || projectId.includes('/')) return false;

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.handleConnection(ws, projectId);
    });
    return true;
  }

  /** True when a room for `projectId` holds edits not yet written to SQLite. */
  hasPendingEdits(projectId?: string): boolean {
    if (projectId !== undefined) {
      const room = this.rooms.get(projectId);
      return Boolean(room && (room.pendingUpdates.length > 0 || room.flushPromise));
    }
    for (const room of this.rooms.values()) {
      if (room.pendingUpdates.length > 0 || room.flushPromise) return true;
    }
    return false;
  }

  /**
   * Write any in-memory edits for `projectId` to SQLite now. Server-side
   * readers of the Yjs log call this first, so they never miss an edit that
   * is still inside the flush debounce window.
   */
  async flushProject(projectId: string): Promise<void> {
    const room = this.rooms.get(projectId);
    if (!room) return;
    await this.flushRoom(room);
  }

  /** Flush every room with pending edits. Cheap when nothing is pending. */
  async flushAll(): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const room of this.rooms.values()) {
      if (room.pendingUpdates.length > 0 || room.flushPromise) {
        pending.push(this.flushRoom(room));
      }
    }
    if (pending.length > 0) await Promise.allSettled(pending);
  }

  private getOrCreateRoom(projectId: string): ActiveProjectRoom {
    const existing = this.rooms.get(projectId);
    if (existing && !existing.closed) {
      if (existing.idleEvictTimer) {
        clearTimeout(existing.idleEvictTimer);
        existing.idleEvictTimer = null;
      }
      return existing;
    }

    const doc = new Y.Doc();
    const room: ActiveProjectRoom = {
      projectId,
      clientId: `ydoc-room:${randomBytes(6).toString('hex')}`,
      partitionKey: formatIndexPartitionKey('yjsUpdates', 'projectId', projectId),
      doc,
      detachObserver: () => {},
      peers: new Set(),
      appliedDbIds: new Set(),
      lastDbCreationTime: 0,
      generation: null,
      hydrationPromise: null,
      hydrated: false,
      pendingUpdates: [],
      flushTimer: null,
      flushPromise: null,
      flushFailures: 0,
      idleEvictTimer: null,
      selfWritingCount: 0,
      projectCommitsWhileSaving: 0,
      candidateIds: new Set(),
      syncRunning: false,
      syncDirty: false,
      syncPromise: null,
      accessRecheckRunning: false,
      accessRecheckDirty: false,
      closing: false,
      closed: false,
    };
    this.bindRoomDocObserver(room, doc);
    this.rooms.set(projectId, room);
    return room;
  }

  private bindRoomDocObserver(room: ActiveProjectRoom, doc: Y.Doc): void {
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      const frame = prefixFrame(YJS_WS_OP_UPDATE, update);
      for (const peer of room.peers) {
        if (!peer.authenticated || peer === origin) continue;
        this.sendBinary(peer.ws, frame);
      }
      if (origin !== ORIGIN_DB_SYNC) {
        room.pendingUpdates.push(update);
        this.scheduleFlush(room);
      }
    };
    doc.on('update', onUpdate);
    room.detachObserver = () => doc.off('update', onUpdate);
  }

  private async readRoomLog(
    projectId: string,
    opts: { since?: number; excludeClientId?: string } = {},
  ): Promise<RoomLogResult> {
    return this.engine.runQuery<RoomLogResult>(
      'yjsUpdates:readRoomLog',
      {
        projectId,
        ...(opts.since !== undefined && opts.since > 0 ? { since: opts.since } : {}),
        ...(opts.excludeClientId ? { excludeClientId: opts.excludeClientId } : {}),
      },
      { allowInternal: true },
    );
  }

  /** Replace the room's doc with exactly the rows in `log`. */
  private loadDocFromLog(room: ActiveProjectRoom, log: RoomLogResult): void {
    const byId = new Map(log.rows.map((r) => [r._id, r.bytes]));
    const applied = new Set<string>();
    let maxCt = 0;
    const doc = room.doc;
    for (const meta of log.metas) {
      const bytes = byId.get(meta._id);
      if (bytes) {
        Y.applyUpdate(doc, new Uint8Array(bytes), ORIGIN_DB_SYNC);
      }
      applied.add(meta._id);
      if (meta._creationTime > maxCt) maxCt = meta._creationTime;
    }
    room.appliedDbIds = applied;
    room.lastDbCreationTime = maxCt;
    room.generation = log.generation;
  }

  private async ensureRoomHydrated(room: ActiveProjectRoom): Promise<void> {
    if (room.hydrated) return;
    if (room.hydrationPromise) {
      await room.hydrationPromise;
      return;
    }
    const p = (async () => {
      const log = await this.readRoomLog(room.projectId);
      this.loadDocFromLog(room, log);
      room.hydrated = true;
    })();
    room.hydrationPromise = p;
    try {
      await p;
    } finally {
      room.hydrationPromise = null;
    }
  }

  private scheduleFlush(room: ActiveProjectRoom, delayMs = this.flushDebounceMs): void {
    if (this.closed || room.closed || room.flushTimer) return;
    room.flushTimer = setTimeout(() => {
      room.flushTimer = null;
      void this.flushRoom(room);
    }, delayMs);
    room.flushTimer.unref?.();
  }

  private async flushRoom(room: ActiveProjectRoom): Promise<void> {
    if (room.flushTimer) {
      clearTimeout(room.flushTimer);
      room.flushTimer = null;
    }
    // Serialize flushes; loop so edits queued during a flush are written too.
    while (room.flushPromise) {
      await room.flushPromise;
    }
    if (room.closed || room.pendingUpdates.length === 0) return;

    const batch = room.pendingUpdates;
    room.pendingUpdates = [];
    const merged = batch.length === 1 ? batch[0]! : Y.mergeUpdates(batch);
    const statesCount = orderedFrames(room.doc).length;
    const transitionsCount = visibleTransitions(room.doc).length;
    const generation = room.generation;

    const run = (async () => {
      room.selfWritingCount++;
      room.projectCommitsWhileSaving = 0;
      let result: FlushResult | null = null;
      try {
        result = await this.engine.runMutation<FlushResult>(
          'yjsUpdates:persistRoomFlush',
          {
            projectId: room.projectId,
            clientId: room.clientId,
            bytes: toExactArrayBuffer(merged),
            generation,
            statesCount,
            transitionsCount,
          },
          { allowInternal: true },
        );
      } catch (err) {
        // Re-queue at the front so no in-memory edit is lost on a transient error,
        // and schedule a retry with capped exponential backoff so persistent
        // failures cannot spin forever or pin idle rooms in memory.
        room.pendingUpdates.unshift(merged);
        room.flushFailures++;
        this.onError?.('ydocRoomFlush', err);
        if (room.flushFailures <= MAX_FLUSH_RETRIES) {
          const baseMs = Math.max(1000, this.flushDebounceMs);
          const delayMs = Math.min(
            MAX_FLUSH_BACKOFF_MS,
            baseMs * 2 ** (room.flushFailures - 1),
          );
          this.scheduleFlush(room, delayMs);
        }
        return;
      } finally {
        room.selfWritingCount = Math.max(0, room.selfWritingCount - 1);
        const own = result?.status === 'ok' ? 1 : 0;
        if (room.projectCommitsWhileSaving > own) this.scheduleAccessRecheck(room);
      }

      if (result.status === 'ok') {
        room.flushFailures = 0;
        room.appliedDbIds.add(result.updateId);
        if (room.generation === null) room.generation = result.updateId;
        return;
      }
      if (result.status === 'missing') {
        // The project was deleted: the edit has nowhere to go.
        this.closeRoom(room, 'project_deleted');
        return;
      }
      // `stale`. When the room hydrated an empty log (generation null) and
      // someone else seeded it meanwhile, these edits are ordinary concurrent
      // CRDT content: keep them, adopt the new generation, and flush again.
      if (generation === null) {
        room.pendingUpdates.unshift(merged);
        await this.runRoomSync(room);
        if (room.generation !== null) this.scheduleFlush(room);
        return;
      }
      // Otherwise the log was reset after these edits were made. They belong
      // to the old generation and are discarded; the sync rebuilds the room.
      room.candidateIds.add('__generation_check__');
      void this.runRoomSync(room);
    })();

    room.flushPromise = run;
    try {
      await run;
    } finally {
      if (room.flushPromise === run) room.flushPromise = null;
    }
  }

  private handleEngineCommit(writeSet: WriteSet): void {
    if (this.closed) return;

    // 1. Session revocation: deleted/expired sessions lose their sockets.
    if (writeSet.tables.has('authSessions')) {
      for (const peer of this.allPeers) {
        if (!peer.sessionId) continue;
        if (!this.engine.isAuthSessionLive(peer.sessionId)) {
          this.kickPeer(peer, 'session_revoked');
        }
      }
    }

    const membershipChanged =
      writeSet.tables.has('workspaceMembers') || writeSet.tables.has('workspaces');

    for (const room of this.rooms.values()) {
      if (room.closed) continue;

      // 2. Access changes: membership/role edits, or the project row changing
      // (deleted, moved to Trash or to another workspace). The room's own save
      // patches the project row, so commits during a save are counted here and
      // `flushRoom` checks access if there was one more than its own.
      const projectChanged = writeSet.docs.has(`projects:${room.projectId}`);
      if (projectChanged && room.selfWritingCount > 0) room.projectCommitsWhileSaving++;
      if (
        room.peers.size > 0 &&
        (membershipChanged || (projectChanged && room.selfWritingCount === 0))
      ) {
        this.scheduleAccessRecheck(room);
      }

      // 3. Log writes for this project (external appends, compaction, resets).
      if (!room.hydrated) continue;
      if (!writeSet.tables.has('yjsUpdates')) continue;
      if (writeSet.indexKeys.size > 0 && !writeSet.indexKeys.has(room.partitionKey)) {
        continue;
      }
      for (const key of writeSet.docs) {
        if (key.startsWith('yjsUpdates:')) room.candidateIds.add(key.slice('yjsUpdates:'.length));
      }
      void this.runRoomSync(room);
    }
  }

  /** Serialized, coalescing sync loop: at most one sync per room at a time. */
  private async runRoomSync(room: ActiveProjectRoom): Promise<void> {
    if (room.syncRunning) {
      room.syncDirty = true;
      return room.syncPromise ?? undefined;
    }
    room.syncRunning = true;
    const run = (async () => {
      try {
        do {
          room.syncDirty = false;
          const candidates = room.candidateIds;
          room.candidateIds = new Set();
          await this.syncRoomOnce(room, candidates);
        } while (room.syncDirty && !room.closed && !this.closed);
      } catch (err) {
        this.onError?.('ydocRoomDbSync', err);
      } finally {
        room.syncRunning = false;
        room.syncPromise = null;
      }
    })();
    room.syncPromise = run;
    return run;
  }

  private async syncRoomOnce(
    room: ActiveProjectRoom,
    candidates: Set<string>,
  ): Promise<void> {
    if (this.closed || room.closed || !room.hydrated) return;

    // Incremental: only rows newer than the watermark, and no bytes for the
    // room's own rows (already in the doc).
    const inc = await this.readRoomLog(room.projectId, {
      since: room.lastDbCreationTime,
      excludeClientId: room.clientId,
    });
    if (room.closed) return;

    if (inc.generation !== room.generation) {
      if (room.generation !== null) {
        // The log was reset: drop the old doc and everything pending.
        await this.resetRoom(room);
        return;
      }
      // The room hydrated an empty log and someone else seeded it. Nothing
      // to discard: adopt the generation and merge the seed below.
      room.generation = inc.generation;
    }

    const byId = new Map(inc.rows.map((r) => [r._id, r.bytes]));
    const listed = new Set<string>();
    let contiguous = true;
    let watermark = room.lastDbCreationTime;
    for (const meta of inc.metas) {
      listed.add(meta._id);
      const own = meta.clientId === room.clientId;
      if (own || room.appliedDbIds.has(meta._id)) {
        room.appliedDbIds.add(meta._id);
        if (contiguous) watermark = Math.max(watermark, meta._creationTime);
        continue;
      }
      const bytes = byId.get(meta._id);
      if (!bytes) {
        // Read budget truncated the batch: stop advancing and retry.
        contiguous = false;
        room.syncDirty = true;
        continue;
      }
      Y.applyUpdate(room.doc, new Uint8Array(bytes), ORIGIN_DB_SYNC);
      room.appliedDbIds.add(meta._id);
      if (contiguous) watermark = Math.max(watermark, meta._creationTime);
    }
    room.lastDbCreationTime = watermark;

    // A named row that is neither newly listed nor already applied was patched or
    // deleted below the watermark: compaction merged rows (possibly including
    // one never synced). Re-read the whole log once; Yjs makes re-applying
    // known content a no-op, and the read prunes ids that no longer exist.
    candidates.delete('__generation_check__');
    let needFull = false;
    for (const id of candidates) {
      if (!listed.has(id)) {
        needFull = true;
        break;
      }
    }
    if (!needFull) return;

    const full = await this.readRoomLog(room.projectId);
    if (room.closed) return;
    if (full.generation !== room.generation && room.generation !== null) {
      await this.resetRoom(room, full);
      return;
    }
    const fullById = new Map(full.rows.map((r) => [r._id, r.bytes]));
    const current = new Set<string>();
    let maxCt = 0;
    for (const meta of full.metas) {
      current.add(meta._id);
      if (meta._creationTime > maxCt) maxCt = meta._creationTime;
      const bytes = fullById.get(meta._id);
      if (bytes) Y.applyUpdate(room.doc, new Uint8Array(bytes), ORIGIN_DB_SYNC);
    }
    room.appliedDbIds = current;
    room.generation = full.generation;
    room.lastDbCreationTime = Math.max(room.lastDbCreationTime, maxCt);
  }

  /**
   * The log was reset under the room. Discard the doc, pending edits and the
   * flush timer, load the new generation, and make every peer rebuild.
   */
  private async resetRoom(room: ActiveProjectRoom, log?: RoomLogResult): Promise<void> {
    if (room.flushTimer) {
      clearTimeout(room.flushTimer);
      room.flushTimer = null;
    }
    room.pendingUpdates = [];
    const fresh = log ?? (await this.readRoomLog(room.projectId));
    if (room.closed) return;
    room.detachObserver();
    room.doc.destroy();
    room.doc = new Y.Doc();
    // Load before binding the observer so loading does not queue a flush.
    this.loadDocFromLog(room, fresh);
    this.bindRoomDocObserver(room, room.doc);
    for (const peer of [...room.peers]) {
      this.sendJson(peer.ws, { type: 'reset', generation: room.generation });
      this.detachPeer(peer, YJS_WS_CLOSE_RESET, 'reset');
    }
  }

  private scheduleAccessRecheck(room: ActiveProjectRoom): void {
    if (room.accessRecheckRunning) {
      room.accessRecheckDirty = true;
      return;
    }
    room.accessRecheckRunning = true;
    void (async () => {
      try {
        do {
          room.accessRecheckDirty = false;
          await this.recheckRoomAccess(room);
        } while (room.accessRecheckDirty && !room.closed && !this.closed);
      } catch (err) {
        this.onError?.('ydocRoomAccessRecheck', err);
      } finally {
        room.accessRecheckRunning = false;
      }
    })();
  }

  private async recheckRoomAccess(room: ActiveProjectRoom): Promise<void> {
    // The project may have been restored since the last check.
    room.closing = false;
    for (const peer of [...room.peers]) {
      if (room.closed) return;
      if (!peer.authenticated || !peer.identity) continue;
      const access = await this.engine.runQuery<RoomAccess>(
        'yjsUpdates:roomAccessForProject',
        { projectId: room.projectId },
        { allowInternal: true, identity: peer.identity },
      );
      if (!access.projectExists) {
        this.closeRoom(room, 'project_deleted');
        return;
      }
      if (access.inTrash) {
        await this.saveAndClose(room);
        return;
      }
      if (!access.canRead) {
        this.kickPeer(peer, 'forbidden');
        continue;
      }
      if (peer.canWrite !== access.canWrite) {
        peer.canWrite = access.canWrite;
        this.sendJson(peer.ws, { type: 'access', canWrite: access.canWrite });
      }
    }
  }

  /**
   * The project is in Trash. Save what the room holds, then close it, so a
   * restore brings back every edit. If a save fails, or another edit arrives,
   * keep the room and check again.
   */
  private async saveAndClose(room: ActiveProjectRoom): Promise<void> {
    // Edits that have already arrived still count.
    await Promise.all([...room.peers].map((peer) => peer.opChain));
    room.closing = true;
    await this.flushRoom(room);
    if (room.closed) return;
    if (room.pendingUpdates.length > 0) {
      setTimeout(() => this.scheduleAccessRecheck(room), SAVE_RETRY_MS).unref?.();
      return;
    }
    this.closeRoom(room, 'project_in_trash');
  }

  /** Remove `peer` from its room without closing anything else. */
  private detachPeer(peer: RoomPeer, closeCode: number, reason: string): void {
    peer.authenticated = false;
    peer.canWrite = false;
    const room = this.rooms.get(peer.projectId);
    room?.peers.delete(peer);
    try {
      peer.ws.close(closeCode, reason);
    } catch {
      // ignore
    }
  }

  private kickPeer(
    peer: RoomPeer,
    reason: 'session_revoked' | 'forbidden' | 'project_deleted' | 'project_in_trash',
  ): void {
    peer.identity = null;
    peer.sessionId = null;
    this.sendJson(peer.ws, { type: 'authError', reason });
    this.detachPeer(peer, YJS_WS_CLOSE_FORBIDDEN, reason);
  }

  /** Tear a room down: kick every peer and drop all unwritten state. */
  private closeRoom(room: ActiveProjectRoom, reason: 'project_deleted' | 'project_in_trash'): void {
    if (room.closed) return;
    room.closed = true;
    if (room.flushTimer) clearTimeout(room.flushTimer);
    if (room.idleEvictTimer) clearTimeout(room.idleEvictTimer);
    room.flushTimer = null;
    room.idleEvictTimer = null;
    room.pendingUpdates = [];
    for (const peer of [...room.peers]) this.kickPeer(peer, reason);
    room.detachObserver();
    room.doc.destroy();
    if (this.rooms.get(room.projectId) === room) this.rooms.delete(room.projectId);
  }

  private handleConnection(ws: WebSocket, projectId: string): void {
    const peer: RoomPeer = {
      ws,
      projectId,
      identity: null,
      sessionId: null,
      clientId: 'peer',
      authenticated: false,
      canWrite: false,
      opChain: Promise.resolve(),
    };
    this.allPeers.add(peer);

    const enqueue = (fn: () => Promise<void>) => {
      const run = async () => {
        if (peer.ws.readyState !== WebSocket.OPEN) return;
        try {
          await fn();
        } catch (err) {
          this.onError?.('ydocRoomPeerOp', err);
        }
      };
      peer.opChain = peer.opChain.then(run, run);
    };

    ws.on('message', (data: RawData, isBinary: boolean) => {
      enqueue(() => this.handlePeerMessage(peer, data, isBinary));
    });

    const onDisconnect = () => {
      this.allPeers.delete(peer);
      const room = this.rooms.get(projectId);
      if (!room) return;
      room.peers.delete(peer);
      if (room.peers.size === 0 && !room.closed) {
        void this.flushRoom(room);
        const scheduleIdleEvict = () => {
          if (room.idleEvictTimer || this.closed || room.closed) return;
          room.idleEvictTimer = setTimeout(() => {
            room.idleEvictTimer = null;
            if (room.closed || this.closed || room.peers.size > 0) return;
            const hasRetryablePending =
              room.pendingUpdates.length > 0 && room.flushFailures <= MAX_FLUSH_RETRIES;
            if (!hasRetryablePending && !room.flushPromise) {
              room.closed = true;
              room.detachObserver();
              room.doc.destroy();
              if (this.rooms.get(projectId) === room) this.rooms.delete(projectId);
            } else {
              // Flush is still in flight or retrying; re-check once idle.
              scheduleIdleEvict();
            }
          }, this.idleEvictMs);
          room.idleEvictTimer.unref?.();
        };
        scheduleIdleEvict();
      }
    };

    ws.on('close', onDisconnect);
    ws.on('error', onDisconnect);
  }

  private async handlePeerMessage(
    peer: RoomPeer,
    raw: RawData,
    isBinary: boolean,
  ): Promise<void> {
    if (!isBinary) {
      let msg: Record<string, unknown>;
      try {
        const text =
          typeof raw === 'string'
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString('utf8')
              : Buffer.from(raw as ArrayBuffer).toString('utf8');
        msg = JSON.parse(text);
      } catch {
        return;
      }

      if (msg.type === 'ping') {
        this.sendJson(peer.ws, { type: 'pong' });
        return;
      }

      if (msg.type === 'flush') {
        const room = this.rooms.get(peer.projectId);
        if (room && peer.authenticated) {
          await this.flushRoom(room);
        }
        this.sendJson(peer.ws, { type: 'flushAck' });
        return;
      }

      if (msg.type === 'auth') {
        await this.handleAuth(peer, msg);
      }
      return;
    }

    // Binary Yjs sync frames require prior authentication.
    if (!peer.authenticated) return;
    const room = this.rooms.get(peer.projectId);
    if (!room || room.closed || !room.hydrated || !room.peers.has(peer)) return;

    const buf = Buffer.isBuffer(raw)
      ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
      : raw instanceof ArrayBuffer
        ? new Uint8Array(raw)
        : Array.isArray(raw)
          ? new Uint8Array(Buffer.concat(raw))
          : new Uint8Array(raw as Uint8Array);
    if (buf.byteLength < 1) return;

    const opcode = buf[0];
    const payload = buf.subarray(1);

    if (opcode === YJS_WS_OP_SYNC_STEP_1) {
      const diff =
        payload.byteLength > 0
          ? Y.encodeStateAsUpdate(room.doc, payload)
          : Y.encodeStateAsUpdate(room.doc);
      this.sendBinary(peer.ws, prefixFrame(YJS_WS_OP_UPDATE, diff));
      return;
    }

    if (opcode === YJS_WS_OP_UPDATE) {
      if (!peer.canWrite || payload.byteLength === 0) return;
      Y.applyUpdate(room.doc, payload, peer);
    }
  }

  private async handleAuth(peer: RoomPeer, msg: Record<string, unknown>): Promise<void> {
    const token = typeof msg.token === 'string' && msg.token ? msg.token : null;
    const reqId = typeof msg.reqId === 'number' ? msg.reqId : undefined;
    // `undefined`/absent: a fresh peer with no doc yet. `null`: a doc built
    // from an empty log. A string: the generation the peer's doc came from.
    const peerGeneration =
      typeof msg.generation === 'string' ? msg.generation : msg.generation === null ? null : undefined;
    if (typeof msg.clientId === 'string' && msg.clientId) {
      peer.clientId = msg.clientId;
    }
    // An older app or sync. `forbidden` stops it without asking it to rebuild,
    // which would throw away edits it has not sent.
    if (typeof msg.syncVersion !== 'number' || msg.syncVersion < SYNC_VERSION) {
      this.sendJson(peer.ws, { type: 'authError', reason: 'forbidden', hint: 'old-version', reqId });
      this.detachPeer(peer, YJS_WS_CLOSE_FORBIDDEN, 'old-version');
      return;
    }
    const id = await this.verifyJwt(token);
    if (!id) {
      peer.identity = null;
      peer.sessionId = null;
      peer.authenticated = false;
      peer.canWrite = false;
      this.sendJson(peer.ws, { type: 'authError', reason: 'token_expired', reqId });
      return;
    }

    const access = await this.engine.runQuery<RoomAccess>(
      'yjsUpdates:roomAccessForProject',
      { projectId: peer.projectId },
      { allowInternal: true, identity: id },
    );
    if (!access.canRead) {
      peer.identity = null;
      peer.sessionId = null;
      peer.authenticated = false;
      peer.canWrite = false;
      this.sendJson(peer.ws, {
        type: 'authError',
        reason: access.inTrash
          ? 'project_in_trash'
          : access.projectExists
            ? 'forbidden'
            : 'project_deleted',
        reqId,
      });
      this.detachPeer(peer, YJS_WS_CLOSE_FORBIDDEN, 'forbidden');
      return;
    }

    const room = this.getOrCreateRoom(peer.projectId);
    await this.ensureRoomHydrated(room);
    // Pick up any log write that landed between hydration and now.
    if (room.syncPromise) await room.syncPromise;

    // The project was deleted while this peer was joining.
    if (room.closed || room.closing) {
      this.sendJson(peer.ws, { type: 'authError', reason: 'project_in_trash', reqId });
      this.detachPeer(peer, YJS_WS_CLOSE_FORBIDDEN, 'project_in_trash');
      return;
    }

    // A peer whose doc came from a different generation holds content from
    // before a reset; it must rebuild before it may exchange updates.
    if (typeof peerGeneration === 'string' && peerGeneration !== room.generation) {
      this.sendJson(peer.ws, { type: 'reset', generation: room.generation, reqId });
      this.detachPeer(peer, YJS_WS_CLOSE_RESET, 'reset');
      return;
    }

    // Peer may have disconnected while JWT verification, access checks, or room
    // hydration were in flight. Adding it now would leak it in `room.peers`
    // forever because `onDisconnect` already fired.
    if (!this.allPeers.has(peer) || peer.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const wasAuthenticated = peer.authenticated && room.peers.has(peer);
    peer.identity = id;
    peer.sessionId = extractSessionId(id);
    peer.authenticated = true;
    peer.canWrite = access.canWrite;
    room.peers.add(peer);

    const roomIsEmpty =
      room.generation === null && room.appliedDbIds.size === 0 && room.pendingUpdates.length === 0;

    this.sendJson(peer.ws, {
      type: 'authAck',
      ok: true,
      canWrite: access.canWrite,
      isEmpty: roomIsEmpty,
      generation: room.generation,
      now: Date.now(),
      reqId,
    });

    // Initiate the mutual state-vector handshake on initial room join.
    if (!wasAuthenticated) {
      // A delete after the check above, with nobody in the room, went unseen.
      this.scheduleAccessRecheck(room);
      const sv = Y.encodeStateVector(room.doc);
      this.sendBinary(peer.ws, prefixFrame(YJS_WS_OP_SYNC_STEP_1, sv));
    }
  }

  private sendJson(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore closed socket
    }
  }

  private sendBinary(ws: WebSocket, frame: Uint8Array): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(frame, { binary: true });
    } catch {
      // ignore closed socket
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeCommit();
    clearInterval(this.accessRecheckTimer);

    const flushes: Promise<void>[] = [];
    for (const room of this.rooms.values()) {
      if (room.idleEvictTimer) {
        clearTimeout(room.idleEvictTimer);
        room.idleEvictTimer = null;
      }
      if (room.flushTimer) {
        clearTimeout(room.flushTimer);
        room.flushTimer = null;
      }
      flushes.push(this.flushRoom(room));
    }
    await Promise.allSettled(flushes);

    for (const peer of this.allPeers) {
      try {
        peer.ws.close();
      } catch {
        // ignore
      }
    }
    this.allPeers.clear();

    for (const room of this.rooms.values()) {
      room.closed = true;
      room.detachObserver();
      room.doc.destroy();
    }
    this.rooms.clear();
    this.wss.close();
  }
}
