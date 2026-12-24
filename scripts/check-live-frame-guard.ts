// A frame in Trash stays in the document, so a plain read of the frame list
// still finds it. Read frames through `orderedFrames` or `findFrame`. Where
// frames in Trash must be included, say why in an `// includes-trash: reason`
// comment on one of the 3 lines above the read.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['backend', 'server', 'src', 'services'];
const SKIP = /^(_generated|__tests__|node_modules|dist)$/;

const READ = /\bgetStates\(|\bgetArray(<.*>)?\(\s*['"]states['"]/;
/** The helper itself, and adding a frame. */
const ALLOWED = /function getStates\(|return \w+\.getArray|\bgetStates\([\w.]*\)\.push\(/;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return SKIP.test(entry.name) ? [] : files(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

const problems: string[] = [];
let reads = 0;
for (const file of DIRS.flatMap((dir) => files(path.join(ROOT, dir)))) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line) || !READ.test(line) || ALLOWED.test(line)) return;
    reads += 1;
    if (lines.slice(Math.max(0, i - 3), i).some((l) => /includes-trash: \S/.test(l))) return;
    problems.push(`${path.relative(ROOT, file)}:${i + 1}  ${line.trim()}`);
  });
}

// With no reads found, the patterns above no longer match the code.
if (reads === 0) problems.push('No read of the frame list was found. Update the patterns in this script.');

if (problems.length > 0) {
  for (const p of problems) console.error(`✗ ${p}`);
  console.error(
    `\n${problems.length} problem(s). Read frames through orderedFrames or findFrame, ` +
      'or add an `// includes-trash: reason` comment above the read.',
  );
  process.exit(1);
}
console.log(`check-live-frame-guard: ok. ${reads} reads include frames in Trash, each with a reason.`);
