// Build-time configuration injected via esbuild `define` (see build.mjs).
// Override defaults with STATECRAFT_BACKEND_URL and STATECRAFT_SITE_URL.

declare const __BACKEND_URL__: string
declare const __SITE_URL__: string
declare const __CLIENT_HEADER__: string
declare const __TOKENS_CSS__: string
declare const __FONT_LIST__: { file: string; family: string; weight: number }[]

// Backend deployment HTTP API origin. The extension talks to it
// directly over `/api/{query,mutation,action}` (see backendHttp.ts).
export const BACKEND_URL: string = __BACKEND_URL__

// Editor SPA origin. Used for the `/auth/extension` PKCE handoff page and the
// `…/w/<ws>/trace/<runId>` deep link opened after a capture.
export const SITE_URL: string = __SITE_URL__

// Sent as the Backend-Client header on every request; version is stamped from package.json at build time.
export const BACKEND_CLIENT_HEADER: string = __CLIENT_HEADER__

// The app's design tokens (src/ui/Root/chalk-tokens.css + chalk-chrome.css),
// inlined by build.mjs. The content script injects these into its shadow root;
// popup.html gets the same text substituted straight into its <style> block.
export const TOKENS_CSS: string = __TOKENS_CSS__

// The bundled woff2 files, for registering with the FontFace API.
export const FONT_LIST = __FONT_LIST__
