/**
 * Canvas-side `usePresenceContext()` provider.
 *
 * Bridges presence over the presencePort:
 *   - parent → canvas: peer roster (cursor positions, selections,
 *     activeStateId), pushed whenever the editor's `usePresence` updates.
 *     Stored in local state and exposed in the same `Peer[]` shape the
 *     editor's overlays consume.
 *   - canvas → parent: cursor-update messages whenever the canvas-side
 *     `cursorRef` mutates. Posting is debounced via rAF so a rapid
 *     pointermove stream doesn't flood the port.
 *
 * `cursorRef` lives canvas-side because the iframe is where pointer
 * events fire (`FrameBody` and friends mutate it on
 * pointermove). The editor's heartbeat mutation reads its own
 * cursorRef, which is updated by the parent-side bridge in
 * `PresenceContext.tsx` from these cursor-update messages.
 */

import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { Peer } from '../../collab/usePresence'
import { getActiveCanvasPortsCanvasSide, subscribeCanvasPortsCanvasSide } from '../../bridge/canvasBridge'
import {
  onPortMessage,
  postOnPort,
  type PeerPayload,
  type PresencePortMessage,
} from '../../bridge/protocol'

interface CanvasPresenceContextValue {
  cursorRef: React.MutableRefObject<{ x: number; y: number } | null>
  peers: Peer[]
  me: { _id: string; name: string | null; email: string | null; imageUrl: string | null } | null
  selfColor: string | null
  selfSessionId: string
}

const CanvasPresenceCtx = createContext<CanvasPresenceContextValue | null>(null)

function payloadToPeer(p: PeerPayload): Peer {
  return {
    _id: p._id,
    userId: p.userId,
    sessionId: p.sessionId,
    name: p.name,
    email: p.email,
    imageUrl: p.imageUrl,
    data: {
      color: p.data.color,
      activeStateId: p.data.activeStateId,
      selectedElementIds: p.data.selectedElementIds.slice(),
      enteredContainerId: p.data.enteredContainerId,
      editingElementId: p.data.editingElementId,
      canvasCursor: p.data.canvasCursor
        ? { x: p.data.canvasCursor.x, y: p.data.canvasCursor.y }
        : undefined,
    },
    lastSeen: p.lastSeen,
  }
}

export const CanvasPresenceProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const cursorRef = useRef<{ x: number; y: number } | null>(null)
  const [peers, setPeers] = useState<Peer[]>([])

  // Subscribe to inbound peer-roster updates from the editor.
  useEffect(() => {
    let stopInbound: (() => void) | null = null
    const unsub = subscribeCanvasPortsCanvasSide((ports) => {
      stopInbound?.()
      stopInbound = null
      if (!ports) return
      stopInbound = onPortMessage<PresencePortMessage>(ports.presencePort, (msg) => {
        if (msg.kind === 'peers') {
          setPeers(msg.peers.map(payloadToPeer))
        }
      })
    })
    return () => {
      stopInbound?.()
      unsub()
    }
  }, [])

  // Emit cursor-update on every animation frame whose `cursorRef.current`
  // differs from the last sent value. Polling rAF is cheaper than
  // wrapping cursorRef writes (callers mutate it imperatively) and the
  // jitter is bounded by frame cadence anyway.
  useEffect(() => {
    let lastSent: { x: number; y: number } | null = null
    let rafId = 0
    const tick = () => {
      rafId = requestAnimationFrame(tick)
      const cur = cursorRef.current
      const same = (cur == null && lastSent == null)
        || (cur != null && lastSent != null && cur.x === lastSent.x && cur.y === lastSent.y)
      if (same) return
      lastSent = cur ? { x: cur.x, y: cur.y } : null
      // Read the singleton each tick so a port-replacement (editor
      // reconnect / project switch) doesn't strand cursor updates on a
      // stale port reference.
      const p = getActiveCanvasPortsCanvasSide()
      if (!p) return
      postOnPort<PresencePortMessage>(p.presencePort, {
        kind: 'cursor-update',
        cursor: lastSent,
      })
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [])

  const value = useMemo<CanvasPresenceContextValue>(
    () => ({
      cursorRef,
      peers,
      // `me` / `selfColor` aren't needed by canvas-side overlays
      // (CanvasCursorsOverlay / PeerSelectionOverlay only consume `peers`).
      // If a future canvas-side component needs them, bridge them like
      // the peer roster.
      me: null,
      selfColor: null,
      selfSessionId: 'canvas-local',
    }),
    [peers],
  )

  return <CanvasPresenceCtx.Provider value={value}>{children}</CanvasPresenceCtx.Provider>
}

export function usePresenceContext(): CanvasPresenceContextValue {
  const ctx = useContext(CanvasPresenceCtx)
  if (!ctx) throw new Error('usePresenceContext must be used within CanvasPresenceProvider')
  return ctx
}
