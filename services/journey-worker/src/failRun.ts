// Recording that a run failed — the one part of a processor that is not
// allowed to fail quietly.
//
// Every processor has a local `fail()` that writes a terminal status and then
// appends a transcript turn saying why. All six were the same shape, and all
// six were wrong the same way: one try block around both writes, one catch that
// logged and returned `void`. That produced two distinct bugs.
//
// The first is a lie by omission. `fail()` returning normally told the caller
// nothing about whether the run had actually been marked failed. On 2026-08-06
// the status write itself failed (the worker had lost its network); `fail()`
// logged `fail() side-effects failed` and returned; the processor finished; and
// the row sat in `building` forever, rendering as a healthy in-progress build
// (STATECRAFT-55).
//
// The second is subtler: because both writes shared a catch, a failed
// *transcript* write produced the identical log line and identically discarded
// the fact that the status write had succeeded. A cosmetic turn could make a
// real terminal state look like a stranded run.
//
// So: the status write is the thing that matters, and it has exactly three
// outcomes. The transcript is best-effort, strictly afterwards, and can only
// ever warn.

import { log } from './log.js';
import { describeError } from './errors.js';
import { isCancelStateError, isStaleAttemptError, isTerminalStateError } from './backendClient.js';

export interface RecordFailureOpts {
  /** Short subsystem tag for the log line, e.g. `ds` or `pr-review`. */
  label: string;
  runId: string;
  phase: string;
  /** Writes the terminal status. The call that must not fail silently. */
  writeStatus: () => Promise<void>;
  /** Best-effort transcript entry. Never affects the outcome. */
  writeTranscript?: () => Promise<void>;
}

/**
 * Returns normally once the run is terminal — either because we made it so, or
 * because somebody else already had.
 *
 * Throws if the run is stranded, which is the point: the run envelope
 * (`runEnvelope.ts`) catches it and tries again through `workerSession.failRun`.
 * If that cannot land either, the next worker's boot sweep ends the run.
 */
export async function recordFailure(opts: RecordFailureOpts): Promise<void> {
  const { label, runId, phase, writeStatus, writeTranscript } = opts;

  try {
    await writeStatus();
  } catch (err) {
    // The three legitimate ways to lose ownership of a row: a newer attempt
    // fenced us out, a cancel moved it under us, or it is already terminal
    // because the boot sweep, the envelope or an operator got there first. None is a
    // failure — the run ended, just not by our hand.
    if (isStaleAttemptError(err) || isCancelStateError(err) || isTerminalStateError(err)) {
      log.info(`${label}: run already owned by someone else — leaving its terminal state alone`, {
        runId,
        phase,
        reason: describeError(err),
      });
      return;
    }
    log.errorWithCause(`${label}: could not mark the run failed — run is stranded`, err, {
      runId,
      phase,
    });
    throw err;
  }

  if (!writeTranscript) return;
  try {
    await writeTranscript();
  } catch (err) {
    log.warn(`${label}: failure recorded, but its transcript turn did not save`, {
      runId,
      error: describeError(err),
    });
  }
}
