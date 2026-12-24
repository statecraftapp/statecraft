import { BrowserAuthHandoff } from './browserAuthHandoff'
import { desktopChannel } from './browserAuthChannels'

// Browser side of the desktop tray's PKCE sign-in handoff, mounted at
// `/auth/desktop`. The shared implementation (and the extension variant) lives
// in `browserAuthHandoff.tsx`.
export function DesktopAuthApp() {
  return <BrowserAuthHandoff channel={desktopChannel} />
}
