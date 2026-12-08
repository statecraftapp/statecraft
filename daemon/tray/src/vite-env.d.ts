/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Override the production Convex deployment URL. Build-time only;
   *  see `LoginView.tsx` and the tray README for rationale. */
  readonly VITE_CONVEX_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
