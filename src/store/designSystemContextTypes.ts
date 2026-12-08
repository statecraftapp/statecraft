/**
 * Shared types for the design system context.
 *
 * Extracted from `DesignSystemContext.tsx` so the canvas-side provider
 * (`src/canvas/contexts/CanvasDesignSystemContext.tsx`) can import them
 * without pulling the editor-only context implementation. Mirror of the
 * `projectContextValue.ts` pattern.
 *
 * The canvas's Vite config aliases `store/DesignSystemContext` to the
 * canvas provider so editor-authored components importing it get the
 * canvas implementation at runtime. Without these types in a separate
 * module the alias would loop (canvas context importing the editor
 * context for types).
 */

import type { DesignSystemAdapter } from '../types/designSystem'
import type { ResolveErrorHint } from '../adapters/resolver'

export interface CustomAdapterError {
  id: string
  name: string
  message: string
}

export interface CustomAdapterPending {
  id: string
  name: string
}

/**
 * Truth about what state the active design system is in. Render surfaces
 * (canvas, play route, component snippet previews) switch on `kind` and
 * never call into a `ready` adapter's scope when it isn't actually ready.
 */
export type AdapterStatus =
  | { kind: 'ready'; adapter: DesignSystemAdapter }
  | { kind: 'pending'; name: string }
  | { kind: 'error'; name: string; message: string; hint?: ResolveErrorHint }
  | { kind: 'missing'; requestedId: string }
  | { kind: 'none' }
