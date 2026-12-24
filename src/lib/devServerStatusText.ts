// Text shown on a design system's settings and YAML pages when its live dev
// server fails to start, stops unexpectedly, or reports non-fatal warnings.

import type { DevServerNotice } from '../../backend/lib/devServerAccess';

const GENERIC_FAILURE_TITLES = new Set([
  'The dev server did not start',
  'The dev server stopped',
  'Build failed',
]);

function asSentenceText(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return '';
  return /[.!?…:]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export interface DevServerCalloutOptions {
  personalRunning?: boolean;
  teamRunning?: boolean;
}

export interface DevServerCalloutBlock {
  text: string;
  preWrap?: boolean;
}

export interface DevServerCalloutContent {
  title: string;
  blocks: DevServerCalloutBlock[];
  paragraphs: string[];
}

/**
 * Build the heading and body blocks for a `DevServerNotice`.
 * Accepts either `{ personalRunning, teamRunning }` or a legacy boolean
 * `personalRunning` argument.
 */
export function devServerCalloutContent(
  notice: DevServerNotice,
  opts: DevServerCalloutOptions | boolean = {},
): DevServerCalloutContent {
  const { personalRunning = false, teamRunning = false } =
    typeof opts === 'boolean' ? { personalRunning: opts, teamRunning: false } : opts;

  if (notice.status === 'running') {
    const blocks: DevServerCalloutBlock[] = notice.warnings
      .map((w) => asSentenceText(w.message))
      .filter(Boolean)
      .map((text) => ({ text, preWrap: text.includes('\n') }));
    return {
      title:
        notice.warnings.length === 1
          ? 'Live server warning'
          : `Live server warnings (${notice.warnings.length})`,
      blocks,
      paragraphs: blocks.map((b) => b.text),
    };
  }

  const stopped = notice.error.title === 'The dev server stopped';
  const teamOnlyOff = notice.source === 'team' && personalRunning;
  const localOnlyOff = notice.source === 'personal' && teamRunning;
  const prefix = teamOnlyOff
    ? 'Team server live editing is off'
    : localOnlyOff
      ? 'Local live editing is off'
      : 'Live editing is off';
  const title = stopped
    ? `${prefix}: the dev server stopped`
    : `${prefix}: the dev server did not start`;

  const blocks: DevServerCalloutBlock[] = [];
  const hasSpecificTitle =
    Boolean(notice.error.title) && !GENERIC_FAILURE_TITLES.has(notice.error.title);
  const detail =
    notice.error.detail && notice.error.detail.trim() !== notice.error.title.trim()
      ? notice.error.detail.trim()
      : '';
  const multilineDetail = detail.includes('\n');

  if (hasSpecificTitle && detail && !multilineDetail) {
    blocks.push({ text: `${asSentenceText(notice.error.title)} ${detail}` });
  } else {
    if (hasSpecificTitle) {
      blocks.push({ text: asSentenceText(notice.error.title) });
    }
    if (detail) {
      blocks.push({ text: detail, preWrap: multilineDetail });
    }
  }

  if (teamOnlyOff) {
    blocks.push({
      text: 'A personal dev server registered to your account is running (used on the computer that runs it); other workspace members use the published bundle.',
    });
  } else if (localOnlyOff) {
    blocks.push({
      text: "Frames are using the team server's dev server, so local edits in your folder will not show until your dev server starts.",
    });
  } else {
    blocks.push({
      text: 'Frames are using the published bundle, so new CSS classes and live component edits will not show until the dev server starts.',
    });
  }

  if (notice.error.suggestion) {
    const suggestion = asSentenceText(notice.error.suggestion);
    blocks.push({ text: suggestion, preWrap: suggestion.includes('\n') });
  }
  for (const w of notice.warnings) {
    const text = asSentenceText(w.message);
    if (text) blocks.push({ text, preWrap: text.includes('\n') });
  }
  return {
    title,
    blocks,
    paragraphs: blocks.map((b) => b.text),
  };
}
