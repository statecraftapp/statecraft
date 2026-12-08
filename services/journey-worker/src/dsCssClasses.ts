// The set of class names a design system's own emitted CSS defines: the
// authority for `commit_state`'s unknown-class check.
//
// Why this exists: a journey run on primefaces/sakai-vue committed
// `class="layout-main"`. That string appears zero times in the design system's
// 2 MB of emitted CSS; the rule that actually clears the fixed sidebar is
// `.layout-static .layout-main-container`. Content rendered underneath the
// sidebar, and every signal in the pipeline stayed green, since class names
// are invisible to `renderToString`, so the SSR render check reported ok / 0
// failures on all three states.
//
// There is no list of "valid class names" here and there must never be one:
// the only thing that can be right about a design system's classes is the CSS
// that design system's build emitted. Same rule the Tailwind inspector runs on
// (`.claude/docs/tailwind.md`).
//
// Two cases return null, meaning the check is disabled rather than "no classes":
//   - The DS loads Tailwind into the canvas frame (`tailwind.render.enabled`).
//     The play CDN generates utilities on demand, so the emitted CSS is not the
//     authority and every utility would false-flag.
//   - There is no published CSS, or it couldn't be fetched. A DS with a runtime
//     CSS-in-JS engine legitimately publishes 0 KB of CSS
//     (`reference_css_in_js_ds_zero_css_bundle`); flagging every class on one
//     would be the false-failure trap `VUE_SUPPORT.md` warns about.

import { readFileSync } from 'node:fs';
import { log } from './log.js';
import type { ParsedDs } from './yamlScope.js';

// A published stylesheet larger than this is a bundling accident, not a design
// system. Read the head and check what we can rather than stalling the run.
const MAX_CSS_BYTES = 16 * 1024 * 1024;
// Defensive ceiling on the extracted set. A Tailwind-built DS can define tens
// of thousands of classes legitimately; far past this and something is wrong
// with the parse rather than with the CSS.
const MAX_CLASS_NAMES = 200_000;

const FETCH_TIMEOUT_MS = 20_000;

/**
 * Fetch the DS's published stylesheet and extract every class name it defines.
 * Null means "don't run the check"; see the module header for the two cases.
 */
export async function fetchDsClassNames(ds: ParsedDs): Promise<string[] | null> {
  if (ds.tailwindInFrame) return null;
  if (!ds.bundleCssUrl) return null;

  let css: string;
  try {
    const res = await fetch(ds.bundleCssUrl, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      log.warn('ds css fetch failed', { status: res.status });
      return null;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength === 0) return null;
    css = new TextDecoder().decode(
      buf.byteLength > MAX_CSS_BYTES ? buf.slice(0, MAX_CSS_BYTES) : buf,
    );
  } catch (err) {
    log.warn('ds css fetch errored', { error: String(err) });
    return null;
  }

  const names = extractCssClassNames(css);
  return names.length > 0 ? names : null;
}

/**
 * Class names defined by a stylesheet.
 *
 * Scans SELECTORS only, never declaration values. A regex over the whole file
 * would collect `.5rem` out of `padding: 1.5rem` and every `.` inside a
 * `url(...)` or a font stack; the block below tracks strings, comments and
 * brace depth so the only text it ever matches against is the prelude of a
 * rule. Cheap enough for a few MB, and a mis-parse here costs a false warning
 * on real state code.
 *
 * Exported for direct testing against a real bundle.
 */
export function extractCssClassNames(css: string): string[] {
  const out = new Set<string>();
  let buf = '';
  let i = 0;
  const n = css.length;

  const flush = () => {
    if (buf.includes('.')) collectClassesFromSelector(buf, out);
    buf = '';
  };

  while (i < n && out.size < MAX_CLASS_NAMES) {
    const c = css[i];
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      // Skip the whole string: a selector can contain one (`[data-x="a.b"]`)
      // and its contents are never class names.
      const quote = c;
      i++;
      while (i < n) {
        if (css[i] === '\\') { i += 2; continue; }
        if (css[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '\\') {
      // A CSS escape inside a selector (`.md\:flex`). Keep both characters;
      // `collectClassesFromSelector` unescapes.
      buf += css.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === '{' || c === '}' || c === ';') {
      flush();
      i++;
      continue;
    }
    buf += c;
    i++;
  }
  return Array.from(out);
}

// `.` followed by a CSS identifier, where any character may be backslash-escaped.
const CLASS_IN_SELECTOR = /\.(-?(?:[_a-zA-Z\u00a0-\uffff]|\\[^\n])(?:[\w\u00a0-\uffff-]|\\[^\n])*)/g;

function collectClassesFromSelector(selector: string, out: Set<string>): void {
  // An at-rule prelude (`@media (min-width: 48rem)`) is not a selector.
  if (selector.trimStart().startsWith('@')) return;
  CLASS_IN_SELECTOR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLASS_IN_SELECTOR.exec(selector)) !== null) {
    const name = unescapeCssIdent(m[1]);
    if (name) out.add(name);
    if (out.size >= MAX_CLASS_NAMES) return;
  }
}

// `md\:flex` → `md:flex`, `w-1\/2` → `w-1/2`, `\31 23` → `123`. The numeric
// form is rare in practice but cheap to handle, and getting it wrong would
// invent a class name that no source could ever match.
function unescapeCssIdent(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') {
      out += raw[i];
      continue;
    }
    const hex = /^([0-9a-fA-F]{1,6})\s?/.exec(raw.slice(i + 1));
    if (hex) {
      out += String.fromCodePoint(parseInt(hex[1], 16));
      i += hex[0].length;
      continue;
    }
    out += raw[i + 1] ?? '';
    i += 1;
  }
  return out;
}

// ---- Do utility classes actually resolve in this design system? -----------
//
// `ParsedDs.tailwindInFrame` answers "is the Tailwind play CDN injected into
// the canvas frame" (`tailwind.render.enabled` in the YAML). That is not the
// same question as "will a utility class the agent writes have any CSS behind
// it", and treating them as one told the journey agent the opposite of the
// truth on every `kind: live` design system built from a Tailwind repo: those
// ship the compiled utilities inside their own stylesheet, so the CDN would be
// redundant and the flag is correctly false, while `flex`, `grid-cols-12` and
// `col-span-3` all resolve.
//
// The cost of getting it wrong is not a missing class. Told its classes were
// dead, the agent rewrites the page in inline styles and compensates for the
// DS components' own utility-based layout: on primefaces/sakai-vue it wrapped
// `<StatsWidget />` (four `col-span-12 lg:col-span-6 xl:col-span-3` roots meant
// for a 12-column parent) in a 4-column grid, so `span 3 of 4` put one card per
// row where the real dashboard has four across.
//
// So measure it. The probe set is `literals` from the editor's
// `utilitySurface.json`, the file the daemon already `include_str!`s for its
// safelist and the inspector already imports for its candidate list. A third
// consumer reads the same file; it does not get a copy.

interface UtilitySurface {
  literals: string[];
}

// Repo-relative from this module, which the worker image mirrors:
// `/app/services/journey-worker/src/` -> `/app/src/utils/tailwind/`.
// `services/journey-worker/Dockerfile` must COPY that directory; see the note
// there about a missing shared file killing the pool at boot.
const UTILITY_LITERALS: string[] = (() => {
  try {
    const raw = readFileSync(
      new URL('../../../src/utils/tailwind/utilitySurface.json', import.meta.url),
      'utf8',
    );
    return (JSON.parse(raw) as UtilitySurface).literals ?? [];
  } catch (err) {
    // Never fatal: without the probe set we fall back to the YAML flag, which
    // is the pre-2026-09 behaviour.
    log.warn('utility surface unreadable, styling mode falls back to the YAML flag', {
      error: String(err),
    });
    return [];
  }
})();

// Where to cut. Measured across the five design systems in the 2026-09-01 Vue
// batch, the separation is not marginal: two Tailwind-built systems at 100%
// (158/158), one partial Tailwind system at 28%, and two SCSS/Bulma systems at
// 4% and 1%. Tailwind emits only the utilities a repo actually uses, so a real
// Tailwind DS can sit well below 100%, but nothing that isn't Tailwind gets
// near 15% by accident.
export const UTILITY_COVERAGE_THRESHOLD = 0.15;

/** Share of the canonical literal utilities this stylesheet defines, 0..1. */
export function utilityCoverage(cssClassNames: readonly string[] | null | undefined): number {
  if (!cssClassNames || cssClassNames.length === 0) return 0;
  if (UTILITY_LITERALS.length === 0) return 0;
  const known = new Set(cssClassNames);
  let hits = 0;
  for (const literal of UTILITY_LITERALS) if (known.has(literal)) hits += 1;
  return hits / UTILITY_LITERALS.length;
}

/**
 * The styling mode to actually put in the prompt.
 *
 * `'tailwind'` when the frame loads Tailwind (the YAML flag) OR the design
 * system's own stylesheet already defines the utility surface. Only a system
 * whose CSS has neither gets `'inline'`, where the advice to translate the
 * source's styles into inline objects is true.
 */
export function effectiveStylingMode(
  parsedDs: ParsedDs,
  cssClassNames: readonly string[] | null | undefined,
): { mode: 'tailwind' | 'inline'; coverage: number } {
  const coverage = utilityCoverage(cssClassNames);
  if (parsedDs.tailwindInFrame) return { mode: 'tailwind', coverage };
  return {
    mode: coverage >= UTILITY_COVERAGE_THRESHOLD ? 'tailwind' : 'inline',
    coverage,
  };
}
