import type { ReactNode } from 'react'
// The one non-module stylesheet in the app: fonts, the Chalk/Iron tokens,
// element resets and scrollbars. Components carry their own CSS Modules.
import './global.css'

/**
 * Root of every Statecraft UI tree: the editor, the canvas iframe, play, and
 * the dogfood design system's frames (`build.frameSource`). Loads the tokens
 * and document layer. Tokens are declared on `:root`, so portals rendered into
 * `document.body` (Radix, modals) resolve them without a container.
 */
export function UiRoot({ children }: { children: ReactNode }) {
  return <>{children}</>
}
