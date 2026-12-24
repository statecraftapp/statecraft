// The render harness's error shape and its classifier, shared by the React
// and Vue paths.
//
// Extracted from `renderHarness.ts` when the Vue path landed (issue #245).
// `renderHarness.ts` imports the Vue renderer and the Vue renderer needs the
// classifier, so leaving these where they were would have made the two modules
// import each other. The categories themselves are framework-neutral: both
// paths report the same vocabulary, so `buildAutoRefinementText` in
// `index.ts` and the DS-import prompts stay framework-agnostic.

/** Classification we attach when the cause is recognizable. */
export type RenderErrorCategory =
  | 'parse_error'
  | 'undefined_access'
  | 'unknown_component'
  | 'invalid_element_type'
  | 'render_threw'
  // A provider/context the component reads from wasn't supplied. This is the
  // dominant DS-import failure (react-jss/MUI/styled-components reading
  // `theme` from a context with no `ThemeProvider`; on the Vue side an
  // `inject()` with no matching `provide` in the frame). Distinct from
  // `undefined_access` only so the prompt can point the agent straight
  // at `frameSource` as the fix.
  | 'missing_context'
  // The DS bundle couldn't be loaded, so the harness never reached this
  // state's render. Surfaced per-state (rather than as a `fatal`) so the
  // agent's auto-refinement loop fires and sees a concrete error
  // message it can act on, instead of falsely greenlighting every state.
  | 'bundle_load_failed';

export interface RenderError {
  /** Short message, typically the thrown Error's message. */
  message: string;
  /** Stack trace if available. Capped at ~2KB to keep prompt usage bounded. */
  stack?: string;
  category?: RenderErrorCategory;
  /**
   * The design system's own source that threw, as `file:line:col`, mapped back
   * through the build's source maps (issue #257). Set only for
   * `bundle_load_failed`, a throw during module evaluation, where the
   * message on its own names neither a file nor a library and the offending
   * call is routinely several imports away from any component in the manifest.
   * Absent when the bundle carries no maps or the frame is unrecognisable;
   * this attribution is extra information, not required for the error to be
   * usable.
   */
  module?: string;
}

export function classifyError(err: unknown): RenderError {
  const e = err as Error;
  const message = e?.message ?? String(err);
  const stack = e?.stack ? clampStack(e.stack) : undefined;

  let category: RenderErrorCategory = 'render_threw';
  if (/theme|provider|context|useContext|inject/i.test(message)) {
    category = 'missing_context';
  } else if (/can't access property|Cannot read propert|undefined.*default/i.test(message)) {
    category = 'undefined_access';
  } else if (/element type is invalid/i.test(message)) {
    category = 'invalid_element_type';
  } else if (/is not defined|ReferenceError/i.test(message)) {
    category = 'unknown_component';
  }
  return { message, stack, category };
}

const MAX_STACK_BYTES = 2048;

export function clampStack(stack: string): string {
  if (stack.length <= MAX_STACK_BYTES) return stack;
  return stack.slice(0, MAX_STACK_BYTES) + '\n…(truncated)';
}
