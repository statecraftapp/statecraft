/**
 * Parent-side access to style facts that only exist inside a state frame.
 *
 * The Properties inspector renders editor-side, but every element it describes
 * lives in a state frame's cross-origin iframe. So the editor can neither call
 * `getComputedStyle` on the selected element nor read the frame's stylesheet
 * (`sheet.cssRules` throws `SecurityError` on a cross-origin `<link>`). It has
 * to ask, over the command port.
 *
 * This replaced `useSelectedElementNode`, which queried the editor's own
 * `document` for `[data-state-id] [data-element-id]`. Only the canvas bundle
 * renders those attributes, inside the iframe, so once the canvas moved out of
 * the editor's document that lookup returned `null` unconditionally and
 * `computedValues` in `PropertiesPanel` was permanently `{}`. Every field
 * showed a literal "Add width…" placeholder instead of the element's real
 * value, spacing boxes read "—", colour swatches defaulted to black, and the
 * flex sub-controls never appeared at all (they gate on the computed
 * `display`).
 *
 * Modelled on `useImageUploadBridge`: one long-lived command-port subscription,
 * live deps in a ref.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CanvasBridgePorts } from './parentBridge'
import {
  onPortMessage,
  postOnPort,
  type CommandPortMessage,
  type RequestFrameStyleCommand,
} from './protocol'

/** Coalescing window for selection changes. Long enough to skip the
 *  intermediate states of a drag-select or arrow-key walk, short enough that
 *  the panel doesn't visibly lag a click. */
const DEBOUNCE_MS = 80

export interface FrameStyleReading {
  /** False when the element is absent from the frame's DOM. It does not mean
   *  the element has no styles. */
  found: boolean
  /** cssName → computed value. */
  computed: Record<string, string>
  /** className → { cssName: value }; a class absent here resolves to nothing. */
  probed: Record<string, Record<string, string>>
}

const EMPTY: FrameStyleReading = { found: false, computed: {}, probed: {} }

interface Options {
  ports: CanvasBridgePorts | null
  stateId: string | null
  elementId: string | null
  /** Hyphenated CSS property names to read. */
  properties: readonly string[]
  /** Class names to resolve in the frame. Empty to skip probing. */
  probeClasses?: readonly string[]
  /**
   * Bump to force a re-read when nothing in the identity of the selection
   * changed but its styles did, e.g. after the state's code was edited.
   */
  revision?: unknown
}

export function useFrameStyle({
  ports,
  stateId,
  elementId,
  properties,
  probeClasses,
  revision,
}: Options): FrameStyleReading {
  const [reading, setReading] = useState<FrameStyleReading>(EMPTY)

  // Join the list identities so a caller passing a fresh array literal every
  // render doesn't re-fire the request forever.
  const propsKey = useMemo(() => properties.join(','), [properties])
  const probeKey = useMemo(() => (probeClasses ?? []).join(','), [probeClasses])

  const latest = useRef({ properties, probeClasses })
  latest.current = { properties, probeClasses }

  useEffect(() => {
    if (!ports || !stateId || (!elementId && !probeKey)) {
      setReading(EMPTY)
      return
    }
    const port = ports.commandPort
    const requestId = `fs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

    let live = true
    const stop = onPortMessage<CommandPortMessage>(port, (msg) => {
      if (msg.kind !== 'frame-style-result' || msg.requestId !== requestId) return
      if (!live) return
      setReading({ found: msg.found, computed: msg.computed, probed: msg.probed })
    })

    const timer = setTimeout(() => {
      const cmd: RequestFrameStyleCommand = {
        kind: 'request-frame-style',
        requestId,
        stateId,
        elementId,
        properties: latest.current.properties,
        probeClasses: latest.current.probeClasses ?? [],
      }
      postOnPort<CommandPortMessage>(port, cmd)
    }, DEBOUNCE_MS)

    return () => {
      live = false
      clearTimeout(timer)
      stop()
    }
    // `propsKey`/`probeKey` stand in for the array contents; the arrays
    // themselves are read through `latest` at send time.
  }, [ports, stateId, elementId, propsKey, probeKey, revision])

  return reading
}

/**
 * Imperative one-shot read, for callers that need an answer at a moment of
 * their choosing rather than on every selection change, such as verifying that
 * a class just written resolves to CSS in this frame.
 *
 * Resolves with `EMPTY` if the canvas does not answer within `timeoutMs`, so a
 * caller can never hang on a frame that went away mid-flight.
 */
export function useFrameStyleProbe(
  ports: CanvasBridgePorts | null,
): (req: {
  stateId: string
  elementId?: string | null
  properties: readonly string[]
  probeClasses: readonly string[]
  timeoutMs?: number
}) => Promise<FrameStyleReading> {
  const portsRef = useRef(ports)
  portsRef.current = ports

  return useCallback((req) => {
    const current = portsRef.current
    if (!current) return Promise.resolve(EMPTY)
    const port = current.commandPort
    const requestId = `fsp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

    return new Promise<FrameStyleReading>((resolve) => {
      let settled = false
      const finish = (value: FrameStyleReading) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        stop()
        resolve(value)
      }
      const stop = onPortMessage<CommandPortMessage>(port, (msg) => {
        if (msg.kind !== 'frame-style-result' || msg.requestId !== requestId) return
        finish({ found: msg.found, computed: msg.computed, probed: msg.probed })
      })
      const timer = setTimeout(() => finish(EMPTY), req.timeoutMs ?? 2000)
      postOnPort<CommandPortMessage>(port, {
        kind: 'request-frame-style',
        requestId,
        stateId: req.stateId,
        elementId: req.elementId ?? null,
        properties: req.properties,
        probeClasses: req.probeClasses,
      })
    })
  }, [])
}
