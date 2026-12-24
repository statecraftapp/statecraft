// Text for a failed build, shared by the callout on the design system pages
// and the "On this Mac" row.

import { Fragment } from 'react';
import type { SharedBuildFailure } from '../../backend/lib/buildFailure';

/** The label for a design system whose latest change did not build. */
export const LATEST_BUILD_FAILED = 'Latest change did not build';
/** The label for a design system whose latest change built but did not upload. */
export const LATEST_PUBLISH_FAILED = 'Latest change was not published';

/** The label for `failure`. */
export function buildFailureLabel(failure: SharedBuildFailure): string {
  return failure.stage === 'publish' ? LATEST_PUBLISH_FAILED : LATEST_BUILD_FAILED;
}

/**
 * `text` with each `backticked` part shown as code. An unmatched last
 * backtick is shown as it is, so it does not turn the rest into code.
 */
export function withCode(text: string) {
  const parts = text.split('`');
  if (parts.length % 2 === 0) {
    const last = parts.pop() ?? '';
    parts[parts.length - 1] += `\`${last}`;
  }
  return parts.map((part, i) =>
    i % 2 === 1 ? <code key={i}>{part}</code> : <Fragment key={i}>{part}</Fragment>,
  );
}

/** `text` ending with a full stop, unless it already ends with punctuation. */
export function asSentence(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?…:]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
