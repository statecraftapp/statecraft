// Extracts class names from a design system's emitted CSS as the authority for
// `commit_state`'s unknown-class check (no hardcoded allow-list).
//
// Returns `null` (disabling the check) when:
// - `tailwind.render.enabled` loads Tailwind CDN in-frame (utilities are on-demand).
// - No CSS is published or fetchable (e.g., runtime CSS-in-JS systems).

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

// ---- Utility-class resolution ---------------------------------------------
// `ParsedDs.tailwindInFrame` only reflects whether the Tailwind CDN is injected.
// A `kind: live` DS built from a Tailwind repo compiles utilities into its own
// stylesheet (`tailwindInFrame: false`), so we measure coverage against the
// shared `utilitySurface.json` literals (also used by the daemon and inspector).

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
