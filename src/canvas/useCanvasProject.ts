import { useEffect, useState } from 'react'
import type * as Y from 'yjs'
import { subscribeCanvasYDoc } from './useCanvasYDoc'
import { yDocToProject } from '../collab/yjsSchema'
import type { Project } from '../types'

/**
 * Subscribe to the canvas-side Y.Doc and expose its current `Project`
 * projection. Re-renders on every Y.Doc update. Returns null until the
 * parent has delivered the initial sync.
 *
 * The canvas-side mirror of the parent's `useProject()` hook, in a
 * read-only shape. Writes happen by mutating the Y.Doc, which then
 * replicates to the parent via the bridge.
 */
export function useCanvasProject(): Project | null {
  const [project, setProject] = useState<Project | null>(null)

  useEffect(() => {
    let activeDoc: Y.Doc | null = null
    let updateHandler: (() => void) | null = null

    const detach = () => {
      if (activeDoc && updateHandler) {
        activeDoc.off('update', updateHandler)
      }
      activeDoc = null
      updateHandler = null
    }

    const unsub = subscribeCanvasYDoc((doc) => {
      detach()
      if (!doc) {
        setProject(null)
        return
      }
      activeDoc = doc
      let pending = false
      const refresh = () => {
        try {
          setProject((prev) => yDocToProject(doc, prev ?? undefined))
        } catch (err) {
          console.error('[canvas] yDocToProject failed', err)
          setProject(null)
        }
      }
      const scheduleRefresh = () => {
        if (pending) return
        pending = true
        queueMicrotask(() => {
          pending = false
          if (activeDoc !== doc) return
          refresh()
        })
      }
      updateHandler = scheduleRefresh
      doc.on('update', scheduleRefresh)
      refresh()
    })

    return () => {
      detach()
      unsub()
    }
  }, [])

  return project
}
