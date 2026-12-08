import { CONVEX_URL, CONVEX_CLIENT_HEADER } from './config'

// Minimal Convex HTTP client for the extension's background service worker.
// Mirrors the desktop tray's Rust client (daemon/core/src/convex_client.rs):
// POST `{ path, format: 'convex_encoded_json', args: [args] }` to
// `/api/{query,mutation,action}`, Bearer JWT, `{ status, value }` envelope.
// We hand-roll it rather than bundle the `convex` package so the worker stays
// tiny and has no React/browser-client baggage. Ids/strings/numbers survive
// `convex_encoded_json` as plain JSON, which is all this extension reads.

export class ConvexError extends Error {
  constructor(
    message: string,
    readonly errorData?: unknown,
  ) {
    super(message)
    this.name = 'ConvexError'
  }
}

// Thrown on a 401 so the caller can refresh + retry once.
export class ConvexUnauthenticated extends ConvexError {}

type Endpoint = 'query' | 'mutation' | 'action'

async function callOnce(
  endpoint: Endpoint,
  path: string,
  args: Record<string, unknown>,
  token: string | null,
): Promise<unknown> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Convex-Client': CONVEX_CLIENT_HEADER,
  }
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(`${CONVEX_URL}/api/${endpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path, format: 'convex_encoded_json', args: [args] }),
  })
  const text = await res.text()
  if (res.status === 401) {
    throw new ConvexUnauthenticated(`Unauthenticated calling ${path}`)
  }
  if (!res.ok) {
    throw new ConvexError(`HTTP ${res.status} calling ${path}: ${text}`)
  }
  let body: { status?: string; value?: unknown; errorMessage?: string; errorData?: unknown }
  try {
    body = JSON.parse(text)
  } catch {
    throw new ConvexError(`Bad JSON from ${path}: ${text.slice(0, 200)}`)
  }
  if (body.status === 'success') return body.value
  if (body.status === 'error') {
    throw new ConvexError(body.errorMessage ?? `Convex ${path} error`, body.errorData)
  }
  throw new ConvexError(`Unexpected Convex response for ${path}: ${text.slice(0, 200)}`)
}

export const convexQuery = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('query', path, args, token)

export const convexMutation = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('mutation', path, args, token)

export const convexAction = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('action', path, args, token)
