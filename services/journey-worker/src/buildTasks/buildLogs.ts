// Read the logs the CLI leaves in its build folder. On a timeout they are the
// only evidence of what the build was doing. A missing one is not an error.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const SCRATCH_LOGS = ['install.log', 'workspace-build.log', 'build.log'] as const;

export async function collectBuildLogs(bases: string[]): Promise<string> {
  const chunks: string[] = [];
  const seen = new Set<string>();
  for (const base of bases) {
    let dirs: string[];
    try {
      const entries = await fs.readdir(base, { withFileTypes: true });
      dirs = [base, ...entries.filter((e) => e.isDirectory()).map((e) => path.join(base, e.name))];
    } catch {
      continue; // this base does not exist; the other one may
    }
    for (const dir of dirs) {
      for (const name of SCRATCH_LOGS) {
        const file = path.join(dir, name);
        if (seen.has(file)) continue;
        seen.add(file);
        try {
          const body = await fs.readFile(file, 'utf8');
          const tail = tailLines(stripAnsi(body), 40);
          if (tail) chunks.push(`\n\n--- last 40 lines of ${name} ---\n${tail}`);
        } catch {
          // log not written for this phase, which is expected; keep going
        }
      }
    }
  }
  return chunks.join('');
}

// Strip ANSI color/cursor escape sequences. pnpm and npm color their output by
// default, which clutters the captured stderr.
export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '');
}

export function tailLines(s: string, n: number): string {
  const lines = s.split(/\r?\n/);
  return lines.slice(-n).join('\n').trim();
}
