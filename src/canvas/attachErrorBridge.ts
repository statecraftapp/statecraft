/**
 * Forwards canvas-side runtime errors to the editor.
 *
 * `DebouncedLiveError` (now living in the canvas bundle) calls
 * `setRuntimeError(stateId, msg)` / `clearRuntimeError(stateId)` when a
 * state's JSX throws at render time. Both bundles ship their own copy of
 * `runtimeErrorStore.ts` (it's a module-level singleton), so the canvas's
 * setter alone doesn't reach the editor's `stateRenderStatusReporter`
 * that writes to Backend.
 *
 * This bridge subscribes to the canvas-side store globally and posts each
 * change over the errorPort. The parent-side bridge (`PresenceContext`
 * neighbour module wiring) applies them to the editor's local store, and
 * the existing reporter pipeline does the Backend round-trip unchanged.
 *
 * Called once from `main.tsx` after the handshake. Returns the unsubscribe
 * fn for symmetry with the other attach* helpers, though the bridge lives
 * for the canvas bundle's full lifetime in practice.
 */

import { subscribeAnyRuntimeError } from '../utils/runtimeErrorStore'
import { postOnPort, type ErrorPortMessage } from '../bridge/protocol'

interface Options {
  errorPort: MessagePort
}

export function attachErrorBridge({ errorPort }: Options): () => void {
  return subscribeAnyRuntimeError((stateId, err) => {
    if (err) {
      postOnPort<ErrorPortMessage>(errorPort, {
        kind: 'runtime-error',
        stateId,
        // Source is currently always 'react' since runtimeErrorStore is
        // populated by react-live's LiveContext. Vue runtime errors come
        // in through a separate channel (the in-iframe Vue runtime posts
        // to the frameHost) and bypass this store. Task #8 follow-up if
        // Vue runtime errors need to reach the daemon's _status.md too.
        source: 'react',
        message: err.message,
      })
    } else {
      postOnPort<ErrorPortMessage>(errorPort, {
        kind: 'runtime-error-cleared',
        stateId,
      })
    }
  })
}
