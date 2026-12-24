/**
 * Canvas-side Y.Doc bridge.
 *
 * Counterpart to the parent's `useProjectYDoc` bridge effect: owns a
 * Y.Doc inside the canvas iframe, replicates with the parent's Y.Doc over
 * the docPort. The canvas has no Backend access, so this module only does
 * port I/O and never touches the network.
 *
 * Module-level singleton because the canvas iframe has at most one active
 * doc at a time and main.tsx isn't a React tree. Exports `getCanvasYDoc`
 * for the (future) canvas components to read.
 */

import * as Y from 'yjs'
import { onPortMessage, postOnPort, type DocPortMessage } from '../bridge/protocol'
import { ORIGIN_ADD_FRAME } from '../collab/frameTrash'
import { ORIGIN_FROM_PARENT } from '../collab/yjsSchema'

let _doc: Y.Doc | null = null
const _subscribers = new Set<(doc: Y.Doc | null) => void>()

function publishDoc(doc: Y.Doc | null) {
  _doc = doc
  for (const sub of _subscribers) {
    try { sub(doc) } catch (err) { console.error('[canvas-yjs] subscriber threw', err) }
  }
}

export function getCanvasYDoc(): Y.Doc | null {
  return _doc
}

export function subscribeCanvasYDoc(cb: (doc: Y.Doc | null) => void): () => void {
  _subscribers.add(cb)
  cb(_doc)
  return () => { _subscribers.delete(cb) }
}

interface AttachOptions {
  docPort: MessagePort
  /**
   * Called once the parent has delivered initial state (sync-response).
   * Useful so the canvas knows when its doc is non-empty and safe to
   * render against.
   */
  onReady?: () => void
}

/**
 * Attach a fresh Y.Doc to the given docPort. Posts a sync-request to the
 * parent, applies incoming updates, and forwards local writes back. The
 * parent typically pushes a sync-response unprompted on connect, so both
 * flows are handled.
 */
export function attachCanvasYDoc({ docPort, onReady }: AttachOptions): () => void {
  const doc = new Y.Doc()
  publishDoc(doc)

  let initialSyncFired = false
  function fireReadyOnce() {
    if (initialSyncFired) return
    initialSyncFired = true
    onReady?.()
  }

  // Inbound: updates / sync-response from parent. Apply with
  // ORIGIN_FROM_PARENT so the local handler below doesn't echo back.
  const stopInbound = onPortMessage<DocPortMessage>(docPort, (msg) => {
    if (msg.kind === 'update') {
      try {
        Y.applyUpdate(doc, msg.bytes, ORIGIN_FROM_PARENT)
      } catch (err) {
        console.error('[canvas-yjs] failed to apply parent update', err)
      }
    } else if (msg.kind === 'sync-response') {
      try {
        Y.applyUpdate(doc, msg.bytes, ORIGIN_FROM_PARENT)
        fireReadyOnce()
      } catch (err) {
        console.error('[canvas-yjs] failed to apply parent sync-response', err)
      }
    } else if (msg.kind === 'sync-request') {
      // Parent requested our state. Kept symmetric so the protocol works
      // for bidirectional re-sync in future. The canvas starts empty so
      // this is mostly a no-op early on, but it's cheap to support.
      postOnPort<DocPortMessage>(docPort, {
        kind: 'sync-response',
        bytes: Y.encodeStateAsUpdate(doc),
      })
    }
  })

  // Outbound: forward canvas-local writes to parent. Echo guard via origin.
  const localHandler = (bytes: Uint8Array, origin: unknown) => {
    if (origin === ORIGIN_FROM_PARENT) return // don't echo back what parent sent
    postOnPort<DocPortMessage>(docPort, {
      kind: 'update',
      bytes,
      origin: 'canvas',
      addsFrame: origin === ORIGIN_ADD_FRAME,
    })
  }
  doc.on('update', localHandler)

  // Ask the parent for initial state in case it didn't push proactively.
  // The parent's bridge effect pushes a sync-response on attach, so this
  // is a belt-and-braces second prompt. yjs's applyUpdate is idempotent
  // when re-applying the same state vector.
  postOnPort<DocPortMessage>(docPort, { kind: 'sync-request' })

  return () => {
    stopInbound()
    doc.off('update', localHandler)
    doc.destroy()
    publishDoc(null)
  }
}
