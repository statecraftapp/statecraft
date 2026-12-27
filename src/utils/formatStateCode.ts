import prettier from 'prettier/standalone';
import babelPlugin from 'prettier/plugins/babel';
import estreePlugin from 'prettier/plugins/estree';
import htmlPlugin from 'prettier/plugins/html';

const PID_RE = /\bdata-pid="([^"]+)"/g;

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
      formatted = await prettier.format(fullCode, {
        parser: 'html',
        plugins: [htmlPlugin],
        tabWidth: 2,
        printWidth: 80,
        htmlWhitespaceSensitivity: 'ignore',
      });
    } else {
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

    const result = formatted.trimEnd();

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
