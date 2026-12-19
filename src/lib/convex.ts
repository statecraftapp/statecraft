import { ConvexReactClient } from '../../server/runtime/react'
import { runtimeConfig } from './runtimeConfig'

const url = runtimeConfig().convexUrl

export const convexClient: ConvexReactClient | null = url
  ? new ConvexReactClient(url)
  : null

export function requireConvex(): ConvexReactClient {
  if (!convexClient) {
    throw new Error('Convex is not configured. Set VITE_CONVEX_URL and restart.')
  }
  return convexClient
}
