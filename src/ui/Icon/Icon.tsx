import {
  ArrowUp, Check, ChevronDown, ChevronRight, CircleCheck, CircleX, Clock, Download, FileCode, Folder,
  GitBranch, Globe, Laptop, Layers, Package, Play, Route, Terminal, TriangleAlert, X,
} from 'lucide-react'
import { toneColor, type Tone } from '../tokens'

// A closed set: the run and import pages draw from these and nothing else, so
// an agent or a state cannot reach for an arbitrary glyph. Add a name here
// when a screen needs one.
const icons = {
  check: Check,
  x: X,
  circleCheck: CircleCheck,
  circleX: CircleX,
  triangleAlert: TriangleAlert,
  clock: Clock,
  play: Play,
  fileCode: FileCode,
  folder: Folder,
  package: Package,
  gitBranch: GitBranch,
  chevronRight: ChevronRight,
  chevronDown: ChevronDown,
  arrowUp: ArrowUp,
  globe: Globe,
  laptop: Laptop,
  route: Route,
  layers: Layers,
  download: Download,
  terminal: Terminal,
} as const

export type IconName = keyof typeof icons

export const ICON_NAMES = Object.keys(icons) as IconName[]

/**
 * One line icon in the current text colour. Decorative unless `label` is set,
 * in which case it is announced as an image.
 */
export function Icon({
  name, size = 16, strokeWidth = 2, tone, label,
}: {
  name: IconName
  size?: number
  strokeWidth?: number
  tone?: Tone
  /** Announce the icon. Leave unset when text beside it says the same thing. */
  label?: string
}) {
  const Glyph = icons[name]
  return (
    <Glyph
      width={size}
      height={size}
      strokeWidth={strokeWidth}
      color={tone ? toneColor[tone] : 'currentColor'}
      aria-hidden={label ? undefined : true}
      aria-label={label}
      role={label ? 'img' : undefined}
      focusable="false"
      style={{ flexShrink: 0, display: 'block' }}
    />
  )
}
