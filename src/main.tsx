import React from 'react'
import ReactDOM from 'react-dom/client'
import { BackendAuthProvider } from '../server/runtime/react'
import { RouterProvider } from '@tanstack/react-router'
import { DesignSystemProvider } from './store/DesignSystemContext.tsx'
import { MissingBackendConfig } from './components/MissingBackendConfig.tsx'
import { AuthGate } from './components/AuthGate.tsx'
import { AppErrorBoundary } from './components/AppErrorBoundary.tsx'
import { backendClient } from './lib/backend.ts'
import { installBackspaceNavGuard } from './lib/backspaceNavGuard.ts'
import { installExternalLinkGuard } from './lib/externalLinkGuard.ts'
import { router } from './router.tsx'
import { translateError } from './utils/errorMessages.ts'
import { PublicPlayApp } from './play/PublicPlayApp.tsx'
import { DesktopAuthApp } from './routes/DesktopAuthApp.tsx'
import { ExtensionAuthApp } from './routes/ExtensionAuthApp.tsx'
import { UiRoot } from './ui/Root/Root.tsx'
import { runtimeConfig } from './lib/runtimeConfig.ts'
import './index.css'

// Fire-and-forget paths in collab / presence sometimes escape their .catch()
// blocks. Route them through the translator for log consistency without
// changing user-visible behavior.
window.addEventListener('unhandledrejection', (event) => {
  const translated = translateError(event.reason)
  console.error('[app error] unhandled', translated.code, event.reason)
})

const backend = backendClient

// Unauthenticated public preview viewer (`/p/<shareSlug>/s/<stateId>`). Same SPA
// bundle, distinct origin from the editor (`canvas.*` on a team server,
// `play.localhost` on one machine) so editor auth state never reaches it.
function isPlayHost(): boolean {
  const playOrigin = runtimeConfig().playOrigin;
  if (playOrigin) return window.location.origin === playOrigin;
  const host = window.location.hostname;
  if (host.startsWith('play.')) return true;
  return false;
}

// `/auth/desktop` is the browser side of the desktop tray's OAuth handoff.
// It needs to run on the editor host (has Backend auth state) but mounts its
// own top-level component rather than threading through AuthGate + the
// editor router. The handoff page has no sidebar, no workspace context,
// and does not want IndexRedirect to kick the user to the homepage after
// sign-in.
function isDesktopAuthPath(): boolean {
  return window.location.pathname === '/auth/desktop';
}

// `/auth/extension` is the browser side of the Chrome/Firefox extension's PKCE
// handoff, with the same standalone-mount rationale as `/auth/desktop`.
function isExtensionAuthPath(): boolean {
  return window.location.pathname === '/auth/extension';
}

const showPlay = isPlayHost();
const showApp = !showPlay;
const showDesktopAuth = showApp && isDesktopAuthPath();
const showExtensionAuth = showApp && isExtensionAuthPath();

// The desktop shell's WKWebView silently swallows `target="_blank"` links and
// `window.open`: no navigation event fires, so the native nav guard cannot
// redirect them either. Route them to the system browser instead. Self-gates on
// `isDesktop()`, so this is a no-op in every normal browser.
installExternalLinkGuard();

if (showApp) {
  // The desktop shell embeds the editor in a macOS WKWebView, which otherwise
  // navigates "back" on Backspace pressed outside a text field, silently
  // discarding editor state. No-op in normal browsers. See the guard's docs.
  installBackspaceNavGuard()
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <UiRoot>
      <AppErrorBoundary>
        {showDesktopAuth ? (
          <DesktopAuthApp />
        ) : showExtensionAuth ? (
          <ExtensionAuthApp />
        ) : showApp ? (
          backend ? (
            <BackendAuthProvider client={backend}>
              <AuthGate>
                <DesignSystemProvider>
                  <RouterProvider router={router} />
                </DesignSystemProvider>
              </AuthGate>
            </BackendAuthProvider>
          ) : (
            <MissingBackendConfig />
          )
        ) : (
          <PublicPlayApp />
        )}
      </AppErrorBoundary>
    </UiRoot>
  </React.StrictMode>,
)
