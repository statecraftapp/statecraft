/**
 * Parent-side hook that lands sticky notes placed on the canvas.
 *
 * Same boundary and same reason as `useCommentBridge`: a sticky note is
 * signed by whoever wrote it, and the canvas bundle is cross-origin with no
 * Backend auth, so it has no idea who that is. It used to write the note into
 * the Y.Doc itself with no author at all, which left every sticky note in the
 * product unattributed: the inspector permanently read "No author was
 * recorded for this note" and greyed out its "Show signature" checkbox.
 *
 * So the canvas ships the note's geometry and text up the command port
 * (`request-add-sticky`) and this hook, running in the editor bundle where
 * `currentUser` lives, calls the editor's own `addStickyNote`, which stamps
 * the author. The write flows back down the doc port like any other update, so
 * there is nothing to reply with. The canvas mints the note's id, so it can
 * still select and focus the new note without waiting for the round-trip.
 */

import { useEffect, useRef } from 'react'
import type { CanvasBridgePorts } from './parentBridge'
import {
  onPortMessage,
  type CommandPortMessage,
  type RequestAddStickyCommand,
} from './protocol'
import type { StickyNote } from '../types'

interface Options {
  ports: CanvasBridgePorts | null
  /** The editor's `ProjectContext.addStickyNote`, the single authority on authorship. */
  addStickyNote: (note: StickyNote) => void
}

export function useStickyNoteBridge({ ports, addStickyNote }: Options): void {
  // Long-lived subscription; `addStickyNote` is re-created on every
  // ProjectContext render, so hold it in a ref rather than re-subscribing.
  const addRef = useRef(addStickyNote)
  addRef.current = addStickyNote

  useEffect(() => {
    if (!ports) return
    const handle = (cmd: RequestAddStickyCommand) => {
      addRef.current(cmd.note)
    }
    return onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
      if (msg.kind === 'request-add-sticky') handle(msg)
    })
  }, [ports])
}
