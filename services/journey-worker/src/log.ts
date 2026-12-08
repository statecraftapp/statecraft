// Tiny structured-ish logger. Writes to stdout/stderr as
// `<level> <ts> <fields> <msg>`.

import { describeError } from './errors.js';

type Level = 'debug' | 'info' | 'warn' | 'error';

function emit(
  level: Level,
  msg: string,
  fields?: Record<string, unknown>,
  cause?: unknown,
): void {
  const ts = new Date().toISOString();
  const fieldStr = fields
    ? ' ' +
      Object.entries(fields)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? JSON.stringify(v) : v}`)
        .join(' ')
    : '';
  const line = `${level.padEnd(5)} ${ts}${fieldStr} ${msg}`;
  if (level === 'error' || level === 'warn') {
    console.error(line);
  } else {
    console.log(line);
  }
  // Keep the thrown value's stack and `cause` chain, which the line above
  // flattens to a message.
  if (level === 'error' && cause !== undefined) console.error(cause);
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => emit('debug', msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => emit('info', msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => emit('warn', msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => emit('error', msg, fields),
  /**
   * Log an error while keeping the thrown value intact.
   *
   * Use this wherever a run dies. `String(err)` on a failed `fetch` yields the
   * useless `TypeError: fetch failed` and throws away `error.cause`, which is
   * the only place undici records the real reason (ENOTFOUND, ECONNRESET,
   * UND_ERR_CONNECT_TIMEOUT). This renders the whole cause chain into the log
   * line and hands the original error to the tracker so the stack survives too.
   */
  errorWithCause: (msg: string, err: unknown, fields?: Record<string, unknown>) =>
    emit('error', msg, { ...(fields ?? {}), error: describeError(err) }, err),
};
