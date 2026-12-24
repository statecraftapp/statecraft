/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Override the production Backend deployment URL. Build-time only;
   *  see `LoginView.tsx` and the tray README for rationale. */
  readonly VITE_BACKEND_URL?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
