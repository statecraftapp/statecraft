const PID_RE = /\bdata-pid="([^"]+)"/g;
const STANDALONE_PID_LINE_RE = /\r?\n[ \t]+(data-pid="[^"]*")/g;

function extractPids(code: string): string[] {
  const out: string[] = [];
  let m: RegExpExecArray | null;
  PID_RE.lastIndex = 0;
  while ((m = PID_RE.exec(code)) !== null) {
    out.push(m[1]);
  }
  return out;
}

/**
 * Formats a state's full source (including `data-pid` attributes) with Prettier.
 *
 * Formatting operates directly on the full pid-carrying source — NEVER on
 * stripped source routed through `mergeStrippedEdit`, which would wipe every
 * `data-pid` on a whole-document reformat and orphan comments/transitions.
 *
 * Prettier and its parser plugins are loaded lazily on first call so they stay
 * out of the initial editor bundle.
 *
 * Returns the formatted full source, or `null` if the source has a syntax error
 * or if formatting would drop any `data-pid`.
 */
export async function formatStateCode(
  fullCode: string,
  framework: 'react' | 'vue',
): Promise<string | null> {
  if (!fullCode.trim()) return fullCode;

  const beforePids = extractPids(fullCode);

  try {
    let formatted: string;
    if (framework === 'vue') {
      const [{ default: prettier }, { default: htmlPlugin }] = await Promise.all([
        import('prettier/standalone'),
        import('prettier/plugins/html'),
      ]);
      formatted = await prettier.format(fullCode, {
        parser: 'html',
        plugins: [htmlPlugin],
        tabWidth: 2,
        printWidth: 80,
        htmlWhitespaceSensitivity: 'ignore',
      });
    } else {
      const [
        { default: prettier },
        { default: babelPlugin },
        { default: estreePlugin },
      ] = await Promise.all([
        import('prettier/standalone'),
        import('prettier/plugins/babel'),
        import('prettier/plugins/estree'),
      ]);
      formatted = await prettier.format(fullCode, {
        parser: 'babel',
        plugins: [babelPlugin, estreePlugin],
        semi: false,
        tabWidth: 2,
        printWidth: 80,
      });
      // Prettier may prefix an expression statement with `;` or wrap in `(\n...\n)`
      // in edge cases; unwrap a bare outer `(...)` if it wraps the whole expression.
      formatted = formatted.trim();
      if (formatted.startsWith(';')) {
        formatted = formatted.slice(1).trim();
      }
      if (formatted.startsWith('(') && formatted.endsWith(')')) {
        const inner = formatted.slice(1, -1).trim();
        if (inner.startsWith('<') && inner.endsWith('>')) {
          formatted = inner;
        }
      }
    }

    // Keep `data-pid="..."` attached inline on the preceding line so `stripPids`
    // (` / data-pid="[^"]*"/g `) never leaves behind a blank line inside wrapped tags.
    const result = formatted.trimEnd().replace(STANDALONE_PID_LINE_RE, ' $1');

    // Safety invariant: formatting must never lose or reorder any data-pid.
    const afterPids = extractPids(result);
    if (
      beforePids.length !== afterPids.length ||
      beforePids.some((pid, i) => pid !== afterPids[i])
    ) {
      return null;
    }

    return result;
  } catch {
    return null;
  }
}
