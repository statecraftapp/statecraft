import { BrowserAuthHandoff } from './browserAuthHandoff'
import { extensionChannel } from './browserAuthChannels'

// Browser side of the Chrome/Firefox extension's PKCE sign-in handoff, mounted
// at `/auth/extension`. The extension opens this via
// `chrome.identity.launchWebAuthFlow`; on Authorize it redirects back to the
// WebAuthFlow return URL with a one-shot ticket the extension redeems for its
// own Backend session. Shared implementation lives in `browserAuthHandoff.tsx`.
export function ExtensionAuthApp() {
  return <BrowserAuthHandoff channel={extensionChannel} />
}
