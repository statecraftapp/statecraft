// Run `statecraft publish` where builds run.

import { runBuild, type BuildResult } from '../buildHost/index.js';

const BIN = process.env.STATECRAFT_BIN ?? 'statecraft';

/** `runPublish` takes no cancel signal, so it never ends as cancelled. */
export type PublishOutcome = Exclude<BuildResult, { kind: 'cancelled' }>;

/**
 * The build runs the repository's own code, so the only credential it gets is
 * the publish token, which works for this one design system. It is passed in
 * the environment because any account can read a command line.
 *
 * `VITE_BACKEND_URL` points the CLI at this worker's server. Without it the CLI
 * uses the address it was compiled with.
 */
export function runPublish(opts: {
  args: string[];
  cwd: string;
  token: string;
  timeoutMs: number;
}): Promise<PublishOutcome> {
  return runBuild({
    bin: BIN,
    args: opts.args,
    cwd: opts.cwd,
    env: {
      STATECRAFT_TOKEN: opts.token,
      STATECRAFT_NON_INTERACTIVE: '1',
      VITE_BACKEND_URL: process.env.VITE_BACKEND_URL ?? process.env.BACKEND_URL ?? '',
    },
    timeoutMs: opts.timeoutMs,
  }) as Promise<PublishOutcome>;
}
