/**
 * Deployment URLs, read at runtime where a server supplies them and from the
 * Vite build otherwise.
 *
 * `npm run dev` reads `VITE_*` values from the Vite build. A local install or
 * team server ships ONE prebuilt editor and canvas that have to work against
 * whatever URLs the launcher was given, so the launcher's static server injects
 *
 *   <script>window.__STATECRAFT_CONFIG__ = {...}</script>
 *
 * into `index.html` / `canvas.html` ahead of the module scripts. Every read of
 * a deployment URL goes through here so the two sources cannot disagree.
 *
 * Imported by both the editor and the canvas bundle, so it must stay free of
 * anything either bundle cannot load.
 */

export interface RuntimeConfig {
  backendUrl?: string
  backendSiteUrl?: string
  editorOrigin?: string
  canvasOrigin?: string
  /** The public Play viewer's origin (`canvasOrigin` on a team server, `play.localhost:<editor port>` on one machine). */
  playOrigin?: string
  /** A local single-user install: sign in automatically, no accounts. */
  localMode?: boolean
  /**
   * Presented to the `local-user` sign-in provider. Injected into the editor
   * page only, never the canvas or the play viewer. See `backend/localUser.ts`
   * for why it exists.
   */
  localSignInSecret?: string
}

declare global {
  interface Window {
    __STATECRAFT_CONFIG__?: RuntimeConfig
  }
}

function injected(): RuntimeConfig {
  if (typeof window === 'undefined') return {}
  return window.__STATECRAFT_CONFIG__ ?? {}
}

function viteEnv(): Record<string, string | undefined> {
  // Read defensively: this module is shared with the canvas bundle.
  return (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {}
}

export function runtimeConfig(): Required<Pick<RuntimeConfig, 'localMode'>> &
  Omit<RuntimeConfig, 'localMode'> {
  const env = viteEnv()
  const inj = injected()
  return {
    backendUrl: inj.backendUrl ?? env.VITE_BACKEND_URL,
    backendSiteUrl: inj.backendSiteUrl ?? env.VITE_BACKEND_SITE_URL,
    editorOrigin: inj.editorOrigin ?? env.VITE_EDITOR_ORIGIN,
    canvasOrigin: inj.canvasOrigin ?? env.VITE_CANVAS_ORIGIN,
    playOrigin: inj.playOrigin,
    localMode: inj.localMode === true,
    localSignInSecret: inj.localSignInSecret,
  }
}
