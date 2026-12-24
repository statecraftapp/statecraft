import { BackendReactClient } from '../../server/runtime/react'
import { runtimeConfig } from './runtimeConfig'

const url = runtimeConfig().backendUrl

export const backendClient: BackendReactClient | null = url
  ? new BackendReactClient(url)
  : null

export function requireBackend(): BackendReactClient {
  if (!backendClient) {
    throw new Error('Backend is not configured. Set VITE_BACKEND_URL and restart.')
  }
  return backendClient
}
