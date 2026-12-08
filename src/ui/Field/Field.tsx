import {
  createContext, forwardRef, useContext, useId,
  type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
} from 'react'
import { cx } from '../cx'
import s from './Field.module.css'

type FieldCtx = { id: string; describedBy?: string; invalid: boolean }
const FieldContext = createContext<FieldCtx | null>(null)

/** Label, control, hint and error, wired together for assistive tech. */
export function Field({
  label, labelStyle = 'caps', hint, error, id, children,
}: {
  label: ReactNode
  /** `caps` is the mono uppercase label; `sentence` is a quieter sentence-case label for settings forms. */
  labelStyle?: 'caps' | 'sentence'
  hint?: ReactNode
  /** Shown in place of the hint, and marks the control invalid. */
  error?: ReactNode
  /** Defaults to a generated id; the control inside picks it up. */
  id?: string
  children: ReactNode
}) {
  const auto = useId()
  const fieldId = id ?? auto
  const noteId = `${fieldId}-note`
  const note = error ?? hint
  return (
    <FieldContext.Provider value={{ id: fieldId, describedBy: note ? noteId : undefined, invalid: !!error }}>
      <div className={s.field}>
        <label className={labelStyle === 'caps' ? s.label : s.sentenceLabel} htmlFor={fieldId}>{label}</label>
        {children}
        {note ? <div id={noteId} className={error ? s.error : s.hint}>{note}</div> : null}
      </div>
    </FieldContext.Provider>
  )
}

/** A field label on its own, for a control that is not a single input (a group of radios, a custom picker). */
export function FieldLabel({
  htmlFor, labelStyle = 'caps', children,
}: { htmlFor?: string; labelStyle?: 'caps' | 'sentence'; children: ReactNode }) {
  return <label className={labelStyle === 'caps' ? s.label : s.sentenceLabel} htmlFor={htmlFor}>{children}</label>
}

type ControlStyle = {
  /** `lg` is the 40px control on a raised form card, with an accent focus ring. */
  size?: 'regular' | 'sm' | 'lg'
  /** Sits on a secondary surface — modal bodies, recessed panels. */
  onPanel?: boolean
  mono?: boolean
  invalid?: boolean
}

function useControl(id: string | undefined, invalid: boolean | undefined, describedBy: string | undefined) {
  const ctx = useContext(FieldContext)
  return {
    id: id ?? ctx?.id,
    'aria-invalid': (invalid ?? ctx?.invalid) || undefined,
    'aria-describedby': describedBy ?? ctx?.describedBy,
  }
}

function controlClass({ size, onPanel, mono }: ControlStyle, ...extra: string[]) {
  return cx(s.input, size === 'sm' && s.sm, size === 'lg' && s.lg, onPanel && s.onPanel, mono && s.monoInput, ...extra)
}

export type InputProps = ControlStyle & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'size'>

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size, onPanel, mono, invalid, id, 'aria-describedby': describedBy, ...rest },
  ref,
) {
  return <input ref={ref} className={controlClass({ size, onPanel, mono })} {...useControl(id, invalid, describedBy)} {...rest} />
})

export type TextareaProps = ControlStyle & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'className' | 'style'>

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { size, onPanel, mono, invalid, id, 'aria-describedby': describedBy, ...rest },
  ref,
) {
  return <textarea ref={ref} className={controlClass({ size, onPanel, mono }, s.textarea)} {...useControl(id, invalid, describedBy)} {...rest} />
})

export type SelectProps = ControlStyle & {
  /**
   * What the closed select shows in place of the chosen option's text: a row
   * with a tile, a name and grey meta. The native select stays on top,
   * transparent, so clicking, the keyboard and screen readers all reach it.
   */
  face?: ReactNode
} & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'style' | 'size'>

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { size, onPanel, mono, invalid, id, 'aria-describedby': describedBy, face, children, ...rest },
  ref,
) {
  const control = useControl(id, invalid, describedBy)
  if (face !== undefined) {
    return (
      <span className={s.selectShell}>
        <span aria-hidden className={controlClass({ size, onPanel, mono }, s.select, s.face)}>{face}</span>
        <select ref={ref} className={s.overlay} {...control} {...rest}>
          {children}
        </select>
      </span>
    )
  }
  return (
    <select ref={ref} className={controlClass({ size, onPanel, mono }, s.select)} {...control} {...rest}>
      {children}
    </select>
  )
})

export type CheckboxProps = {
  /** Renders a clickable label beside the box. */
  label?: ReactNode
  /** `lg` is a 20px rounded box: the lead of a row you pick (a journey to import). */
  size?: 'md' | 'lg'
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'style' | 'type' | 'size'>

export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox({ label, size = 'md', ...rest }, ref) {
  const box = <input ref={ref} type="checkbox" className={cx(s.checkbox, size === 'lg' && s.checkboxLg)} {...rest} />
  return label ? <label className={s.checkLabel}>{box}{label}</label> : box
})
