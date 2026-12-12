// The Anthropic model every worker agent loop uses.
//
// The operator sets `ANTHROPIC_MODEL` in the server's environment (see
// `.env.example`). Without it, runs use `DEFAULT_ANTHROPIC_MODEL`.

export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5';

/** The model named in `env.ANTHROPIC_MODEL`, or the default when it is unset or blank. */
export function anthropicModelFrom(env: Record<string, string | undefined>): string {
  return env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
}

export const ANTHROPIC_MODEL = anthropicModelFrom(process.env);
