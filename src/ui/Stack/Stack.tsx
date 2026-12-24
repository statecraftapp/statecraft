import { forwardRef, type CSSProperties, type ElementType, type HTMLAttributes, type ReactNode } from 'react'
import { cx } from '../cx'
import { definedStyle } from '../style'
import { space, type Length, type Space } from '../tokens'
import s from './Stack.module.css'

type Align = 'start' | 'center' | 'end' | 'stretch' | 'baseline'
type Justify = 'start' | 'center' | 'end' | 'between' | 'around'

const alignMap: Record<Align, string> = {
  start: 'flex-start', center: 'center', end: 'flex-end', stretch: 'stretch', baseline: 'baseline',
}
const justifyMap: Record<Justify, string> = {
  start: 'flex-start', center: 'center', end: 'flex-end', between: 'space-between', around: 'space-around',
}

export type StackProps = {
  as?: ElementType
  direction?: 'column' | 'row'
  gap?: Space
  align?: Align
  justify?: Justify
  wrap?: boolean
  /** Fill the remaining space in a parent stack. */
  grow?: boolean
  /** Hold its size in a parent stack. */
  noShrink?: boolean
  /** A row that stacks vertically below 768px. */
  collapse?: boolean
  padding?: Space
  paddingX?: Space
  paddingY?: Space
  paddingTop?: Space
  paddingBottom?: Space
  width?: Length
  maxWidth?: Length
  minWidth?: Length
  height?: Length
  minHeight?: Length
  maxHeight?: Length
  /** Scroll this region instead of growing: a page body under a fixed header. */
  scroll?: boolean
  children?: ReactNode
  /** Runtime geometry only (measured or dragged values). Layout goes through props. */
  style?: CSSProperties
} & Omit<HTMLAttributes<HTMLElement>, 'className' | 'style'>

/** Flex layout on the spacing scale. `Row` is the horizontal form. */
export const Stack = forwardRef<HTMLElement, StackProps>(function Stack(
  {
    as: As = 'div', direction = 'column', gap, align, justify, wrap, grow, noShrink, collapse,
    padding, paddingX, paddingY, paddingTop, paddingBottom, width, maxWidth, minWidth, height, minHeight, maxHeight, scroll, style, children, ...rest
  },
  ref,
) {
  const layout: CSSProperties = definedStyle({
    gap: gap === undefined ? undefined : space(gap),
    alignItems: align && alignMap[align],
    justifyContent: justify && justifyMap[justify],
    padding: padding === undefined ? undefined : space(padding),
    paddingInline: paddingX === undefined ? undefined : space(paddingX),
    paddingBlock: paddingY === undefined ? undefined : space(paddingY),
    paddingTop: paddingTop === undefined ? undefined : space(paddingTop),
    paddingBottom: paddingBottom === undefined ? undefined : space(paddingBottom),
    width, maxWidth, minWidth, height, minHeight, maxHeight,
    ...style,
  })

  return (
    <As
      ref={ref}
      className={cx(s.stack, direction === 'row' && s.row, wrap && s.wrap, grow && s.grow, noShrink && s.noShrink, collapse && s.collapse, scroll && s.scroll)}
      style={layout}
      {...rest}
    >
      {children}
    </As>
  )
})

export const Row = forwardRef<HTMLElement, Omit<StackProps, 'direction'>>(function Row(props, ref) {
  return <Stack ref={ref} direction="row" align="center" {...props} />
})
