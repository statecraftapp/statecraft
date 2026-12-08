// Shared by the design-system and journey import run pages.

import type { RunStatusTone } from '../../ui';

/** The run card's footer line: a bold lead and the sentence after it. */
export type RunStatus = { tone: RunStatusTone; lead: string; text?: string };

/** The first non-empty line of a long error, capped for a one-line status. */
export function firstLine(text: string | undefined, cap = 160): string | undefined {
  const line = text
    ?.split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > cap ? `${line.slice(0, cap)}…` : line;
}

/**
 * The error's full text when the status line could not hold all of it, else
 * undefined. Pass the status text the card shows.
 */
export function errorBeyondStatus(lastError: string | undefined, statusText?: string): string | undefined {
  if (!lastError) return undefined;
  const full = lastError.trim();
  if (statusText !== undefined && statusText.trim() === full) return undefined;
  if (statusText === undefined && firstLine(lastError) === full) return undefined;
  return lastError;
}
