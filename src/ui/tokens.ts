// Typed handles on the Chalk tokens in Root/chalk-tokens.css. Components take
// these as props so a consumer picks a step on the scale, never a raw value.

export type Space =
  | 0 | 0.5 | 1 | 1.5 | 2 | 2.5 | 3 | 3.5 | 4 | 4.5 | 5 | 5.5
  | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 14 | 16 | 18

export function space(step: Space): string {
  return step === 0 ? '0' : `var(--space-${String(step).replace('.', '-')})`
}

export type FontSize = '3xs' | '2xs' | 'xs' | 'sm' | 'base' | 'md' | 'lg' | 'xl' | '2xl' | '3xl'
export type FontWeight = 'regular' | 'medium' | 'semibold' | 'bold'

/** Text colour roles. `primary`…`tertiary` are the label hierarchy (--text-0…3). */
export type Tone =
  | 'primary' | 'strong' | 'secondary' | 'tertiary'
  | 'accent' | 'error' | 'success' | 'warning' | 'inherit'

export const toneColor: Record<Tone, string> = {
  primary: 'var(--text-0)',
  strong: 'var(--text-1)',
  secondary: 'var(--text-2)',
  tertiary: 'var(--text-3)',
  accent: 'var(--accent)',
  error: 'var(--error)',
  success: 'var(--success)',
  warning: 'var(--warning)',
  inherit: 'inherit',
}

/** A length: a number is pixels, a string is passed through (`'100%'`, `'40ch'`). */
export type Length = number | string
