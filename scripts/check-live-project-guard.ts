// A project in Trash keeps its row, so a plain read of `projects` still finds
// it. Read projects through `backend/lib/liveProject.ts`. Where a project in
// Trash must be included, say why in an `// includes-trash: reason` comment on
// one of the 3 lines above the read.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../backend');

const READS = [
  /\.query\(\s*['"]projects['"]/,
  // Finds `db.get(projectId)`, `db.get(args.sourceProjectId!)` and casts of them.
  /\bdb\.get\(\s*[\w.!?]*project_?Id\b/i,
  // A normalised ID loses its name, so look at what the result is called.
  /\b(?:project|proj|seedRow)\b[^=\n]*=[^=\n]*\bdb\.get\(/,
];

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return /^(_generated|__tests__)$/.test(entry.name) ? [] : files(full);
    return entry.name.endsWith('.ts') ? [full] : [];
  });
}

const problems: string[] = [];
let reads = 0;
for (const file of files(BACKEND_DIR)) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || !READS.some((re) => re.test(line))) return;
    reads += 1;
    // The query often starts on the line above, so look a little further up.
    if (lines.slice(Math.max(0, i - 3), i).some((l) => /includes-trash: \S/.test(l))) return;
    problems.push(`backend/${path.relative(BACKEND_DIR, file)}:${i + 1}  ${line.trim()}`);
  });
}

// With no reads found, the patterns above no longer match the code.
if (reads === 0) problems.push('No read of `projects` was found. Update the patterns in this script.');

if (problems.length > 0) {
  for (const p of problems) console.error(`✗ ${p}`);
  console.error(
    `\n${problems.length} problem(s). Read the project through backend/lib/liveProject.ts, ` +
      'or add an `// includes-trash: reason` comment above the read.',
  );
  process.exit(1);
}
console.log(`check-live-project-guard: ok. ${reads} reads include projects in Trash, each with a reason.`);
