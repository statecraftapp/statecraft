import { useMutation, useQuery } from '../../server/runtime/react'
import { api } from '../../backend/_generated/api'
import { Button, Callout } from '../ui'

/** Says that sync on another of this person's computers was refused because it is
 * too old. That computer's own app cannot say it. See `oldSyncRefused` in backend/notifications.ts. */
export function OldSyncNotice() {
  const recent = useQuery(api.notifications.listRecent, {})
  const markRead = useMutation(api.notifications.markRead)
  const notice = recent?.find((n) => n.kind === 'oldSync' && !n.read)
  if (!notice) return null
  return (
    <Callout
      tone="warning"
      role="status"
      title={notice.title}
      note={notice.body}
      actions={
        <Button variant="secondary" onClick={() => window.open(notice.href, '_blank', 'noopener')}>
          Download
        </Button>
      }
      onDismiss={() => {
        markRead({ id: notice._id }).catch((err) => console.error('[app error] markRead', err))
      }}
    />
  )
}
