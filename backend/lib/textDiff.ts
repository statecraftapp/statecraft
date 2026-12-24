import fastDiff from 'fast-diff'
import * as Y from 'yjs'

/**
 * Apply a minimal edit from `oldStr` to `newStr` onto a Y.Text.
 *
 * AST-driven mutations in this codebase produce an entirely new code string per
 * operation. Naively clearing and re-inserting the whole string would explode
 * CRDT op counts and destroy merge semantics when two peers edit concurrently.
 * Instead, we diff against the Y.Text's current value and apply the smallest
 * set of insert/delete ops that realize the change. That preserves correct
 * merging for both the text editor and the AST path.
 */
export function applyTextDiff(ytext: Y.Text, newStr: string): void {
  const oldStr = ytext.toString()
  if (oldStr === newStr) return
  const diff = fastDiff(oldStr, newStr)
  let idx = 0
  for (const [op, text] of diff) {
    if (op === 0) {
      idx += text.length
    } else if (op === -1) {
      ytext.delete(idx, text.length)
    } else {
      ytext.insert(idx, text)
      idx += text.length
    }
  }
}
