// Transcript writer for a Figma import run.
//
// Two things live here rather than in each call site:
//
// 1. The index. A Figma import is two worker invocations of the same run: the
//    survey worker exits at `awaiting_pick`, and `markFramesPicked` dispatches a
//    fresh one for the build. `listTurns` orders by the `by_run` index on
//    `[runId, turnIndex]`, so if the build restarts numbering at 0 its turns
//    interleave into the survey's and the transcript reads as nonsense. The
//    writer is seeded once per invocation from `getLastTurnIndex` and owns the
//    counter from then on, so no call site can forget to advance it.
//
// 2. Best-effort. A transcript is observability, not correctness. A failed turn
//    write must never take down an import that is otherwise succeeding, so every
//    write is caught and logged. The counter still advances: a gap in the
//    numbering is harmless, a collision is not.

import type { BackendClientWrapper } from '../backendClient.js';
import type { Id } from '../../../../backend/_generated/dataModel.js';
import { log } from '../log.js';

export interface FigmaTurnWriter {
  /** A step boundary. Rendered as an accent marker in the run page's transcript. */
  phase(phase: string, label?: string): Promise<void>;
  /** Prose from the agent, or a short synthetic note from the processor. */
  message(role: 'user' | 'assistant' | 'system', content: string): Promise<void>;
  /** A tool call and its payload, shown behind a disclosure. */
  toolUse(content: string): Promise<void>;
}

export function makeFigmaTurnWriter(
  client: BackendClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
  startIndex: number,
): FigmaTurnWriter {
  let next = startIndex;

  const write = async (
    role: 'user' | 'assistant' | 'system' | 'tool',
    kind: 'message' | 'tool_use' | 'tool_result' | 'phase',
    content: string,
  ) => {
    const turnIndex = next++;
    try {
      await client.raw.mutation(client.api.figmaImports.appendTurn, {
        serviceToken,
        runId,
        turnIndex,
        role,
        content,
        kind,
      });
    } catch (err) {
      log.warn('figma appendTurn failed (non-fatal)', { runId, turnIndex, error: String(err) });
    }
  };

  return {
    // `label` is the phase's own detail: the frame being built, the count that
    // was found. `RunReasoning` renders it after the slug.
    phase: (phase, label) => write('system', 'phase', JSON.stringify(label ? { phase, label } : { phase })),
    message: (role, content) => write(role, 'message', content),
    toolUse: (content) => write('tool', 'tool_use', content),
  };
}

/**
 * Resume this run's turn numbering. Falls back to 0 when the query fails.
 * A duplicated index scrambles ordering, but so does refusing to start, and
 * only one of those loses the import.
 */
export async function resumeTurnIndex(
  client: BackendClientWrapper,
  serviceToken: string,
  runId: Id<'runs'>,
): Promise<number> {
  try {
    const last = (await client.raw.query(client.api.figmaImports.getLastTurnIndex, {
      serviceToken,
      runId,
    })) as number;
    return typeof last === 'number' ? last + 1 : 0;
  } catch (err) {
    log.warn('figma turn-index resume failed; starting at 0', { runId, error: String(err) });
    return 0;
  }
}
