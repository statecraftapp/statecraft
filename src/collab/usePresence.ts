import { useEffect, useMemo, useRef } from 'react'
import { useMutation, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import { useProject } from '../store/ProjectContext'
import { translateError } from '../utils/errorMessages'
import { SESSION_ID, DAEMON_SESSION_PREFIX } from './sessionId'

const ATTENDANCE_PING_MS = 30_000
const HEARTBEAT_MS = 1000
const KEEPALIVE_MS = 5000

export interface PresenceData {
  color: string
  activeStateId?: string
  selectedElementIds: string[]
  enteredContainerId?: string
  editingElementId?: string
  canvasCursor?: { x: number; y: number }
}

export interface Peer {
  _id: string
  userId: string
  sessionId: string
  name: string
  email: string | null
  imageUrl: string | null
  data: PresenceData
  lastSeen: number
}

export function colorForUser(userId: string): string {
  let h = 0
  for (let i = 0; i < userId.length; i++) h = (h * 31 + userId.charCodeAt(i)) | 0
  const hue = Math.abs(h) % 360
  return `hsl(${hue}, 70%, 55%)`
}

export interface UsePresenceOptions {
  cursorRef: React.MutableRefObject<{ x: number; y: number } | null>
}

function shallowEqualData(a: PresenceData | null, b: PresenceData): boolean {
  if (!a) return false
  if (a.color !== b.color) return false
  if (a.activeStateId !== b.activeStateId) return false
  if (a.enteredContainerId !== b.enteredContainerId) return false
  if (a.editingElementId !== b.editingElementId) return false
  if (a.selectedElementIds.length !== b.selectedElementIds.length) return false
  for (let i = 0; i < a.selectedElementIds.length; i++) {
    if (a.selectedElementIds[i] !== b.selectedElementIds[i]) return false
  }
  const ac = a.canvasCursor
  const bc = b.canvasCursor
  if (!ac && !bc) return true
  if (!ac || !bc) return false
  return ac.x === bc.x && ac.y === bc.y
}

export function usePresence({ cursorRef }: UsePresenceOptions) {
  const {
    activeProjectId,
    activeStateId,
    selectedElementIds,
    enteredContainerId,
    editingElementId,
  } = useProject()

  const me = useQuery(api.users.me)
  const attendancePing = useMutation(api.attendance.ping)
  const attendanceLeave = useMutation(api.attendance.leave)
  const heartbeat = useMutation(api.presence.heartbeat)
  const leave = useMutation(api.presence.leave)

  const sessionIdRef = useRef<string>(SESSION_ID)

  const projectIdForQuery =
    activeProjectId && !activeProjectId.startsWith('p-pending-')
      ? (activeProjectId as Id<'projects'>)
      : null

  // Tier 1 — attendance. Always on; tiny payload.
  const attendance = useQuery(
    api.attendance.forProject,
    projectIdForQuery ? { projectId: projectIdForQuery } : 'skip',
  )

  // Human collaborators present (any other session than ours, excluding the
  // desktop daemon). The daemon pings attendance too, but it is a background
  // sync writer rather than a peer with a cursor. Counting it here used to
  // switch on the full Tier-2 collab path (1s presence heartbeat +
  // presence.forProject subscription) for a solo user whenever their tray
  // daemon was running.
  const hasCollaborators = useMemo(() => {
    if (!attendance) return false
    return attendance.some(
      (sid) => sid !== sessionIdRef.current && !sid.startsWith(DAEMON_SESSION_PREFIX),
    )
  }, [attendance])

  // Tier 2 — rich presence. Only subscribed when collaborators are present.
  const peersRaw = useQuery(
    api.presence.forProject,
    projectIdForQuery && hasCollaborators
      ? { projectId: projectIdForQuery }
      : 'skip',
  )

  const stateRef = useRef({
    activeStateId,
    selectedElementIds,
    enteredContainerId,
    editingElementId,
  })
  useEffect(() => {
    stateRef.current = {
      activeStateId,
      selectedElementIds,
      enteredContainerId,
      editingElementId,
    }
  }, [activeStateId, selectedElementIds, enteredContainerId, editingElementId])

  const myUserId = me?._id ?? null

  // Attendance heartbeat — runs whenever a project is open.
  useEffect(() => {
    if (!projectIdForQuery || !myUserId) return
    const sessionId = sessionIdRef.current

    const doPing = () => {
      if (document.visibilityState === 'hidden') return
      attendancePing({ projectId: projectIdForQuery, sessionId }).catch(
        (err) => console.error('[collab] attendancePing', translateError(err).code, err),
      )
    }
    doPing()
    const intervalId = window.setInterval(doPing, ATTENDANCE_PING_MS)

    const onUnload = () => {
      attendanceLeave({ sessionId }).catch(() => {})
    }
    window.addEventListener('beforeunload', onUnload)

    return () => {
      window.clearInterval(intervalId)
      window.removeEventListener('beforeunload', onUnload)
      attendanceLeave({ sessionId }).catch(() => {})
    }
  }, [projectIdForQuery, myUserId, attendancePing, attendanceLeave])

  // Rich presence heartbeat — runs only when collaborators are present.
  useEffect(() => {
    if (!projectIdForQuery || !myUserId || !hasCollaborators) return

    const color = colorForUser(myUserId)
    const sessionId = sessionIdRef.current
    let lastSent: PresenceData | null = null
    let lastSendTime = 0

    const buildData = (): PresenceData => ({
      color,
      activeStateId: stateRef.current.activeStateId || undefined,
      selectedElementIds: stateRef.current.selectedElementIds,
      enteredContainerId: stateRef.current.enteredContainerId ?? undefined,
      editingElementId: stateRef.current.editingElementId ?? undefined,
      canvasCursor: cursorRef.current
        ? { x: cursorRef.current.x, y: cursorRef.current.y }
        : undefined,
    })

    const tick = () => {
      if (document.visibilityState === 'hidden') return
      const data = buildData()
      const now = Date.now()
      const changed = !shallowEqualData(lastSent, data)
      const keepalive = now - lastSendTime >= KEEPALIVE_MS
      if (!changed && !keepalive) return
      lastSent = data
      lastSendTime = now
      heartbeat({ projectId: projectIdForQuery, sessionId, data }).catch(
        (err) => console.error('[collab] heartbeat', translateError(err).code, err),
      )
    }

    tick()
    const intervalId = window.setInterval(tick, HEARTBEAT_MS)

    return () => {
      window.clearInterval(intervalId)
      leave({ sessionId }).catch(() => {})
    }
  }, [projectIdForQuery, myUserId, hasCollaborators, heartbeat, leave, cursorRef])

  const peers = useMemo(
    () =>
      (peersRaw ?? [])
        // Drop this session and the viewer's own other tabs or devices, so
        // nobody sees their own cursor or selection as someone else's.
        .filter((p) => p.sessionId !== sessionIdRef.current && String(p.userId) !== me?._id)
        .map((p) => ({ ...p, _id: String(p._id), userId: String(p.userId) })) as Peer[],
    [peersRaw, me?._id],
  )

  return {
    peers,
    me: me ?? null,
    selfColor: me ? colorForUser(me._id) : null,
    selfSessionId: sessionIdRef.current,
  }
}
