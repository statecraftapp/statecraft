// Helpers for editing JSX/template source in "stripped" space, meaning with the
// internal ` data-pid="..."` plumbing attributes hidden from the user, and for
// merging those edits back onto the full pid-carrying source.
//
// The editor-side CodePanel (floating Code window) and any other consumer share
// this one implementation.

// ` data-pid="..."` attributes are internal plumbing, so strip them from what the user sees.
const PID_ATTR_RE = / data-pid="[^"]*"/g;

export const stripPids = (code: string): string => code.replace(PID_ATTR_RE, '');

// Map an offset in stripped code back to the corresponding offset in full code,
// skipping over any `data-pid="..."` spans.
export const mapStrippedToFull = (full: string, strippedOffset: number): number => {
  let f = 0;
  let s = 0;
  while (s < strippedOffset && f < full.length) {
    if (full.startsWith(' data-pid="', f)) {
      const closeQuote = full.indexOf('"', f + ' data-pid="'.length);
      if (closeQuote >= 0) {
        f = closeQuote + 1;
        continue;
      }
    }
    f++;
    s++;
  }
  return f;
};

// Apply an edit made in stripped-space back onto the full-pid source,
// preserving existing pids for untouched elements. It does not run the
// Babel-based pid backfill; callers debounce that separately to avoid parsing
// on every keystroke.
export const mergeStrippedEdit = (oldFull: string, newStripped: string): string => {
  const oldStripped = stripPids(oldFull);
  if (oldStripped === newStripped) return oldFull;
  let p = 0;
  const minLen = Math.min(oldStripped.length, newStripped.length);
  while (p < minLen && oldStripped.charCodeAt(p) === newStripped.charCodeAt(p)) p++;
  let s = 0;
  while (
    s < oldStripped.length - p &&
    s < newStripped.length - p &&
    oldStripped.charCodeAt(oldStripped.length - 1 - s) === newStripped.charCodeAt(newStripped.length - 1 - s)
  ) s++;
  const fullStart = mapStrippedToFull(oldFull, p);
  const fullEnd = mapStrippedToFull(oldFull, oldStripped.length - s);
  const replacement = newStripped.substring(p, newStripped.length - s);
  return oldFull.substring(0, fullStart) + replacement + oldFull.substring(fullEnd);
};
