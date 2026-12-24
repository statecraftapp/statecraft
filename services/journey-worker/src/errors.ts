// Error serialization that keeps `cause`.
//
// Node's `fetch` (undici) throws a bare `TypeError: fetch failed` and puts the
// reason that matters (`ENOTFOUND`, `ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`)
// one level down in `error.cause`. Neither `String(err)` nor `err.message` nor
// template interpolation reaches it, so a worker that logs `String(err)`
// destroys the only useful field before the line leaves the process.
//
// On 2026-08-06 a DS-import run died three times over (STATECRAFT-53/54/55) and
// all three Bugsink events read `TypeError: fetch failed` with nothing else, so
// the network reason was unrecoverable after the fact. Use `describeError` (via
// `log.errorWithCause`) at every site where a run dies.

/** How deep to walk `cause` before giving up. Chains this long are pathological. */
const MAX_CAUSE_DEPTH = 5;

/**
 * The error and its `cause` ancestors, outermost first. Cycle-guarded, because
 * a self-referencing `cause` (rare, but `AggregateError` plumbing can produce
 * one) would otherwise loop forever.
 */
export function errorCauseChain(err: unknown, maxDepth = MAX_CAUSE_DEPTH): unknown[] {
  const chain: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (current !== undefined && current !== null && chain.length < maxDepth) {
    if (typeof current === 'object' && seen.has(current)) break;
    if (typeof current === 'object') seen.add(current);
    chain.push(current);

    // undici reports a connect failure as an AggregateError with one entry per
    // address it tried, because a hostname resolving to both A and AAAA gets
    // two attempts. Verified against Node 22: `fetch('http://localhost:59999')`
    // rejects with `TypeError: fetch failed` whose cause is an AggregateError
    // carrying `code: 'ECONNREFUSED'` and `errors: [ECONNREFUSED, ECONNREFUSED]`.
    // The top-level `code` is usually set but not always, so following
    // `.errors` as well as `.cause` keeps the classification reliable.
    const aggregated = (current as { errors?: unknown }).errors;
    if (Array.isArray(aggregated)) {
      for (const inner of aggregated) {
        if (chain.length >= maxDepth) break;
        if (typeof inner === 'object' && inner !== null) {
          if (seen.has(inner)) continue;
          seen.add(inner);
        }
        chain.push(inner);
      }
    }

    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * Machine-readable identifiers down the chain: the constructor name for each
 * link, plus any `code` (Node errno / undici code) it carries. The retry
 * classifier matches on these, because `fetch failed` alone says nothing about
 * whether the request reached the server.
 */
export function errorCodeChain(err: unknown): string[] {
  const codes: string[] = [];
  for (const link of errorCauseChain(err)) {
    if (typeof link !== 'object' || link === null) continue;
    const name = (link as Error).name;
    if (typeof name === 'string' && name !== '') codes.push(name);
    const code = (link as { code?: unknown }).code;
    if (typeof code === 'string' && code !== '') codes.push(code);
  }
  return codes;
}

/**
 * One-line human-readable rendering of the whole chain, e.g.
 * `TypeError: fetch failed -> Error: getaddrinfo ENOTFOUND foo.backend.cloud [ENOTFOUND]`
 *
 * Safe on non-Error values (a thrown string, `undefined`, a plain object).
 */
/**
 * The message for a run that ended on an error nothing else handled. A coding
 * agent that stopped already says what happened, such as "Claude Code
 * stopped: …", so its message is shown as it is, with no class name.
 */
export function unexpectedRunErrorMessage(kind: string, err: unknown): { phase: string; message: string } {
  if (err instanceof Error && err.name === 'LocalAgentStoppedError') {
    return { phase: 'agent_stopped', message: err.message };
  }
  return { phase: 'worker_error', message: `The ${kind} worker hit an unexpected error: ${describeError(err)}` };
}

export function describeError(err: unknown): string {
  const chain = errorCauseChain(err);
  if (chain.length === 0) return String(err);
  return chain
    .map((link) => {
      if (typeof link !== 'object' || link === null) return String(link);
      const e = link as Error & { code?: unknown; syscall?: unknown; hostname?: unknown };
      const head = e.name ? `${e.name}: ${e.message ?? ''}` : String(link);
      const bits: string[] = [];
      if (typeof e.code === 'string') bits.push(e.code);
      if (typeof e.syscall === 'string') bits.push(e.syscall);
      if (typeof e.hostname === 'string') bits.push(e.hostname);
      return bits.length > 0 ? `${head} [${bits.join(' ')}]` : head;
    })
    .join(' -> ');
}
