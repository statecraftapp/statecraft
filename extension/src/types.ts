// Message protocol between the popup, the background service worker, and the
// injected content script. One discriminated union per direction.

export type Framework = 'react' | 'vue'

export interface DesignSystemOption {
  id: string
  name: string
  framework: Framework
}

export interface ProjectOption {
  id: string
  name: string
  framework: Framework
}

export interface WorkspaceOption {
  id: string
  name: string
  slug: string
  role: string
}

// Where a captured page should land. Mirrors traceRuns.create's destination.
export type CaptureDestination =
  | { kind: 'new-project'; designSystemId: string }
  | { kind: 'existing-project'; projectId: string }

export interface CaptureConfig {
  workspaceId: string
  destination: CaptureDestination
  note?: string
}

// The payload the content script hands back after the user presses Enter.
export interface CapturedPage {
  digest: string
  title: string
  url: string
  // Selected element's viewport rect (CSS px) + the page's device pixel ratio,
  // so the background can crop the captureVisibleTab image to the element.
  rect: { x: number; y: number; width: number; height: number }
  devicePixelRatio: number
}

// -- popup → background --------------------------------------------------------

export type PopupRequest =
  | { type: 'GET_STATE' }
  | { type: 'SIGN_IN' }
  | { type: 'SIGN_OUT' }
  | { type: 'LIST_DESIGN_SYSTEMS'; workspaceId: string }
  | { type: 'LIST_PROJECTS'; workspaceId: string }
  | { type: 'START_CAPTURE'; config: CaptureConfig }

export interface BackgroundState {
  signedIn: boolean
  email?: string
  workspaces?: WorkspaceOption[]
  error?: string
}

// -- content → background ------------------------------------------------------

export type ContentMessage =
  // Take the screenshot first, as its own round trip, while the page is still
  // free of any of our own UI. Only once this resolves does the content script
  // draw its "Capturing…" toast and send CAPTURED. Merging the two would put
  // the toast on screen before the shot (see the note in content.ts).
  | { type: 'CAPTURE_SHOOT'; rect: CapturedPage['rect']; devicePixelRatio: number }
  | { type: 'CAPTURED'; page: CapturedPage }
  | { type: 'CAPTURE_CANCELLED' }
