// Canvas-bundle copy of `src/collab/PeerSelectionOverlay.tsx`.
import { RefObject, useEffect, useRef } from 'react'
import { usePresenceContext } from './contexts/CanvasPresenceContext'
import { CanvasOverlayLayer } from '../ui/Canvas/Canvas'

interface Props {
  canvasAreaRef: RefObject<HTMLDivElement | null>
}

export function PeerSelectionOverlay({ canvasAreaRef }: Props) {
  const { peers } = usePresenceContext()
  const containerRef = useRef<HTMLDivElement>(null)
  const peersRef = useRef(peers)
  peersRef.current = peers

  useEffect(() => {
    let rafId = 0

    const update = () => {
      rafId = requestAnimationFrame(update)
      const container = containerRef.current
      const canvas = canvasAreaRef.current
      if (!container || !canvas) return

      const canvasRect = canvas.getBoundingClientRect()
      const existing = Array.from(container.children) as HTMLDivElement[]
      let idx = 0

      for (const peer of peersRef.current) {
        for (const elementId of peer.data.selectedElementIds) {
          const el = document.querySelector(
            `[data-element-id="${CSS.escape(elementId)}"]`,
          )
          if (!el) continue
          const rect = el.getBoundingClientRect()
          if (rect.width === 0 && rect.height === 0) continue

          let outline = existing[idx++]
          if (!outline) {
            outline = document.createElement('div')
            outline.style.position = 'absolute'
            outline.style.pointerEvents = 'none'
            outline.style.boxSizing = 'border-box'
            outline.style.borderStyle = 'solid'
            outline.style.borderWidth = '2px'
            outline.style.borderRadius = '2px'
            container.appendChild(outline)
          }
          outline.style.left = rect.left - canvasRect.left + 'px'
          outline.style.top = rect.top - canvasRect.top + 'px'
          outline.style.width = rect.width + 'px'
          outline.style.height = rect.height + 'px'
          outline.style.borderColor = peer.data.color
          outline.style.display = 'block'
        }
      }

      for (let i = idx; i < existing.length; i++) {
        existing[i].style.display = 'none'
      }
    }

    rafId = requestAnimationFrame(update)
    return () => cancelAnimationFrame(rafId)
  }, [canvasAreaRef])

  return <CanvasOverlayLayer ref={containerRef} layer="selection" />
}
