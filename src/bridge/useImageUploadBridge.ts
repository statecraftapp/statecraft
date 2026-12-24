/**
 * Parent-side hook that handles canvas image drops / pastes (issue #198).
 *
 * The canvas iframe is cross-origin and unauthenticated, so it cannot reach
 * Backend to upload a dropped `File` itself. Instead it ships the file up over
 * the command port (`request-image-upload`); this hook, which runs in the
 * editor bundle where Backend auth lives, uploads the bytes to `_storage`,
 * records the blob, builds a framework-aware `<img>` snippet with the durable
 * serving URL baked in, and replies (`image-upload-result`). The canvas then
 * commits the snippet through the same drop path the component palette uses.
 *
 * Modeled on `parentDesignSystemBridge` (long-lived command-port subscription,
 * live deps in a ref).
 */

import { useEffect, useRef } from 'react'
import { useBackend } from '../../server/runtime/react'
import { BackendError } from '../../server/runtime/values'
import { api } from '../../backend/_generated/api'
import type { Id } from '../../backend/_generated/dataModel'
import type { CanvasBridgePorts } from './parentBridge'
import {
  onPortMessage,
  postOnPort,
  type CommandPortMessage,
  type RequestImageUploadCommand,
  type ImageUploadResultCommand,
} from './protocol'
import { isAppErrorData, type AppErrorData } from '../../backend/lib/appErrors'
import { translateError } from '../utils/errorMessages'

interface Options {
  ports: CanvasBridgePorts | null
  /** Backend project id, or null for a not-yet-persisted (pending) project. */
  projectId: Id<'projects'> | null
  framework: 'react' | 'vue'
}

/** Derive a sensible `alt` from the file name (drop the extension, no quotes). */
function altFromFileName(fileName: string): string {
  const base = fileName.replace(/\.[^./\\]+$/, '').trim()
  return (base || 'image').replace(/["\n\r]/g, '')
}

/**
 * Build a ready-to-insert `<img>` snippet. Both frameworks render the same
 * plain-HTML tag; only the numeric-attribute syntax differs (JSX `{n}` vs
 * Vue/HTML `"n"`). `data-sc-image-id` (= the storageId) is planted now so a
 * future mark-and-sweep GC can match `<img>` references back to `projectImages`
 * rows; it survives `regeneratePidsInCode` / `ensurePersistentIds` (those only
 * touch `data-pid`).
 */
function buildImageSnippet(opts: {
  url: string
  storageId: string
  alt: string
  width: number | null
  height: number | null
  framework: 'react' | 'vue'
}): string {
  const { url, storageId, alt, width, height, framework } = opts
  const dim = (n: number) => (framework === 'vue' ? `"${n}"` : `{${n}}`)
  const w = width && width > 0 ? ` width=${dim(width)}` : ''
  const h = height && height > 0 ? ` height=${dim(height)}` : ''
  return `<img src="${url}" alt="${alt}"${w}${h} data-sc-image-id="${storageId}" />`
}

// Human message for an image-upload AppErrorData. Reuses the shared
// `translateError` mapper, overriding the image-specific validation hints and
// the upload rate limit (`backend/rateLimits.ts`) with tighter copy. Only a
// team server has the rate limit, and the error carries its size as `limit`.
function messageForImageError(data: AppErrorData): string {
  if (data.hint === 'too-large') return 'Image is too large (max 10 MB).'
  if (data.hint === 'unsupported-type') return 'Unsupported image type.'
  if (data.code === 'RATE_LIMIT') {
    const limit = typeof data.limit === 'number' ? data.limit : null
    if (data.hint === 'imageUploadPerDay') {
      return limit === null
        ? 'You have added the most images this server allows in a day. Try again tomorrow.'
        : `You have added ${limit} images today, the most this server allows. Try again tomorrow.`
    }
    return limit === null
      ? 'You have added the most images this server allows in an hour. Try again later.'
      : `You have added ${limit} images in the last hour, the most this server allows. Try again later.`
  }
  return translateError(new BackendError(data)).message
}

// Human message for a thrown failure (generateUploadUrl / fetch / unexpected).
function messageForThrownError(err: unknown): string {
  const data = (err as { data?: unknown })?.data
  if (isAppErrorData(data)) return messageForImageError(data)
  return translateError(err, 'Could not add image.').message
}

export function useImageUploadBridge({ ports, projectId, framework }: Options): void {
  const backend = useBackend()
  // Long-lived subscription reads current project/framework from a ref.
  const depsRef = useRef({ projectId, framework })
  depsRef.current = { projectId, framework }

  useEffect(() => {
    if (!ports) return
    const port = ports.commandPort

    const reply = (requestId: string, snippet: string | null, error: string | null) => {
      const msg: ImageUploadResultCommand = { kind: 'image-upload-result', requestId, snippet, error }
      postOnPort<CommandPortMessage>(port, msg)
    }

    const handle = async (cmd: RequestImageUploadCommand) => {
      const { projectId, framework } = depsRef.current
      if (!projectId) {
        reply(cmd.requestId, null, 'Save the project before adding images.')
        return
      }
      try {
        const uploadUrl = await backend.mutation(api.projectImages.generateUploadUrl, { projectId })
        const res = await fetch(uploadUrl, {
          method: 'POST',
          headers: { 'Content-Type': cmd.mime },
          body: cmd.file,
        })
        if (!res.ok) throw new Error(`upload failed (${res.status})`)
        const { storageId } = (await res.json()) as { storageId: Id<'_storage'> }
        const recorded = await backend.mutation(api.projectImages.record, {
          projectId,
          storageId,
          fileName: cmd.fileName,
          mime: cmd.mime,
          width: cmd.naturalWidth ?? undefined,
          height: cmd.naturalHeight ?? undefined,
        })
        // `record` returns a structured error rather than throwing, so it can
        // free the orphaned blob on the way out. See backend/projectImages.ts.
        if (!recorded.ok) {
          reply(cmd.requestId, null, messageForImageError(recorded.error))
          return
        }
        const snippet = buildImageSnippet({
          url: recorded.url,
          storageId: recorded.storageId,
          alt: altFromFileName(cmd.fileName),
          width: cmd.naturalWidth,
          height: cmd.naturalHeight,
          framework,
        })
        reply(cmd.requestId, snippet, null)
      } catch (err) {
        console.warn('[image-upload-bridge] upload failed', err)
        reply(cmd.requestId, null, messageForThrownError(err))
      }
    }

    return onPortMessage<CommandPortMessage>(port, (msg) => {
      if (msg.kind === 'request-image-upload') void handle(msg)
    })
  }, [ports, backend])
}
