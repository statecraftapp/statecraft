import { useEffect, useRef, useState } from 'react'
import * as Y from 'yjs'
import { useAuthToken, useBackend, useMutation, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import type { Project } from '../types'
import { ORIGIN_ADD_FRAME_FROM_CANVAS } from './frameTrash'
import { ORIGIN_FROM_CANVAS, ORIGIN_REMOTE, ORIGIN_SEED, seedYDocFromProject } from './yjsSchema'
import { subscribeCanvasPorts, type CanvasBridgePorts } from '../bridge/parentBridge'
import { translateError } from '../utils/errorMessages'
import { onPortMessage, postOnPort, type DocPortMessage } from '../bridge/protocol'
import { chunk, YJS_BYTES_CHUNK_SIZE } from './chunk'
import { setServerTime } from './serverClock'
import { SYNC_VERSION } from '../../backend/lib/syncVersion'

const FLUSH_MS = 100
const YJS_WS_OP_SYNC_STEP_1 = 0x01
const YJS_WS_OP_UPDATE = 0x02

function toYjsRoomWebSocketUrl(httpBaseUrl: string, projectId: string): string {
  const trimmed = httpBaseUrl.replace(/\/+$/, '')
  const wsBase = trimmed.startsWith('https://')
    ? `wss://${trimmed.slice('https://'.length)}`
    : trimmed.startsWith('http://')
      ? `ws://${trimmed.slice('http://'.length)}`
      : trimmed
  return `${wsBase}/api/yjs/${encodeURIComponent(projectId)}`
}

function prefixYjsBinaryFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + payload.byteLength)
  out[0] = opcode
  out.set(payload, 1)
  return out
}

function u8ToBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength)
  copy.set(u8)
  return copy.buffer
}

type YjsBytesRow = {
  _id: Id<'yjsUpdates'>
  clientId: string
  kind: 'update' | 'snapshot'
  bytes: ArrayBuffer
}

/**
 * Fetch `getBytes` for a (possibly large) id list across multiple queries, so
 * no single Backend query exceeds the 16 MB per-execution read budget. Fetch
 * order doesn't matter, since callers apply updates in `metas` (creation)
 * order.
 */
async function fetchBytesChunked(
  backend: ReturnType<typeof useBackend>,
  ids: Id<'yjsUpdates'>[],
): Promise<YjsBytesRow[]> {
  const out: YjsBytesRow[] = []
  for (const slice of chunk(ids, YJS_BYTES_CHUNK_SIZE)) {
    const rows = await backend.query(api.yjsUpdates.getBytes, { ids: slice, syncVersion: SYNC_VERSION })
    for (const r of rows) out.push(r as YjsBytesRow)
  }
  return out
}

/**
 * The furthest `_creationTime` it is safe to advance the `since` watermark to.
 *
 * This is the longest contiguous prefix of `metas` (creation order) that we
 * have actually applied. It is neither the maximum applied time nor the
 * maximum of what was listed.
 *
 * Taking the max of the listed metas was wrong in two ways (issue #266).
 * `getBytes` truncates when a batch would exceed its read budget and returns a
 * short list, and a chunk can fail outright; either way some listed ids are
 * never applied. Advancing past them put those rows permanently behind
 * `since`, so they were never listed again and their content was lost with no
 * error anywhere.
 *
 * Contiguous rather than maximal because a gap must not be stepped over: if an
 * older row is missing and a newer one applied, stopping at the gap costs one
 * re-list of a few rows on the next poll and cannot lose an update.
 */
function safeSinceFrom(
  metas: { _id: Id<'yjsUpdates'>; _creationTime: number }[],
  applied: Set<string>,
): number | null {
  const ordered = [...metas].sort((a, b) => a._creationTime - b._creationTime)
  let watermark: number | null = null
  for (const m of ordered) {
    if (!applied.has(m._id)) break
    watermark = m._creationTime
  }
  return watermark
}

interface Options {
  projectId: Id<'projects'> | null
  seedProject: Project | null
}

/**
 * Open and maintain a Y.Doc for a project, synced through Backend.
 *
 * Sync:
 *  - Open: imperative fetch of the whole log, in chunks.
 *  - Live: subscribe to `listIdsForProject` from the `since` watermark and
 *    apply incoming updates. Our own appends come back and are skipped.
 *  - Compaction runs on the server (`backend/yjsCompaction.ts`).
 */
export function useProjectYDoc({ projectId, seedProject }: Options): Y.Doc | null {
  const backend = useBackend()
  const authToken = useAuthToken()
  const authTokenRef = useRef<string | null>(authToken)
  authTokenRef.current = authToken
  const [ydoc, setYDoc] = useState<Y.Doc | null>(null)
  const ydocRef = useRef<Y.Doc | null>(null)
  const roomWsRef = useRef<WebSocket | null>(null)
  const roomWsAuthedRef = useRef(false)
  const [roomWsLive, setRoomWsLive] = useState(false)
  const appliedIdsRef = useRef<Set<string>>(new Set())
  const fetchingIdsRef = useRef<Set<string>>(new Set())
  const pendingRef = useRef<Uint8Array[]>([])
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const phaseRef = useRef<'idle' | 'loading' | 'seeding' | 'ready'>('idle')
  const clientIdRef = useRef<string>('')
  if (!clientIdRef.current) clientIdRef.current = crypto.randomUUID()
  const compactingRef = useRef(false)
  // The log generation (oldest row id) the live doc was built from. `undefined`
  // until loaded; `null` when built from an empty log or this tab's own seed (adopted
  // from the server's watermark once known). Writes carry it so the server can
  // refuse content from before a log reset.
  const generationRef = useRef<string | null | undefined>(undefined)
  // Bumped to throw the doc away and rebuild it from the current log, after a
  // reset (`rebaseFramework`) replaced the log under this tab.
  const [reloadNonce, setReloadNonce] = useState(0)
  const requestRebuildRef = useRef<() => void>(() => {})
  requestRebuildRef.current = () => setReloadNonce((n) => n + 1)
  const isStaleGenerationError = (err: unknown) =>
    /stale-generation/.test(err instanceof Error ? err.message : String(err ?? ''))

  const append = useMutation(api.yjsUpdates.append)
  const seedIfEmpty = useMutation(api.yjsUpdates.seedIfEmpty)
  // Server-side "seed the log from the stored body if the log is empty"
  // (issue #196). The client never reads the body itself. This mutation
  // encodes it into a `kind:'snapshot'` row with the same `seedYDocFromProject`
  // machinery, idempotently. Used to self-heal a legacy project whose log is
  // still empty (opened before `migrateSeedYjsLog` ran) so it lands on its real
  // content instead of a blank canvas.
  const seedFromBody = useMutation(api.projects.seedYjsFromBodyIfEmpty)
  // Collab paths are silent for the user (background sync), but route errors
  // through the translator for consistent log-line codes.
  const logCollabError = (label: string, err: unknown) => {
    const translated = translateError(err)
    console.error(`[collab] ${label}`, translated.code, err)
  }

  // Max `_creationTime` we've applied. Fed back into the reactive
  // `listIdsForProject` query as `since`, so the server performs an
  // indexed range scan and idle re-runs read zero rows. Without this,
  // every reactive re-run reads every row's `bytes` blob for the project,
  // which was the source of the 100 MB/morning read-bandwidth spike.
  const [sinceTs, setSinceTs] = useState<number | undefined>(undefined)

  // --- Reset on project switch ---
  useEffect(() => {
    const prev = ydocRef.current
    if (prev) prev.destroy()
    ydocRef.current = null
    appliedIdsRef.current = new Set()
    fetchingIdsRef.current = new Set()
    pendingRef.current = []
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    phaseRef.current = 'idle'
    compactingRef.current = false
    generationRef.current = undefined
    roomWsAuthedRef.current = false
    setRoomWsLive(false)
    if (roomWsRef.current) {
      try {
        roomWsRef.current.close()
      } catch {
        // ignore
      }
      roomWsRef.current = null
    }
    setSinceTs(undefined)
    setYDoc(null)
  }, [projectId, reloadNonce])

  // Refs for the local-update handler.
  const appendRef = useRef(append)
  useEffect(() => { appendRef.current = append }, [append])

  // Wire the ydoc's local-update handler: streams raw binary frames over
  // `WS /api/yjs/:projectId` immediately when connected (`<5ms`, zero base64),
  // falling back to batched `yjsUpdates:append` mutations only while offline.
  const attachLocalHandler = (doc: Y.Doc, pid: Id<'projects'>) => {
    doc.on('update', (bytes: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_REMOTE || origin === ORIGIN_SEED) return
      const ws = roomWsRef.current
      if (ws && ws.readyState === WebSocket.OPEN && roomWsAuthedRef.current) {
        try {
          ws.send(prefixYjsBinaryFrame(YJS_WS_OP_UPDATE, bytes))
          return
        } catch {
          // Fall through to pending buffer on transient send error
        }
      }
      pendingRef.current.push(bytes)
      if (flushTimerRef.current) return
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null
        if (pendingRef.current.length === 0) return
        const merged = Y.mergeUpdates(pendingRef.current)
        pendingRef.current = []
        const liveWs = roomWsRef.current
        if (liveWs && liveWs.readyState === WebSocket.OPEN && roomWsAuthedRef.current) {
          try {
            liveWs.send(prefixYjsBinaryFrame(YJS_WS_OP_UPDATE, merged))
            return
          } catch {
            // Fall through to HTTP append
          }
        }
        appendRef.current({
          projectId: pid,
          clientId: clientIdRef.current,
          bytes: u8ToBuffer(merged),
          syncVersion: SYNC_VERSION,
          ...(typeof generationRef.current === 'string'
            ? { generation: generationRef.current as Id<'yjsUpdates'> }
            : {}),
        }).catch((err) => {
          if (isStaleGenerationError(err)) {
            // The log was reset under this tab: these edits belong to the old
            // content. Rebuild from the current log instead of retrying.
            requestRebuildRef.current()
            return
          }
          logCollabError('append', err)
        })
      }, FLUSH_MS)
    })
  }

  // --- Initial load: one imperative fetch, then idle (solo) or subscribe (collab) ---
  useEffect(() => {
    if (!projectId) return
    if (phaseRef.current !== 'idle') return

    let cancelled = false
    phaseRef.current = 'loading'

    ;(async () => {
      // Build the live editor doc from the project's persisted update log.
      // Shared by the existing-project path and the seed race-loser path
      // (`seedIfEmpty` reported another client seeded first). Applying the
      // canonical bytes makes the live doc a causal descendant of what's in
      // Backend, so subsequent local writes are successors of the seed rather
      // than concurrent writes that Yjs would resolve by a random clientId
      // coin-flip (the "design system reverts to Plain HTML" bug).
      const buildLiveDocFromMetas = async (
        metaRows: { _id: Id<'yjsUpdates'>; _creationTime: number }[],
      ): Promise<void> => {
        const ids = metaRows.map((m) => m._id)
        for (const id of ids) fetchingIdsRef.current.add(id)
        const rows = await fetchBytesChunked(backend, ids)
        if (cancelled) return
        const byId = new Map(rows.map((r) => [r._id, r] as const))
        const doc = new Y.Doc()
        let maxTs = 0
        for (const meta of metaRows) {
          const row = byId.get(meta._id)
          fetchingIdsRef.current.delete(meta._id)
          if (!row) continue
          try {
            Y.applyUpdate(doc, new Uint8Array(row.bytes), ORIGIN_REMOTE)
            appliedIdsRef.current.add(row._id)
            if (meta._creationTime > maxTs) maxTs = meta._creationTime
          } catch (err) {
            console.error('Failed to apply yjs update', row._id, err)
          }
        }
        attachLocalHandler(doc, projectId)
        // The log is listed oldest first, so the first row is its generation.
        const ordered = [...metaRows].sort((a, b) => a._creationTime - b._creationTime)
        generationRef.current = ordered[0]?._id ?? null
        ydocRef.current = doc
        phaseRef.current = 'ready'
        if (maxTs > 0) setSinceTs(maxTs)
        setYDoc(doc)
      }

      try {
        const metas = await backend.query(api.yjsUpdates.listIdsForProject, {
          projectId,
          syncVersion: SYNC_VERSION,
        })
        if (cancelled) return

        if (metas.length === 0) {
          // Empty project log. Since issue #196 every project is seeded with a
          // non-empty log at creation (`create`/`mintProjectForRun`/`rebaseFramework`
          // all seed synchronously server-side) and legacy rows were backfilled
          // by `projects:migrateSeedYjsLog`, so a persisted project normally
          // lands in the non-empty path below. This branch fires only for a
          // project whose log hasn't been seeded yet: a legacy row opened
          // before the migration ran, or a project this tab just created before
          // its server seed propagated. This path must always terminate `ready`
          // with a Y.Doc and never stay idle. The collab subscription is gated
          // on `ydoc` being truthy, so an idle exit is unrecoverable without a
          // full reload. The body is never read client-side. We heal via the
          // server-side `seedFromBody`, then fall back to an empty doc.
          phaseRef.current = 'seeding'

          // Prefer an in-memory seed if the caller handed us one (a project this
          // tab just created locally). The sole call site passes null today, so
          // the server-side heal below is the normal path.
          const seed: Project | null = seedProject

          if (!seed) {
            // Self-heal from the stored body on the server. `seedFromBody`
            // encodes the body into the log (idempotently, a no-op if any row
            // already exists) so a legacy empty-log project shows its real
            // content rather than a blank canvas, without the client ever
            // reading the body. Wrap in a local try/catch: it throws for
            // read-only viewers, and letting that
            // bubble to the outer catch would re-introduce the idle-forever
            // regression.
            let healed = false
            try {
              await seedFromBody({ projectId })
              healed = true
            } catch (err) {
              logCollabError('seedYjsFromBodyIfEmpty', err)
            }
            if (cancelled) return
            if (healed) {
              // A non-throwing return guarantees the log now has ≥1 row (an
              // inserted snapshot, or a pre-existing row under a race). Build
              // from the canonical bytes so the live doc is a causal descendant
              // of whatever actually landed, with no clientId coin-flip.
              const canonical = await backend.query(
                api.yjsUpdates.listIdsForProject,
                { projectId, syncVersion: SYNC_VERSION },
              )
              if (cancelled) return
              if (canonical.length > 0) {
                await buildLiveDocFromMetas(canonical)
                return
              }
            }
            // The heal threw (a viewer), so fall through to a
            // local empty-doc fallback and still reach `ready`. Because
            // `seedFromBody` and `seedIfEmpty` share the same editor
            // auth, an editor who could seed already healed above and never
            // reaches here. This path therefore never persists an empty
            // snapshot over a legacy body, which would strand it from
            // `migrateSeedYjsLog`.
          }

          // Empty-doc fallback, which is also the `seedProject` path. Encode
          // the seed doc (empty when `seedProject` is null) and persist it.
          const seedDoc = new Y.Doc()
          if (seed) seedYDocFromProject(seedDoc, seed)
          const bytes = Y.encodeStateAsUpdate(seedDoc)
          seedDoc.destroy()
          const seedResult = await seedIfEmpty({
            projectId,
            clientId: clientIdRef.current,
            bytes: u8ToBuffer(bytes),
            syncVersion: SYNC_VERSION,
          }).catch((err) => {
            logCollabError('seedIfEmpty', err)
            return null
          })
          if (cancelled) return

          if (seedResult?.seeded === false) {
            // Another writer (a second tab / the daemon / the heal above under a
            // race) seeded first between our listIds read and this mutation. Our
            // local bytes aren't canonical, so build the live doc from whatever
            // actually landed and stay a causal descendant of the persisted log.
            const canonical = await backend.query(
              api.yjsUpdates.listIdsForProject,
              { projectId, syncVersion: SYNC_VERSION },
            )
            if (cancelled) return
            if (canonical.length > 0) {
              await buildLiveDocFromMetas(canonical)
              return
            }
          }

          // We own the seed (seeded === true), or seedIfEmpty failed and the
          // log is still empty (a viewer with a local-only empty doc). Build the
          // live doc by applying the exact bytes we just persisted, rather than
          // by independently re-seeding. A re-seed gives the live doc a fresh
          // random Yjs clientId, which makes the onboarding design-system swap
          // concurrent with the seed's value and lets Yjs resolve the conflict
          // by clientId. That coin-flip intermittently reverts the project to
          // Plain HTML. Applying the bytes makes the doc a causal descendant,
          // so later writes win deterministically.
          const doc = new Y.Doc()
          Y.applyUpdate(doc, bytes, ORIGIN_SEED)
          attachLocalHandler(doc, projectId)
          ydocRef.current = doc
          phaseRef.current = 'ready'
          setYDoc(doc)
          return
        }

        // Non-empty log: build the doc from the persisted updates.
        await buildLiveDocFromMetas(metas)
      } catch (err) {
        console.error('useProjectYDoc init failed', err)
        phaseRef.current = 'idle'
      }
    })()

    return () => {
      cancelled = true
    }
  }, [projectId, seedProject, backend, seedIfEmpty, seedFromBody, reloadNonce])

  // --- Native binary room sync (`WS /api/yjs/:projectId`) ---
  useEffect(() => {
    if (!projectId || !ydoc) return
    if (typeof WebSocket === 'undefined') return
    const doc = ydoc
    let disposed = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let pingTimer: ReturnType<typeof setInterval> | null = null
    let backoffMs = 300

    const connectRoom = () => {
      if (disposed) return
      const wsUrl = toYjsRoomWebSocketUrl(backend.url, projectId)
      const ws = new WebSocket(wsUrl)
      ws.binaryType = 'arraybuffer'
      roomWsRef.current = ws
      roomWsAuthedRef.current = false

      let sentAt = 0
      const sendAuth = (token: string | null) => {
        sentAt = Date.now()
        ws.send(
          JSON.stringify({
            type: 'auth',
            syncVersion: SYNC_VERSION,
            token,
            clientId: clientIdRef.current,
            // The generation the doc was built from, so the room can refuse it
            // if the log has been reset since.
            ...(generationRef.current !== undefined
              ? { generation: generationRef.current }
              : {}),
            reqId: 1,
          }),
        )
      }

      ws.onopen = () => {
        if (disposed || roomWsRef.current !== ws) return
        backoffMs = 300
        sendAuth(authTokenRef.current)
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }))
          }
        }, 25_000)
      }

      ws.onmessage = (ev: MessageEvent) => {
        if (disposed || roomWsRef.current !== ws) return
        if (typeof ev.data === 'string') {
          let msg: { type?: string; ok?: boolean; reason?: string; generation?: string | null; now?: number }
          try {
            msg = JSON.parse(ev.data)
          } catch {
            return // ignore malformed control frame
          }
          if (msg.type === 'authAck' && msg.ok) {
            // A later reply can be to a new token, sent without a time.
            if (sentAt && msg.now !== undefined) setServerTime(msg.now, sentAt)
            sentAt = 0
            if (generationRef.current === null && typeof msg.generation === 'string') {
              generationRef.current = msg.generation
            }
            roomWsAuthedRef.current = true
            setRoomWsLive(true)
            const sv = Y.encodeStateVector(doc)
            ws.send(prefixYjsBinaryFrame(YJS_WS_OP_SYNC_STEP_1, sv))
            if (pendingRef.current.length > 0) {
              const merged = Y.mergeUpdates(pendingRef.current)
              pendingRef.current = []
              ws.send(prefixYjsBinaryFrame(YJS_WS_OP_UPDATE, merged))
            }
          } else if (msg.type === 'reset') {
            // The log was reset (for example by a framework rebase). This doc
            // holds the old content: never merge it again. Stop syncing and
            // rebuild from the current log.
            disposed = true
            roomWsAuthedRef.current = false
            setRoomWsLive(false)
            pendingRef.current = []
            try {
              ws.close()
            } catch {
              // ignore
            }
            requestRebuildRef.current()
          } else if (msg.type === 'authError') {
            roomWsAuthedRef.current = false
            setRoomWsLive(false)
            if (
              msg.reason === 'forbidden' ||
              msg.reason === 'project_deleted' ||
              msg.reason === 'project_in_trash'
            ) {
              // Access is gone: do not keep reconnecting. After a restore the
              // project page mounts again and connects.
              disposed = true
            } else {
              // Expired or revoked token: refresh it, then reconnect (onclose).
              void backend.requestAuthRefresh?.()
            }
            try {
              ws.close()
            } catch {
              // ignore
            }
          }
          return
        }

        if (ev.data instanceof ArrayBuffer) {
          const buf = new Uint8Array(ev.data)
          if (buf.byteLength < 1) return
          const opcode = buf[0]
          const payload = buf.subarray(1)
          if (opcode === YJS_WS_OP_SYNC_STEP_1) {
            const diff =
              payload.byteLength > 0
                ? Y.encodeStateAsUpdate(doc, payload)
                : Y.encodeStateAsUpdate(doc)
            if (diff.byteLength > 0 && ws.readyState === WebSocket.OPEN) {
              ws.send(prefixYjsBinaryFrame(YJS_WS_OP_UPDATE, diff))
            }
          } else if (opcode === YJS_WS_OP_UPDATE && payload.byteLength > 0) {
            try {
              Y.applyUpdate(doc, payload, ORIGIN_REMOTE)
            } catch (err) {
              console.error('[collab] failed to apply binary room update', err)
            }
          }
        }
      }

      ws.onclose = (ev: CloseEvent) => {
        if (pingTimer) {
          clearInterval(pingTimer)
          pingTimer = null
        }
        if (roomWsRef.current === ws) {
          roomWsRef.current = null
          roomWsAuthedRef.current = false
          setRoomWsLive(false)
        }
        if (ev?.code === 4000 && !disposed) {
          // Reset close without the control frame arriving first.
          disposed = true
          pendingRef.current = []
          requestRebuildRef.current()
          return
        }
        if (ev?.code === 4003) disposed = true
        if (!disposed) {
          const wait = backoffMs
          backoffMs = Math.min(5_000, Math.floor(backoffMs * 1.8))
          reconnectTimer = setTimeout(connectRoom, wait)
        }
      }

      ws.onerror = () => {
        // Handled by onclose
      }
    }

    connectRoom()

    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (pingTimer) clearInterval(pingTimer)
      const ws = roomWsRef.current
      roomWsRef.current = null
      roomWsAuthedRef.current = false
      setRoomWsLive(false)
      if (ws) {
        try {
          ws.close()
        } catch {
          // ignore
        }
      }
    }
  }, [projectId, ydoc, backend.url])

  // Re-authenticate active binary room socket whenever the JWT rotates.
  useEffect(() => {
    const ws = roomWsRef.current
    if (ws && ws.readyState === WebSocket.OPEN && authToken) {
      ws.send(
        JSON.stringify({
          type: 'auth',
          syncVersion: SYNC_VERSION,
          token: authToken,
          clientId: clientIdRef.current,
          ...(generationRef.current !== undefined
            ? { generation: generationRef.current }
            : {}),
        }),
      )
    }
  }, [authToken])

  // --- Log reset detection (works with or without the room socket) ---
  // A constant-size watermark that carries the log generation. A generation
  // different from the one this doc was built from means the log was reset;
  // the doc is rebuilt rather than merged with the new log.
  const watermark = useQuery(
    api.yjsUpdates.latestWatermarkForProject,
    projectId && ydoc ? { projectId, syncVersion: SYNC_VERSION } : 'skip',
  )
  useEffect(() => {
    const gen = watermark?.generation
    if (typeof gen !== 'string') return
    if (generationRef.current === undefined) return
    if (generationRef.current === null) {
      generationRef.current = gen
      return
    }
    if (generationRef.current !== gen) {
      pendingRef.current = []
      requestRebuildRef.current()
    }
  }, [watermark])

  // --- Fallback subscription when binary room WS is disconnected ---
  const updateIdsLive = useQuery(
    api.yjsUpdates.listIdsForProject,
    projectId && ydoc && !roomWsLive
      ? (sinceTs !== undefined
          ? { projectId, since: sinceTs, syncVersion: SYNC_VERSION }
          : { projectId, syncVersion: SYNC_VERSION })
      : 'skip',
  )

  useEffect(() => {
    if (!projectId) return
    if (!updateIdsLive) return
    if (phaseRef.current !== 'ready') return
    const current = ydocRef.current
    if (!current) return

    // This tab's own appends are already in the doc, so they count as applied
    // without fetching their bytes.
    for (const u of updateIdsLive) {
      if (u.clientId === clientIdRef.current) appliedIdsRef.current.add(u._id)
    }

    const idsToFetch = updateIdsLive
      .filter(
        (u) =>
          !appliedIdsRef.current.has(u._id) &&
          !fetchingIdsRef.current.has(u._id),
      )
      .map((u) => u._id)
    if (idsToFetch.length === 0) {
      // Everything listed is already applied, so the watermark can still move
      // forward past this batch. Otherwise an idle tab re-lists the same rows
      // on every re-fire.
      const ts = safeSinceFrom(updateIdsLive, appliedIdsRef.current)
      if (ts !== null && ts > (sinceTs ?? 0)) setSinceTs(ts)
      return
    }

    for (const id of idsToFetch) fetchingIdsRef.current.add(id)

    let cancelled = false
    fetchBytesChunked(backend, idsToFetch)
      .then((rows) => {
        if (cancelled) return
        for (const row of rows) {
          if (appliedIdsRef.current.has(row._id)) continue
          appliedIdsRef.current.add(row._id)
          if (row.clientId === clientIdRef.current) continue
          try {
            Y.applyUpdate(current, new Uint8Array(row.bytes), ORIGIN_REMOTE)
          } catch (err) {
            console.error('Failed to apply yjs update', row._id, err)
          }
        }
        const ts = safeSinceFrom(updateIdsLive, appliedIdsRef.current)
        if (ts !== null && ts > (sinceTs ?? 0)) setSinceTs(ts)
      })
      .catch((err) => {
        console.error('Failed to fetch yjs bytes', err)
      })
      .finally(() => {
        // Release every requested id, not just the ones that came back. A
        // truncated `getBytes` used to leave the rest marked in-flight forever,
        // so they were never re-requested. That is the second half of the
        // lost-update bug above.
        for (const id of idsToFetch) fetchingIdsRef.current.delete(id)
      })

    return () => {
      cancelled = true
    }
  }, [projectId, updateIdsLive, backend])

  // Compaction is server-side now (`backend/yjsCompaction.ts`, issue #266).
  //
  // The effect that used to live here collapsed the log into a single snapshot
  // via `yjsUpdates.replace`, gated on `!hasCollaborators`, which deliberately
  // counted the desktop daemon, so it never ran for the projects with the
  // largest logs. It also encoded the whole doc into one row with no size cap,
  // so any doc over Backend's ~1 MiB document limit failed the insert forever
  // with the error reaching only a console log. Both are why one project reached
  // 24.8 MB and could not be opened at all.
  //
  // Do not add a client compactor back alongside the server one: a browser
  // `replace` whose `replacedIds` include a row the server has since merged
  // would delete the merged row and substitute this tab's snapshot.

  // --- Canvas bridge: replicate the Y.Doc with the cross-origin canvas iframe ---
  //
  // Two-Y.Doc topology (Option 2 in the canvas-isolation plan): parent and
  // canvas each own a doc, updates flow both ways. The parent stays the
  // authoritative Backend relay; the canvas holds no credentials and never
  // talks to Backend.
  //
  // Origin discipline avoids echo loops:
  //   - Updates we apply with ORIGIN_FROM_CANVAS came from the canvas →
  //     the forwarder must not post them back to canvas. They still flow
  //     to Backend via attachLocalHandler (which already ignores
  //     REMOTE/SEED and treats anything else as "local").
  //   - Updates with ORIGIN_REMOTE / ORIGIN_SEED came from Backend /
  //     initial seed → forward to canvas with origin tag 'remote' so the
  //     canvas knows not to ricochet them back.
  //   - Updates without a known origin are local editor writes
  //     (PropertiesPanel etc.) → forward with origin 'parent'.
  //
  // Initial sync: on first connection (or doc replacement) the parent
  // pushes a sync-response carrying Y.encodeStateAsUpdate(ydoc), so the
  // canvas's blank doc gets the full project state. Canvas may also
  // request sync explicitly via 'sync-request'.
  useEffect(() => {
    if (!ydoc) return
    const doc = ydoc // non-null narrowed binding for closures below
    let ports: CanvasBridgePorts | null = null
    let portUnsub: (() => void) | null = null
    let docUpdateHandler: ((bytes: Uint8Array, origin: unknown) => void) | null = null

    function teardown() {
      if (portUnsub) {
        portUnsub()
        portUnsub = null
      }
      if (docUpdateHandler) {
        doc.off('update', docUpdateHandler)
        docUpdateHandler = null
      }
      ports = null
    }

    function pushFullStateToCanvas() {
      if (!ports) return
      const bytes = Y.encodeStateAsUpdate(doc)
      postOnPort<DocPortMessage>(ports.docPort, { kind: 'sync-response', bytes })
    }

    function attachToPorts(p: CanvasBridgePorts) {
      ports = p
      // 1. Inbound from canvas.
      onPortMessage<DocPortMessage>(p.docPort, (msg) => {
        if (msg.kind === 'update') {
          const origin = msg.addsFrame ? ORIGIN_ADD_FRAME_FROM_CANVAS : ORIGIN_FROM_CANVAS
          try {
            Y.applyUpdate(doc, msg.bytes, origin)
          } catch (err) {
            console.error('[bridge] failed to apply canvas update', err)
          }
        } else if (msg.kind === 'sync-request') {
          pushFullStateToCanvas()
        } else if (msg.kind === 'sync-response') {
          // The canvas's blank doc should not be telling us anything we
          // don't already know. Apply defensively in case the protocol
          // grows two-way initial-sync later.
          try {
            Y.applyUpdate(doc, msg.bytes, ORIGIN_FROM_CANVAS)
          } catch (err) {
            console.error('[bridge] failed to apply canvas sync-response', err)
          }
        }
      })

      // 2. Outbound to canvas. Echo guard via origin.
      docUpdateHandler = (bytes, origin) => {
        if (!ports) return
        if (origin === ORIGIN_FROM_CANVAS || origin === ORIGIN_ADD_FRAME_FROM_CANVAS) return // don't echo
        const tag: 'parent' | 'remote' =
          origin === ORIGIN_REMOTE || origin === ORIGIN_SEED ? 'remote' : 'parent'
        postOnPort<DocPortMessage>(ports.docPort, {
          kind: 'update',
          bytes,
          origin: tag,
        })
      }
      doc.on('update', docUpdateHandler)

      // 3. Initial sync. Canvas just connected with an empty doc; hand it
      // the full current state. Cheaper than waiting for an explicit
      // sync-request and avoids a window where the canvas renders nothing.
      pushFullStateToCanvas()
    }

    portUnsub = subscribeCanvasPorts((p) => {
      // Re-arm on every change. If `p` is null (canvas unmounting), we
      // tear down; if non-null, we attach. If a new handshake replaces
      // the prior ports, we tear down the previous wiring first.
      teardown()
      if (p) attachToPorts(p)
    })

    return () => {
      teardown()
    }
  }, [ydoc])

  // --- Final flush on unmount ---
  useEffect(() => {
    return () => {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      if (pendingRef.current.length > 0 && projectId) {
        const merged = Y.mergeUpdates(pendingRef.current)
        pendingRef.current = []
        append({
          projectId,
          clientId: clientIdRef.current,
          bytes: u8ToBuffer(merged),
          syncVersion: SYNC_VERSION,
          ...(typeof generationRef.current === 'string'
            ? { generation: generationRef.current as Id<'yjsUpdates'> }
            : {}),
        }).catch(() => {})
      }
    }
  }, [projectId, append])

  return ydoc
}
