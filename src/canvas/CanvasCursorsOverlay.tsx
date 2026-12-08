// Canvas-bundle copy of `src/collab/CanvasCursorsOverlay.tsx`.
import type { CanvasTransform } from '../hooks/useCanvasTransform'
import { usePresenceContext } from './contexts/CanvasPresenceContext'
import { CanvasOverlayLayer, PeerCursor } from '../ui/Canvas/Canvas'

interface Props {
  transform: CanvasTransform
}

export function CanvasCursorsOverlay({ transform }: Props) {
  const { peers } = usePresenceContext()

  return (
    <CanvasOverlayLayer layer="cursors">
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
    </CanvasOverlayLayer>
  )
}
