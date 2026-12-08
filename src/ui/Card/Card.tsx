import { forwardRef, type ElementType, type HTMLAttributes, type ReactNode } from 'react'
import { cx } from '../cx'
import { definedStyle } from '../style'
import { space, type Length, type Space } from '../tokens'
import { Eyebrow } from '../Text/Text'
import s from './Card.module.css'

export type CardProps = {
  as?: ElementType
  /**
   * `plain` sits on the page, `quiet` is recessed, `outline` has no fill,
   * `dashed` marks an empty slot. `raised` is a white card lifted by a hairline
   * ring and a faint shadow, with no padding by default: its content is rows,
   * grids or a padded body you choose.
   */
  tone?: 'plain' | 'quiet' | 'outline' | 'dashed' | 'raised'
  /** Body padding. Defaults to 4 (16px), or 0 on `raised`. */
  padding?: Space
  paddingX?: Space
  paddingY?: Space
  /** Uppercase mono label above the body. */
  eyebrow?: ReactNode
  /** Cap the height and scroll the content (a transcript). */
  maxHeight?: Length
  /** Header title, above a hairline. */
  title?: ReactNode
  /** Grey text at the end of the header: a count, a note. */
  meta?: ReactNode
  /** Action at the end of the header, after `meta`. */
  headerAction?: ReactNode
  /** A grey band under the body: a total and the button that acts on it. */
  footer?: ReactNode
  children?: ReactNode
} & Omit<HTMLAttributes<HTMLElement>, 'className' | 'style' | 'title'>

export const Card = forwardRef<HTMLElement, CardProps>(function Card(
  { as: As = 'div', tone = 'plain', padding, paddingX, paddingY, eyebrow, maxHeight, title, meta, headerAction, footer, children, ...rest },
  ref,
) {
  const pad = padding ?? (tone === 'raised' ? 0 : 4)
  const bodyStyle = definedStyle({
    padding: space(pad),
    paddingInline: paddingX === undefined ? undefined : space(paddingX),
    paddingBlock: paddingY === undefined ? undefined : space(paddingY),
    maxHeight,
    overflowY: maxHeight === undefined ? undefined : 'auto',
  })
  // With a header or footer the padding and scroll belong to the body between
  // them; without, the card is the body, exactly as before the slots existed.
  if (title !== undefined || meta !== undefined || headerAction !== undefined || footer !== undefined) {
    return (
      <As ref={ref} className={cx(s.card, s[tone], s.slotted)} {...rest}>
        {title !== undefined || meta !== undefined || headerAction !== undefined ? (
          <div className={s.header}>
            {title !== undefined ? <h2 className={s.title}>{title}</h2> : <span />}
            {meta !== undefined || headerAction !== undefined ? (
              <span className={s.headerEnd}>
                {meta !== undefined ? <span className={s.meta}>{meta}</span> : null}
                {headerAction}
              </span>
            ) : null}
          </div>
        ) : null}
        <div className={s.body} style={bodyStyle}>
          {eyebrow ? <div className={s.eyebrow}><Eyebrow>{eyebrow}</Eyebrow></div> : null}
          {children}
        </div>
        {footer !== undefined ? <div className={s.footer}>{footer}</div> : null}
      </As>
    )
  }
  return (
    <As
      ref={ref}
      className={cx(s.card, s[tone])}
      style={bodyStyle}
      {...rest}
    >
      {eyebrow ? <div className={s.eyebrow}><Eyebrow>{eyebrow}</Eyebrow></div> : null}
      {children}
    </As>
  )
})
