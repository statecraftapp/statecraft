import React from 'react'
import ReactDOM from 'react-dom/client'
import { ConvexAuthProvider } from '@convex-dev/auth/react'
import { RouterProvider } from '@tanstack/react-router'
import { DesignSystemProvider } from './store/DesignSystemContext.tsx'
import { MissingConvexConfig } from './components/MissingConvexConfig.tsx'
import { AuthGate } from './components/AuthGate.tsx'
import { AppErrorBoundary } from './components/AppErrorBoundary.tsx'
import { convexClient } from './lib/convex.ts'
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

const convex = convexClient

// `play.*` hosts the unauthenticated public preview viewer. Same SPA bundle,
// different subdomain, so it is a distinct origin from the editor and editor
// auth state never reaches it. Every other host serves the editor. A team
// server says which origin is its viewer; `play.*` covers `npm run dev`.
function isPlayHost(): boolean {
  const playOrigin = runtimeConfig().playOrigin;
  if (playOrigin) return window.location.origin === playOrigin;
  const host = window.location.hostname;
  if (host.startsWith('play.')) return true;
  return false;
}

// `/auth/desktop` is the browser side of the desktop tray's OAuth handoff.
// It needs to run on the editor host (has Convex auth state) but mounts its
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
          convex ? (
            <ConvexAuthProvider client={convex}>
              <AuthGate>
                <DesignSystemProvider>
                  <RouterProvider router={router} />
                </DesignSystemProvider>
              </AuthGate>
            </ConvexAuthProvider>
          ) : (
            <MissingConvexConfig />
          )
        ) : (
          <PublicPlayApp />
        )}
      </AppErrorBoundary>
    </UiRoot>
  </React.StrictMode>,
)
