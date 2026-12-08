import type { CSSProperties } from 'react'

/**
 * Drop undefined keys from an inline style. React writes an undefined key as
 * an empty string, and an empty longhand (`paddingTop`) written after its
 * shorthand (`padding`) clears what the shorthand set.
 */
export function definedStyle(style: CSSProperties): CSSProperties {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(style)) if (v !== undefined) out[k] = v
  return out as CSSProperties
}
