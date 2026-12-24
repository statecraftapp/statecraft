import * as Y from 'yjs'
import { getStates, stampCode } from '../../backend/yjsSchema'
import { ORIGIN_ADD_FRAME, ORIGIN_ADD_FRAME_FROM_CANVAS } from './frameTrash'
import { serverNow } from './serverClock'
import { ORIGIN_FROM_CANVAS, ORIGIN_LOCAL } from './yjsSchema'

/** Marks the changes made here, so Undo leaves them alone. */
export const ORIGIN_CODE_TIME = 'code-time'

const EVERY_MS = 5_000

/**
 * Records when this person changes a frame's code, so the newest edit wins when
 * the frame's file changed too. While someone types, the time is saved at most
 * every 5 seconds, and once more after the last change. Moving or resizing a
 * frame does not count. Returns a function that stops it.
 */
export function watchCodeEdits(
  doc: Y.Doc,
  userId: string | undefined,
  now: () => number = serverNow,
): () => void {
  // includes-trash: Undo can change the code of a frame in Trash.
  const states = getStates(doc)
  // The frames changed lately: when each time was saved, and any later change.
  const recent = new Map<Y.Map<unknown>, { savedAt: number; changedAt: number }>()
  let timer: ReturnType<typeof setTimeout> | null = null

  const save = (frames: Y.Map<unknown>[]) => {
    doc.transact(() => {
      for (const frame of frames) {
        const times = recent.get(frame)
        // A deleted frame has no parent list any more.
        if (!times || frame._item?.deleted) continue
        times.savedAt = now()
        stampCode(frame, { at: times.changedAt, userId, source: 'app' })
      }
    }, ORIGIN_CODE_TIME)
  }

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = null
    const late = [...recent].filter(([, t]) => t.changedAt > t.savedAt).map(([frame]) => frame)
    if (late.length > 0) save(late)
    recent.clear()
  }

  const onChange = (events: Y.YEvent<Y.AbstractType<unknown>>[], tx: Y.Transaction) => {
    const byThisPerson =
      tx.origin === ORIGIN_LOCAL ||
      tx.origin === ORIGIN_FROM_CANVAS ||
      tx.origin === ORIGIN_ADD_FRAME ||
      tx.origin === ORIGIN_ADD_FRAME_FROM_CANVAS ||
      tx.origin instanceof Y.UndoManager
    if (!byThisPerson) return
    const changed = new Set<Y.Map<unknown>>()
    for (const event of events) {
      const { target } = event
      if (target === states) {
        for (const item of event.changes.added) {
          for (const added of item.content.getContent()) {
            if (added instanceof Y.Map) changed.add(added)
          }
        }
      } else if (target instanceof Y.Text) {
        if (target.parent instanceof Y.Map && target._item?.parentSub === 'code') {
          changed.add(target.parent as Y.Map<unknown>)
        }
      } else if (target instanceof Y.Map && event.keys.has('code')) {
        changed.add(target as Y.Map<unknown>)
      } else if (target instanceof Y.Map && target.parent === states && event.keys.get('deletedAt')?.action === 'delete') {
        // A restore, from Trash or by Undo, counts as a change to the code at
        // this moment. A file saved under the frame's name while it was in
        // Trash is then older, and goes to Frame history.
        changed.add(target as Y.Map<unknown>)
      }
    }
    if (changed.size === 0) return
    const at = now()
    const due: Y.Map<unknown>[] = []
    for (const frame of changed) {
      const times = recent.get(frame) ?? { savedAt: 0, changedAt: at }
      times.changedAt = at
      recent.set(frame, times)
      // The clock can go back when the server's time arrives.
      if (Math.abs(at - times.savedAt) >= EVERY_MS) due.push(frame)
    }
    if (due.length > 0) save(due)
    timer ??= setTimeout(flush, EVERY_MS)
  }

  states.observeDeep(onChange)
  return () => {
    states.unobserveDeep(onChange)
    flush()
  }
}
