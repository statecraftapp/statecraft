import { usePresenceContext } from './PresenceContext'
import { colorForUser } from './usePresence'
import { PresenceAvatar, PresenceStack } from '../ui/Chat/Presence'
import { runtimeConfig } from '../lib/runtimeConfig'

function initials(name: string | null, email: string | null): string {
  const src = name || email || '?'
  const parts = src.trim().split(/\s+/)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return src.slice(0, 2).toUpperCase()
}

// Browsers render `\n` in the title attribute as a line break, so this
// produces a two-line native tooltip: display name on top, email below.
function buildTooltip(
  name: string | null,
  email: string | null,
  suffix?: string,
): string {
  const primary = (name || email || 'Unknown') + (suffix ?? '')
  if (email && email !== name) return `${primary}\n${email}`
  return primary
}

export function AvatarStack() {
  const { peers, me, selfColor } = usePresenceContext()

  // Local mode has one user, so the only avatar would be the viewer's own.
  if (runtimeConfig().localMode) return null

  const total = (me ? 1 : 0) + peers.length
  if (total === 0) return null

  return (
    <PresenceStack>
      {me && selfColor && (
        <PresenceAvatar
          key={me._id}
          label={initials(me.name, me.email)}
          color={selfColor}
          imageUrl={me.imageUrl}
          title={buildTooltip(me.name, me.email, ' (you)')}
          index={0}
          self
        />
      )}
      {peers.map((peer, i) => (
        <PresenceAvatar
          key={peer._id}
          label={initials(peer.name, peer.email)}
          color={peer.data.color || colorForUser(peer.userId)}
          imageUrl={peer.imageUrl}
          title={buildTooltip(peer.name, peer.email)}
          index={(me ? 1 : 0) + i}
        />
      ))}
    </PresenceStack>
  )
}
