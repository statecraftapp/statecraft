import type { CanvasTransform } from '../hooks/useCanvasTransform'
import { usePresenceContext } from './PresenceContext'
import { PeerCursor, PresenceLayer } from '../ui/Chat/Presence'

interface Props {
  transform: CanvasTransform
}

export function CanvasCursorsOverlay({ transform }: Props) {
  const { peers } = usePresenceContext()

  return (
    <PresenceLayer layer="cursors">
      {peers.map((peer) => {
        const cursor = peer.data.canvasCursor
        if (!cursor) return null
        const x = transform.x + cursor.x * transform.scale
        const y = transform.y + cursor.y * transform.scale
        return (
          <PeerCursor
            key={peer._id}
            x={x}
            y={y}
            color={peer.data.color}
            name={peer.name}
          />
        )
      })}
    </PresenceLayer>
  )
}
