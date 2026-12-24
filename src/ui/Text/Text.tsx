import { forwardRef, type ElementType, type HTMLAttributes, type ReactNode } from 'react'
import { cx } from '../cx'
import { toneColor, type FontSize, type FontWeight, type Length, type Tone } from '../tokens'
import s from './Text.module.css'

const lineHeights = { none: '1', tight: 'var(--lh-tight)', normal: 'var(--lh-normal)', relaxed: 'var(--lh-relaxed)' }

export type TextProps = {
  as?: ElementType
  size?: FontSize
  tone?: Tone
  weight?: FontWeight
  mono?: boolean
  align?: 'start' | 'center' | 'end'
  lineHeight?: keyof typeof lineHeights
  truncate?: boolean
  /** Keep authored line breaks (error messages, logs). */
  preWrap?: boolean
  /** Tighter tracking (-0.01em), for a medium-weight row or card title. */
  tight?: boolean
  /** Clamp to this many lines with an ellipsis. */
  clamp?: number
  /** Break anywhere, for a long unbroken value (a path, a URL, a hash). */
  breakAll?: boolean
  maxWidth?: Length
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLElement>, 'className' | 'style'>

/** Body copy. Every property is a step on the type scale; unset means inherit. */
export const Text = forwardRef<HTMLElement, TextProps>(function Text(
  { as: As = 'span', size, tone, weight, mono, align, lineHeight, truncate, preWrap, tight, clamp, breakAll, maxWidth, children, ...rest },
  ref,
) {
  return (
    <As
      ref={ref}
      className={cx(s.text, mono && s.mono, truncate && s.truncate, preWrap && s.preWrap, tight && s.tight, !!clamp && s.clamp, breakAll && s.breakAll)}
      style={{
        fontSize: size && `var(--fs-${size})`,
        color: tone && toneColor[tone],
        fontWeight: weight && `var(--fw-${weight})`,
        textAlign: align,
        lineHeight: lineHeight && lineHeights[lineHeight],
        maxWidth,
        WebkitLineClamp: clamp,
      }}
      {...rest}
    >
      {children}
    </As>
  )
})

export type HeadingProps = {
  level?: 1 | 2 | 3 | 4
  /** Override the level's weight (a medium section heading). */
  weight?: FontWeight
  /** Render a different element than the level implies, keeping the look. */
  as?: ElementType
  tone?: Tone
  truncate?: boolean
  /** Read by screen readers but not shown, for a page whose visible title is not a heading. */
  visuallyHidden?: boolean
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLHeadingElement>, 'className' | 'style'>

export const Heading = forwardRef<HTMLHeadingElement, HeadingProps>(function Heading(
  { level = 2, as, tone, weight, truncate, visuallyHidden, children, ...rest },
  ref,
) {
  const As = as ?? (`h${level}` as ElementType)
  return (
    <As
      ref={ref}
      className={cx(s.heading, s[`h${level}`], truncate && s.truncate, visuallyHidden && s.visuallyHidden)}
      style={tone || weight ? { color: tone && toneColor[tone], fontWeight: weight && `var(--fw-${weight})` } : undefined}
      {...rest}
    >
      {children}
    </As>
  )
})

export function Eyebrow({
  as: As = 'div', tone, children, ...rest
}: { as?: ElementType; tone?: Tone; children?: ReactNode } & Omit<HTMLAttributes<HTMLElement>, 'className' | 'style'>) {
  return (
    <As className={s.eyebrow} style={tone ? { color: toneColor[tone] } : undefined} {...rest}>
      {children}
    </As>
  )
}
