import diff from 'fast-diff';

export const MAX_DIFF_LINES = 2000;
export const DEFAULT_CONTEXT_LINES = 3;

export type DiffLineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface LineDiffResult {
  hunks: DiffHunk[];
  allLines: DiffLine[];
  additions: number;
  deletions: number;
  truncated: boolean;
}

function splitLines(text: string | null | undefined): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

/**
 * Line-mode Myers diff built on `fast-diff` (already in `package.json`).
 * Caps each side at `maxLines` (default 2,000) so huge files stay responsive.
 */
export function computeLineDiff(
  before: string | null | undefined,
  after: string | null | undefined,
  opts?: { contextLines?: number; maxLines?: number },
): LineDiffResult {
  const contextLines = Math.max(0, opts?.contextLines ?? DEFAULT_CONTEXT_LINES);
  const maxLines = Math.max(1, opts?.maxLines ?? MAX_DIFF_LINES);

  const rawOld = splitLines(before);
  const rawNew = splitLines(after);
  const truncated = rawOld.length > maxLines || rawNew.length > maxLines;
  const oldLines = truncated ? rawOld.slice(0, maxLines) : rawOld;
  const newLines = truncated ? rawNew.slice(0, maxLines) : rawNew;

  // Map each unique line string to a unique BMP code unit outside surrogates.
  // With maxLines <= 2000 per side, total unique lines <= 4000, so
  // 0x0100..0x10A0 never approaches the surrogate block (0xD800..0xDFFF).
  const lineToChar = new Map<string, string>();
  const charToLine: string[] = [];
  const encode = (lines: string[]): string => {
    let out = '';
    for (const line of lines) {
      let ch = lineToChar.get(line);
      if (ch === undefined) {
        const idx = charToLine.length;
        // Skip surrogate range defensively if caller passes a custom large maxLines.
        const code = idx + 0x0100 >= 0xd800 ? idx + 0x0900 : idx + 0x0100;
        ch = String.fromCharCode(code);
        lineToChar.set(line, ch);
        charToLine.push(line);
      }
      out += ch;
    }
    return out;
  };

  const encodedOld = encode(oldLines);
  const encodedNew = encode(newLines);
  const rawDiff = diff(encodedOld, encodedNew);

  const allLines: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  let additions = 0;
  let deletions = 0;

  for (const [op, chunk] of rawDiff) {
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i);
      const idx = code >= 0xe000 ? code - 0x0900 : code - 0x0100;
      const text = charToLine[idx] ?? '';
      if (op === diff.EQUAL) {
        allLines.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text });
      } else if (op === diff.DELETE) {
        deletions++;
        allLines.push({ kind: 'del', oldLine: oldLine++, newLine: null, text });
      } else if (op === diff.INSERT) {
        additions++;
        allLines.push({ kind: 'add', oldLine: null, newLine: newLine++, text });
      }
    }
  }

  // Group changed lines with `contextLines` of surrounding context into hunks.
  const changedIndices: number[] = [];
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].kind !== 'context') changedIndices.push(i);
  }

  const hunks: DiffHunk[] = [];
  if (changedIndices.length > 0) {
    let start = Math.max(0, changedIndices[0] - contextLines);
    let end = Math.min(allLines.length - 1, changedIndices[0] + contextLines);

    const flush = (s: number, e: number) => {
      const slice = allLines.slice(s, e + 1);
      const firstOld = slice.find((l) => l.oldLine !== null)?.oldLine ?? 0;
      const firstNew = slice.find((l) => l.newLine !== null)?.newLine ?? 0;
      const oldCount = slice.filter((l) => l.oldLine !== null).length;
      const newCount = slice.filter((l) => l.newLine !== null).length;
      hunks.push({
        oldStart: firstOld,
        oldCount,
        newStart: firstNew,
        newCount,
        lines: slice,
      });
    };

    for (let k = 1; k < changedIndices.length; k++) {
      const idx = changedIndices[k];
      const nextStart = Math.max(0, idx - contextLines);
      const nextEnd = Math.min(allLines.length - 1, idx + contextLines);
      if (nextStart <= end + 1) {
        end = Math.max(end, nextEnd);
      } else {
        flush(start, end);
        start = nextStart;
        end = nextEnd;
      }
    }
    flush(start, end);
  }

  return { hunks, allLines, additions, deletions, truncated };
}
