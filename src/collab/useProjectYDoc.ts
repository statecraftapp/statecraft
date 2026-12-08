import { useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { useConvex, useMutation, useQuery } from 'convex/react'
import { api } from '../../convex/_generated/api'
import type { Id } from '../../convex/_generated/dataModel'
import type { Project } from '../types'
import { ORIGIN_FROM_CANVAS, ORIGIN_REMOTE, ORIGIN_SEED, seedYDocFromProject } from './yjsSchema'
import { SESSION_ID, DAEMON_SESSION_PREFIX } from './sessionId'
import { subscribeCanvasPorts, type CanvasBridgePorts } from '../bridge/parentBridge'
import { translateError } from '../utils/errorMessages'
import { onPortMessage, postOnPort, type DocPortMessage } from '../bridge/protocol'
import { chunk, YJS_BYTES_CHUNK_SIZE } from './chunk'

const FLUSH_MS = 100
// Cadence for pulling remote updates when the only other session is the
// desktop daemon (no human peer). A reactive subscription would re-execute a
// billed `listIdsForProject` on every append, including our own, which we
// discard, so during active editing it cost a function call per flush. The
// daemon's own pull loop already runs on a multi-second cadence, so polling
// here at a few seconds is symmetric and imperceptible for disk→canvas sync.
const DAEMON_PULL_POLL_MS = 3000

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
 * no single Convex query exceeds the 16 MB per-execution read budget. Fetch
 * order doesn't matter, since callers apply updates in `metas` (creation)
 * order.
 */
async function fetchBytesChunked(
  convex: ReturnType<typeof useConvex>,
  ids: Id<'yjsUpdates'>[],
): Promise<YjsBytesRow[]> {
  const out: YjsBytesRow[] = []
  for (const slice of chunk(ids, YJS_BYTES_CHUNK_SIZE)) {
    const rows = await convex.query(api.yjsUpdates.getBytes, { ids: slice })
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
 * Open and maintain a Y.Doc for a project, synced through Convex.
 *
 * Bandwidth posture:
 *  - Solo: imperative fetch at open, then write-only appends. No reactive
 *    subscription to the updates log.
 *  - Collab: when attendance reports another session, subscribe to
 *    `listIdsForProject` and apply incoming updates.
 *  - Periodic client-driven compaction (while solo) collapses the update
 *    log into a single snapshot row to bound subscription payloads.
 */
export function useProjectYDoc({ projectId, seedProject }: Options): Y.Doc | null {
  const convex = useConvex()
  const [ydoc, setYDoc] = useState<Y.Doc | null>(null)
  const ydocRef = useRef<Y.Doc | null>(null)
  const appliedIdsRef = useRef<Set<string>>(new Set())
  const fetchingIdsRef = useRef<Set<string>>(new Set())
  const pendingRef = useRef<Uint8Array[]>([])
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const phaseRef = useRef<'idle' | 'loading' | 'seeding' | 'ready'>('idle')
  const clientIdRef = useRef<string>('')
  if (!clientIdRef.current) clientIdRef.current = crypto.randomUUID()
  const compactingRef = useRef(false)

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

  // Attendance — tiny payload; already subscribed by usePresence so this
  // `useQuery` is deduplicated by Convex and adds no wire bandwidth.
  const attendance = useQuery(
    api.attendance.forProject,
    projectId ? { projectId } : 'skip',
  )
  // A human peer (excludes the daemon). Drives the reactive read-back
  // subscription. Instant convergence is worth its per-append cost only when
  // a real person is editing alongside us.
  const hasHumanCollaborators = useMemo(() => {
    if (!attendance) return false
    return attendance.some(
      (sid) => sid !== SESSION_ID && !sid.startsWith(DAEMON_SESSION_PREFIX),
    )
  }, [attendance])
  // The desktop daemon is present. When it is the only other session we still
  // must observe its writes (disk→canvas sync), but via a slow poll rather
  // than a reactive subscription (see the daemon-pull effect below).
  const hasDaemon = useMemo(() => {
    if (!attendance) return false
    return attendance.some((sid) => sid.startsWith(DAEMON_SESSION_PREFIX))
  }, [attendance])

  // Max `_creationTime` we've applied. Fed back into the reactive
  // `listIdsForProject` query as `since`, so the server performs an
  // indexed range scan and idle re-runs read zero rows. Without this,
  // every reactive re-run reads every row's `bytes` blob for the project,
  // which was the source of the 100 MB/morning read-bandwidth spike.
  const [sinceTs, setSinceTs] = useState<number | undefined>(undefined)
  // Mirror of `sinceTs` for the daemon-pull setInterval, whose closure would
  // otherwise capture a stale value between renders.
  const sinceTsRef = useRef<number | undefined>(undefined)
  useEffect(() => {
    sinceTsRef.current = sinceTs
  }, [sinceTs])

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
    setSinceTs(undefined)
    setYDoc(null)
  }, [projectId])

  // Refs for the local-update handler. We use refs so a single handler
  // captures the live mutation/pid without recreating itself on every
  // render (which would churn the init effect).
  const appendRef = useRef(append)
  useEffect(() => { appendRef.current = append }, [append])

  // Wire the ydoc's local-update handler: batches outgoing appends.
  const attachLocalHandler = (doc: Y.Doc, pid: Id<'projects'>) => {
    doc.on('update', (bytes: Uint8Array, origin: unknown) => {
      if (origin === ORIGIN_REMOTE || origin === ORIGIN_SEED) return
      pendingRef.current.push(bytes)
      if (flushTimerRef.current) return
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null
        if (pendingRef.current.length === 0) return
        const merged = Y.mergeUpdates(pendingRef.current)
        pendingRef.current = []
        appendRef.current({
          projectId: pid,
          clientId: clientIdRef.current,
          bytes: u8ToBuffer(merged),
        }).catch((err) => logCollabError('append', err))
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
      // Convex, so subsequent local writes are successors of the seed rather
      // than concurrent writes that Yjs would resolve by a random clientId
      // coin-flip (the "design system reverts to Plain HTML" bug).
      const buildLiveDocFromMetas = async (
        metaRows: { _id: Id<'yjsUpdates'>; _creationTime: number }[],
      ): Promise<void> => {
        const ids = metaRows.map((m) => m._id)
        for (const id of ids) fetchingIdsRef.current.add(id)
        const rows = await fetchBytesChunked(convex, ids)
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
        ydocRef.current = doc
        phaseRef.current = 'ready'
        if (maxTs > 0) setSinceTs(maxTs)
        setYDoc(doc)
      }

      try {
        const metas = await convex.query(api.yjsUpdates.listIdsForProject, {
          projectId,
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
            // read-only viewers and billing-locked workspaces, and letting that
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
              const canonical = await convex.query(
                api.yjsUpdates.listIdsForProject,
                { projectId },
              )
              if (cancelled) return
              if (canonical.length > 0) {
                await buildLiveDocFromMetas(canonical)
                return
              }
            }
            // The heal threw (viewer / billing-locked), so fall through to a
            // local empty-doc fallback and still reach `ready`. Because
            // `seedFromBody` and `seedIfEmpty` share the same editor+writable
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
            const canonical = await convex.query(
              api.yjsUpdates.listIdsForProject,
              { projectId },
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
  }, [projectId, seedProject, convex, seedIfEmpty, seedFromBody])

  // --- Collab subscription: reactive only while a human peer is active ---
  // Daemon-only presence is handled by the slow poll below rather than this
  // reactive subscription. A subscription re-executes a billed query on every
  // append (ours included), which is wasteful when there's no human needing
  // instant convergence.
  const updateIdsLive = useQuery(
    api.yjsUpdates.listIdsForProject,
    projectId && hasHumanCollaborators && ydoc
      ? (sinceTs !== undefined
          ? { projectId, since: sinceTs }
          : { projectId })
      : 'skip',
  )

  useEffect(() => {
    if (!projectId) return
    if (!updateIdsLive) return
    if (phaseRef.current !== 'ready') return
    const current = ydocRef.current
    if (!current) return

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
    fetchBytesChunked(convex, idsToFetch)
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
  }, [projectId, updateIdsLive, convex])

  // --- Daemon-only remote pull: slow poll instead of a reactive subscription ---
  // When the only other session is the desktop daemon, we still need to apply
  // its writes (a file edited in Cursor/Claude Code → the canvas), but the
  // reactive `listIdsForProject` above is skipped (human-only) to avoid a
  // per-append billed re-execution. Poll on a slow cadence here instead; the
  // apply path mirrors the reactive effect. Self-contained (its own `cancelled`
  // guard) so it doesn't disturb the human-collab path.
  useEffect(() => {
    if (!projectId || !ydoc) return
    if (hasHumanCollaborators) return // reactive subscription covers this
    if (!hasDaemon) return // truly solo, nothing remote to pull
    let cancelled = false

    const poll = async () => {
      if (cancelled || phaseRef.current !== 'ready') return
      const current = ydocRef.current
      if (!current) return
      let metas: { _id: Id<'yjsUpdates'>; _creationTime: number; clientId: string }[]
      try {
        metas = await convex.query(
          api.yjsUpdates.listIdsForProject,
          sinceTsRef.current !== undefined
            ? { projectId, since: sinceTsRef.current }
            : { projectId },
        )
      } catch (err) {
        logCollabError('daemon-pull/listIds', err)
        return
      }
      if (cancelled) return
      const idsToFetch = metas
        .filter(
          (u) =>
            !appliedIdsRef.current.has(u._id) && !fetchingIdsRef.current.has(u._id),
        )
        .map((u) => u._id)
      if (idsToFetch.length === 0) {
        // See the matching advance in the reactive path.
        const ts = safeSinceFrom(metas, appliedIdsRef.current)
        if (ts !== null && ts > (sinceTsRef.current ?? 0)) setSinceTs(ts)
        return
      }
      for (const id of idsToFetch) fetchingIdsRef.current.add(id)
      try {
        const rows = await fetchBytesChunked(convex, idsToFetch)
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
        const ts = safeSinceFrom(metas, appliedIdsRef.current)
        if (ts !== null && ts > (sinceTsRef.current ?? 0)) setSinceTs(ts)
      } catch (err) {
        console.error('Failed to fetch yjs bytes', err)
      } finally {
        // Every requested id, not just the returned ones. See the matching
        // release in the reactive path above.
        for (const id of idsToFetch) fetchingIdsRef.current.delete(id)
      }
    }

    poll()
    const intervalId = window.setInterval(poll, DAEMON_PULL_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(intervalId)
    }
  }, [projectId, ydoc, hasHumanCollaborators, hasDaemon, convex])

  // Compaction is server-side now (`convex/yjsCompaction.ts`, issue #266).
  //
  // The effect that used to live here collapsed the log into a single snapshot
  // via `yjsUpdates.replace`, gated on `!hasCollaborators`, which deliberately
  // counted the desktop daemon, so it never ran for the projects with the
  // largest logs. It also encoded the whole doc into one row with no size cap,
  // so any doc over Convex's ~1 MiB document limit failed the insert forever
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
  // authoritative Convex relay; the canvas holds no credentials and never
  // talks to Convex.
  //
  // Origin discipline avoids echo loops:
  //   - Updates we apply with ORIGIN_FROM_CANVAS came from the canvas →
  //     the forwarder must not post them back to canvas. They still flow
  //     to Convex via attachLocalHandler (which already ignores
  //     REMOTE/SEED and treats anything else as "local").
  //   - Updates with ORIGIN_REMOTE / ORIGIN_SEED came from Convex /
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
          try {
            Y.applyUpdate(doc, msg.bytes, ORIGIN_FROM_CANVAS)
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
        if (origin === ORIGIN_FROM_CANVAS) return // don't echo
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
        }).catch(() => {})
      }
    }
  }, [projectId, append])

  return ydoc
}
