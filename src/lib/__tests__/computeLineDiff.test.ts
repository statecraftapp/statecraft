import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeLineDiff, MAX_DIFF_LINES } from '../../ui/DiffViewer/computeLineDiff';

describe('computeLineDiff', () => {
  it('computes additions, deletions, and dual line numbers', () => {
    const before = 'line1\nline2\nline3\n';
    const after = 'line1\nline2-edited\nline3\nline4\n';
    const res = computeLineDiff(before, after);

    assert.equal(res.truncated, false);
    assert.equal(res.additions, 2);
    assert.equal(res.deletions, 1);
    assert.equal(res.hunks.length, 1);
    assert.deepEqual(
      res.allLines.map((l) => [l.kind, l.oldLine, l.newLine, l.text]),
      [
        ['context', 1, 1, 'line1'],
        ['del', 2, null, 'line2'],
        ['add', null, 2, 'line2-edited'],
        ['context', 3, 3, 'line3'],
        ['add', null, 4, 'line4'],
      ],
    );
  });

  it('handles new files when before is null or empty', () => {
    const res = computeLineDiff(null, 'export const a = 1;\nexport const b = 2;\n');
    assert.equal(res.additions, 2);
    assert.equal(res.deletions, 0);
    assert.equal(res.hunks.length, 1);
    assert.equal(res.hunks[0].oldCount, 0);
    assert.equal(res.hunks[0].newCount, 2);
  });

  it('splits distant edits into separate hunks with 3 lines of context', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `row-${i + 1}`);
    const afterLines = [...lines];
    afterLines[1] = 'row-2-changed';
    afterLines[18] = 'row-19-changed';

    const res = computeLineDiff(lines.join('\n'), afterLines.join('\n'));
    assert.equal(res.hunks.length, 2);
    assert.equal(res.additions, 2);
    assert.equal(res.deletions, 2);
    // First hunk covers row-1..row-5 (indices 0..4 plus the edited line)
    assert.equal(res.hunks[0].oldStart, 1);
    assert.ok(res.hunks[1].oldStart > 12);
  });

  it('caps large inputs at MAX_DIFF_LINES and marks truncated', () => {
    const bigBefore = Array.from({ length: MAX_DIFF_LINES + 50 }, (_, i) => `b-${i}`).join('\n');
    const bigAfter = Array.from({ length: MAX_DIFF_LINES + 50 }, (_, i) =>
      i === 0 ? 'changed' : `b-${i}`,
    ).join('\n');
    const res = computeLineDiff(bigBefore, bigAfter);
    assert.equal(res.truncated, true);
    assert.equal(res.additions, 1);
    assert.equal(res.deletions, 1);
  });

  it('normalizes CRLF line endings', () => {
    const res = computeLineDiff('a\r\nb\r\n', 'a\nb\n');
    assert.equal(res.additions, 0);
    assert.equal(res.deletions, 0);
    assert.equal(res.hunks.length, 0);
  });
});
