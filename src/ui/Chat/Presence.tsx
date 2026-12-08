import { forwardRef, type CSSProperties, type ReactNode } from 'react'
import { cx } from '../cx'
import s from './Presence.module.css'

/** A row of overlapping `PresenceAvatar`s. */
export function PresenceStack({ children }: { children: ReactNode }) {
  return <div className={s.stack}>{children}</div>
}

/** A collaborator in their presence colour: initials, or a photo inside a colour ring. */
export function PresenceAvatar({
  label, color, imageUrl, title, index = 0, self,
}: {
  /** Initials shown when there is no photo. */
  label: string
  /** The peer's colour, from presence data. */
  color: string
  imageUrl?: string | null
  title?: string
  /** Position in a `PresenceStack`; later avatars overlap and sit underneath earlier ones. */
  index?: number
  /** The current user: adds a faint outer ring. */
  self?: boolean
}) {
  return (
    <div
      title={title}
      className={cx(s.avatar, self && s.self, index > 0 && s.overlap)}
      style={{ '--peer-color': color, zIndex: 100 - index } as CSSProperties}
    >
      {imageUrl ? <img className={s.image} src={imageUrl} alt="" /> : label}
    </div>
  )
}

/** A full-bleed, click-through layer over the canvas for collaborators' cursors or selections. */
export const PresenceLayer = forwardRef<HTMLDivElement, { layer: 'cursors' | 'selection'; children?: ReactNode }>(
  function PresenceLayer({ layer, children }, ref) {
    return <div ref={ref} className={cx(s.layer, layer === 'cursors' ? s.cursors : s.selection)}>{children}</div>
  },
)

/** A collaborator's pointer and name tag at screen coordinates `x`, `y`. */
export function PeerCursor({ x, y, color, name }: { x: number; y: number; color: string; name: string }) {
  return (
    <div className={s.cursor} style={{ transform: `translate(${x}px, ${y}px)`, '--peer-color': color } as CSSProperties}>
      <svg className={s.arrow} width="20" height="20" viewBox="0 0 24 24">
        <path d="M5 3L19 12L12 14L9 21L5 3Z" fill={color} stroke="white" strokeWidth="1.2" strokeLinejoin="round" />
      </svg>
      <div className={s.name}>{name}</div>
    </div>
  )
}
