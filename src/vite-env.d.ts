/// <reference types="vite/client" />

interface ImportMetaEnv {
  // Comma-separated exact browser-extension IDs allowed to complete the
  // `/auth/extension` PKCE handoff (issue #225). See `browserAuthChannels.ts`.
  // Must be set in production or extension sign-in fails closed.
  readonly VITE_EXTENSION_REDIRECT_IDS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
