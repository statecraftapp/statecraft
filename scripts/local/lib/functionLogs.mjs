// Copies the backend functions' warnings and errors to the launcher's log.
//
// The backend keeps what functions log (console.warn, console.error) in its
// own stream, not in its process output, so on a team server the container
// log would never show why an email failed or a scheduled job broke. This
// follows that stream, the same one `npx convex logs` reads.

const linePattern = /^\[(ERROR|WARN)\]/;

function lineText(line) {
  if (typeof line === 'string') return linePattern.test(line) ? line : null;
  // Newer backends send { level, messages }.
  if (line && typeof line === 'object' && /^(ERROR|WARN)$/i.test(line.level ?? '')) {
    const text = Array.isArray(line.messages) ? line.messages.join(' ') : String(line.messages ?? '');
    return `[${String(line.level).toUpperCase()}] ${text}`;
  }
  return null;
}

/** The lines worth showing from one batch of entries. */
export function interestingLines(entries) {
  const out = [];
  for (const e of entries ?? []) {
    const id = e.identifier ?? 'function';
    for (const line of e.logLines ?? []) {
      const text = lineText(line);
      if (text) out.push(`${id}: ${text}`);
    }
    // A request's error reaches the person who made it. A scheduled job's or
    // a cron's reaches nobody, so it goes here.
    if (e.kind === 'Completion' && e.error && (e.caller === 'Scheduler' || e.caller === 'Cron')) {
      out.push(`${id}: [ERROR] ${String(e.error).split('\n')[0]}`);
    }
  }
  return out;
}

/**
 * Follows the stream until `stop()` is called.
 * @param {{ convexUrl: string, adminKey: string, log: (line: string) => void }} opts
 */
export function followFunctionLogs({ convexUrl, adminKey, log, fetchImpl = fetch }) {
  let stopped = false;
  let controller = null;
  const run = async () => {
    // Start from now: what happened before this start was shown then.
    let cursor = Date.now();
    let failures = 0;
    while (!stopped) {
      try {
        controller = new AbortController();
        const res = await fetchImpl(`${convexUrl}/api/stream_function_logs?cursor=${cursor}`, {
          headers: { Authorization: `Convex ${adminKey}` },
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json();
        for (const line of interestingLines(body.entries)) log(`[functions] ${line}`);
        if (typeof body.newCursor === 'number') cursor = body.newCursor;
        failures = 0;
        // The stream answers as soon as any function runs, and the worker
        // polls every second or so. One request a second is plenty.
        await new Promise((r) => setTimeout(r, 1000));
      } catch {
        if (stopped) return;
        failures += 1;
        await new Promise((r) => setTimeout(r, Math.min(30_000, 1000 * 2 ** Math.min(failures, 5))));
      }
    }
  };
  run();
  return {
    stop() {
      stopped = true;
      controller?.abort();
    },
  };
}
