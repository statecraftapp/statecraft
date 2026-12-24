// Keyboard shortcut labels for the platform the editor runs on. The key
// handlers accept both Cmd and Ctrl, so only the label changes.

/** True when the browser or desktop app runs on macOS. */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac/i.test(navigator.userAgent);
}

/** The modifier key prefix for shortcut labels: '⌘' on macOS, 'Ctrl+' elsewhere. */
export function modKey(): string {
  return isMacPlatform() ? '⌘' : 'Ctrl+';
}
