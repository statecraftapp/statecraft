import React, { createContext, useContext, useEffect, useMemo, useRef } from 'react'
import { usePresence, type Peer } from './usePresence'
import { getActiveCanvasPorts, subscribeCanvasPorts } from '../bridge/parentBridge'
import {
  onPortMessage,
  postOnPort,
  type PeerPayload,
  type PresencePortMessage,
} from '../bridge/protocol'

interface PresenceContextValue {
  cursorRef: React.MutableRefObject<{ x: number; y: number } | null>
  peers: Peer[]
  me: { _id: string; name: string | null; email: string | null; imageUrl: string | null } | null
  selfColor: string | null
  selfSessionId: string
}

const PresenceContext = createContext<PresenceContextValue | null>(null)

function peerToPayload(p: Peer): PeerPayload {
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

export const PresenceProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const cursorRef = useRef<{ x: number; y: number } | null>(null)
  const { peers, me, selfColor, selfSessionId } = usePresence({ cursorRef })

  // --- Presence port bridge ---
  // Push the peer roster to the canvas iframe (so its overlays render
  // cursors / peer-selection outlines) and ingest cursor-update messages
  // from the canvas (so this side's `cursorRef`, which the heartbeat
  // mutation reads, reflects the canvas pointer position).
  //
  // The canvas owns pointermove because that's where pointer events fire;
  // the editor owns the Backend mutation because that's where auth lives.
  //
  // Two write paths: (1) when `peers` changes, push to current canvas
  // ports; (2) when canvas ports become available (handshake completes
  // after peers loaded), push the current snapshot. The payload is the
  // same either way, and the receiver is idempotent.
  const peersRef = useRef(peers)
  useEffect(() => { peersRef.current = peers }, [peers])

  useEffect(() => {
    let stopInbound: (() => void) | null = null
    const unsub = subscribeCanvasPorts((ports) => {
      stopInbound?.()
      stopInbound = null
      if (!ports) return
      stopInbound = onPortMessage<PresencePortMessage>(ports.presencePort, (msg) => {
        if (msg.kind === 'cursor-update') {
          cursorRef.current = msg.cursor
        }
      })
      // Fire an initial peers snapshot so a canvas that connects after
      // peers loaded still gets them.
      postOnPort<PresencePortMessage>(ports.presencePort, {
        kind: 'peers',
        peers: peersRef.current.map(peerToPayload),
      })
    })
    return () => {
      stopInbound?.()
      unsub()
    }
  }, [])

  useEffect(() => {
    const ports = getActiveCanvasPorts()
    if (!ports) return
    postOnPort<PresencePortMessage>(ports.presencePort, {
      kind: 'peers',
      peers: peers.map(peerToPayload),
    })
  }, [peers])

  const value = useMemo<PresenceContextValue>(
    () => ({ cursorRef, peers, me, selfColor, selfSessionId }),
    [peers, me, selfColor, selfSessionId],
  )

  return (
    <PresenceContext.Provider value={value}>
      {children}
    </PresenceContext.Provider>
  )
}

export function usePresenceContext(): PresenceContextValue {
  const ctx = useContext(PresenceContext)
  if (!ctx) throw new Error('usePresenceContext must be used within PresenceProvider')
  return ctx
}
