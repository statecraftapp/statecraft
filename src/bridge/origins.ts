/**
 * Origin discipline for the editor ↔ canvas bridge.
 *
 * Imported by both bundles. Reads the runtime config (a local install's
 * launcher injects it; see `src/lib/runtimeConfig.ts`), then Vite env vars
 * baked in at build time, falling back to dev defaults that match the local dev story (editor at
 * editor.localhost:4200, canvas at canvas.localhost:4201).
 *
 * For a server build, set:
 *   VITE_CANVAS_ORIGIN=https://canvas.statecraft.example.com   (editor build)
 *   VITE_EDITOR_ORIGIN=https://editor.statecraft.example.com   (canvas build)
 *
 * Posts that don't know their target origin yet should use '*' explicitly
 * via `UNKNOWN_ORIGIN`; the receiver still verifies `event.origin` against
 * its expected counterpart.
 */

import { runtimeConfig } from '../lib/runtimeConfig'

const DEV_CANVAS_ORIGIN = 'http://canvas.localhost:4201'
const DEV_EDITOR_ORIGIN = 'http://editor.localhost:4200'

export const UNKNOWN_ORIGIN = '*' as const

export function getCanvasOrigin(): string {
  return runtimeConfig().canvasOrigin ?? DEV_CANVAS_ORIGIN
}

export function getEditorOrigin(): string {
  return runtimeConfig().editorOrigin ?? DEV_EDITOR_ORIGIN
}
