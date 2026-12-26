// Thin cross-browser shim. Chrome/Edge expose the `chrome.*` namespace with
// promise-returning APIs under MV3; Firefox exposes the same surface under
// `browser.*` (also promise-based). We normalize to one `ext` object and add a
// couple of promisified helpers for the calls whose Chrome callback signatures
// we want to await uniformly.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const g = globalThis as any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const ext: typeof chrome = g.browser ?? g.chrome

// `launchWebAuthFlow` returns a Promise in Firefox and in Chrome MV3 (when no
// callback is passed), but Chrome's types still model the callback form.
//
// Await the promise; do not pass a callback. On Firefox `ext` is the `browser`
// namespace, which is promise-only: a callback argument is silently ignored, so
// the callback form never fires and sign-in hangs forever with the popup stuck
// on "Signing in…". Both targets (chrome110+ / firefox121+, per the manifests)
// return a promise when called with details alone, so that form is the only one
// that works on both. The cast is only to get past Chrome's callback-shaped
// types.
type WebAuthFlowDetails = Parameters<typeof chrome.identity.launchWebAuthFlow>[0]

export async function launchWebAuthFlow(
  details: WebAuthFlowDetails,
): Promise<string> {
  const redirectUrl = (await (
    ext.identity.launchWebAuthFlow as unknown as (
      d: WebAuthFlowDetails,
    ) => Promise<string | undefined>
  )(details)) as string | undefined
  if (!redirectUrl) throw new Error('Authorization was cancelled.')
  return redirectUrl
}

export function getRedirectURL(): string {
  return ext.identity.getRedirectURL()
}
