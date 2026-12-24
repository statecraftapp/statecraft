import { BACKEND_URL, BACKEND_CLIENT_HEADER } from './config'

// Minimal Backend HTTP client for the extension's background service worker.
// Mirrors the desktop tray's Rust client (daemon/core/src/backend_client.rs):
// POST `{ path, format: 'backend_encoded_json', args: [args] }` to
// `/api/{query,mutation,action}`, Bearer JWT, `{ status, value }` envelope.
// We hand-roll it rather than bundle the `backend` package so the worker stays
// tiny and has no React/browser-client baggage. Ids/strings/numbers survive
// `backend_encoded_json` as plain JSON, which is all this extension reads.

export class BackendError extends Error {
  constructor(
    message: string,
    readonly errorData?: unknown,
  ) {
    super(message)
    this.name = 'BackendError'
  }
}

// Thrown on a 401 so the caller can refresh + retry once.
export class BackendUnauthenticated extends BackendError {}

type Endpoint = 'query' | 'mutation' | 'action'

async function callOnce(
  endpoint: Endpoint,
  path: string,
  args: Record<string, unknown>,
  token: string | null,
): Promise<unknown> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Backend-Client': BACKEND_CLIENT_HEADER,
  }
  if (token) headers.Authorization = `Bearer ${token}`

  const res = await fetch(`${BACKEND_URL}/api/${endpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ path, format: 'backend_encoded_json', args: [args] }),
  })
  const text = await res.text()
  if (res.status === 401) {
    throw new BackendUnauthenticated(`Unauthenticated calling ${path}`)
  }
  if (!res.ok) {
    throw new BackendError(`HTTP ${res.status} calling ${path}: ${text}`)
  }
  let body: { status?: string; value?: unknown; errorMessage?: string; errorData?: unknown }
  try {
    body = JSON.parse(text)
  } catch {
    throw new BackendError(`Bad JSON from ${path}: ${text.slice(0, 200)}`)
  }
  if (body.status === 'success') return body.value
  if (body.status === 'error') {
    throw new BackendError(body.errorMessage ?? `Backend ${path} error`, body.errorData)
  }
  throw new BackendError(`Unexpected Backend response for ${path}: ${text.slice(0, 200)}`)
}

export const backendQuery = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('query', path, args, token)

export const backendMutation = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('mutation', path, args, token)

export const backendAction = (path: string, args: Record<string, unknown>, token: string | null) =>
  callOnce('action', path, args, token)
