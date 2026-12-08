import type { ReactNode } from 'react'
import { UiRoot } from './Root'

// `build.frame` for the dogfood design system (statecraft.yaml): the canvas
// wraps every state in this, so a state is bare components with no wrapper.
export default function Frame({ children }: { children: ReactNode }) {
  return <UiRoot>{children}</UiRoot>
}
