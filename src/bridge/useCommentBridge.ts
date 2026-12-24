/**
 * Parent-side hook that lands comments written on the canvas.
 *
 * Most canvas edits (states, transitions, moving or editing an existing sticky
 * note) are written straight into the bridged Y.Doc by the canvas bundle
 * itself. A comment is one of the two exceptions, the other being creation of a
 * sticky note (see `useStickyNoteBridge`), because it carries an identity: an
 * author name and a `createdBy` user id, plus a notification to everyone else
 * on the thread. The canvas iframe is cross-origin and unauthenticated, so it
 * has none of those. It used to write the comment anyway and stamp
 * `author: 'Anonymous'`, so every comment left on the canvas (i.e. every
 * comment in the product) was unattributed and notified nobody.
 *
 * So the canvas ships the comment's content up the command port
 * (`request-add-comment`), and this hook, which runs in the editor bundle where
 * `currentUser` and Backend auth live, calls the editor's own `addComment`. That
 * one already stamps the author, resolves the snapshot scope, writes the Y.Doc
 * and fires `comments.notifyComment`; the write flows back down the doc port
 * like any other update, so there is nothing to reply with.
 *
 * Modeled on `useImageUploadBridge`: same boundary, same reason (the canvas
 * cannot reach Backend), same long-lived command-port subscription with the live
 * callback held in a ref.
 */

import { useEffect, useRef } from 'react'
import type { CanvasBridgePorts } from './parentBridge'
import {
  onPortMessage,
  type CommandPortMessage,
  type RequestAddCommentCommand,
} from './protocol'
import type { Comment } from '../types'

interface Options {
  ports: CanvasBridgePorts | null
  /** The editor's `ProjectContext.addComment`, the single authority on authorship. */
  addComment: (
    comment: Omit<Comment, 'id' | 'timestamp' | 'resolved' | 'author' | 'snapshotId'>,
  ) => void
}

export function useCommentBridge({ ports, addComment }: Options): void {
  // Long-lived subscription; `addComment` is re-created on every ProjectContext
  // render, so hold it in a ref rather than re-subscribing the port each time.
  const addRef = useRef(addComment)
  addRef.current = addComment

  useEffect(() => {
    if (!ports) return
    const handle = (cmd: RequestAddCommentCommand) => {
      addRef.current({
        text: cmd.text,
        targetType: cmd.targetType,
        targetId: cmd.targetId,
        stateId: cmd.stateId,
        parentId: cmd.parentId,
      })
    }
    return onPortMessage<CommandPortMessage>(ports.commandPort, (msg) => {
      if (msg.kind === 'request-add-comment') handle(msg)
    })
  }, [ports])
}
