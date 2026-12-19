// The `yjsUpdates` / `yjsUpdateBodies` pair must only ever be touched through
// `convex/lib/yjsLog.ts`.
//
// Why a script and not a convention (issue #266): the update bytes were split
// out of the `yjsUpdates` row because listing a project's ids read its entire
// history and blew Convex's 16 MB per-execution cap. That split only holds while
// every write puts the bytes in the body table and every delete removes both
// halves. A site that inserts a metadata row without a body serves an empty
// update — a silently corrupted CRDT doc, surfacing far from the cause — and a
// site that deletes only the metadata leaks a blob forever.
//
// This is the same failure the previous side-table split (`designSystemBodies`)
// hit: a second hand-rolled copy of the write path drifted, and the drift was
// invisible. One helper is necessary but not sufficient, because nothing stops
// the NEXT site being written by hand. This check is the part that catches that.
//
// It also pins `findMergeWindow`, the pure rule behind server-side compaction.
// Its edge cases are the ones that fail silently: a head row already at the size
// cap must be SKIPPED rather than blocking (a pure prefix-merge stalls there
// forever), and a row with no known size must never be merged blind, because
// guessing could produce a document Convex rejects.
//
// There is no test framework in this repo (see CLAUDE.md), so this follows the
// `scripts/check-*.ts` convention: `npm run check-yjs-log-guard`, non-zero exit
// on any failure.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findMergeWindow, MAX_ROW_BYTES } from '../convex/yjsCompaction';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CONVEX_DIR = path.join(REPO_ROOT, 'convex');

// The one module that owns both tables, and the generated API surface.
const ALLOWED = new Set([
  'lib/yjsLog.ts',
  'schema.ts',
]);
const ALLOWED_PREFIXES = ['_generated/'];

type Finding = { file: string; line: number; text: string; why: string };

const RULES: Array<{ re: RegExp; why: string }> = [
  {
    re: /\.insert\(\s*['"]yjsUpdates['"]/,
    why: "insert a log row via appendYjsRow() — a bare insert has no body row, so the update reads back empty",
  },
  {
    re: /\.insert\(\s*['"]yjsUpdateBodies['"]/,
    why: "body rows are written by appendYjsRow(), which keeps them paired with their metadata row",
  },
  {
    re: /\.query\(\s*['"]yjsUpdates['"]/,
    why: "read the log via readYjsMetasForProject() / readYjsBytesByIds() so the read stays metadata-only",
  },
  {
    re: /\.query\(\s*['"]yjsUpdateBodies['"]/,
    why: "read bodies via readYjsBodyById() / readYjsBytesByIds() so the read budget is applied",
  },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function isAllowed(rel: string): boolean {
  if (ALLOWED.has(rel)) return true;
  return ALLOWED_PREFIXES.some((p) => rel.startsWith(p));
}

const findings: Finding[] = [];
for (const file of walk(CONVEX_DIR)) {
  const rel = path.relative(CONVEX_DIR, file);
  if (isAllowed(rel)) continue;
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((text, i) => {
    // Skip comments — the tables are named in prose in several places, and a
    // guard that fires on documentation teaches people to delete the docs.
    const trimmed = text.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    for (const rule of RULES) {
      if (rule.re.test(text)) {
        findings.push({ file: rel, line: i + 1, text: trimmed, why: rule.why });
      }
    }
  });
}

// A positive assertion too: the guard is worthless if the helper it points at
// stops existing or stops being the thing that pairs the two tables.
const helper = fs.readFileSync(path.join(CONVEX_DIR, 'lib/yjsLog.ts'), 'utf8');
const helperProblems: string[] = [];
if (!/insert\('yjsUpdates'/.test(helper) || !/insert\('yjsUpdateBodies'/.test(helper)) {
  helperProblems.push(
    'convex/lib/yjsLog.ts no longer writes both tables — appendYjsRow must insert the metadata row AND its body',
  );
}

// --- findMergeWindow ---------------------------------------------------------

type Meta = { _id: string; _creationTime: number; clientId: string; kind: 'update'; byteLength?: number };
let n = 0;
const m = (byteLength?: number): Meta => ({
  _id: `id${n++}`,
  _creationTime: n,
  clientId: 'c',
  kind: 'update',
  byteLength,
});

const windowProblems: string[] = [];
function expectWindow(label: string, metas: Meta[], want: { start: number; end: number } | null) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const got = findMergeWindow(metas as any);
  const same =
    (got === null && want === null) ||
    (got !== null && want !== null && got.start === want.start && got.end === want.end);
  if (!same) {
    windowProblems.push(
      `findMergeWindow: ${label} — expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`,
    );
  }
}

const SMALL = 1000;
const BIG = MAX_ROW_BYTES - 10;

expectWindow('a single row can never be merged', [m(SMALL)], null);
expectWindow('two small rows merge', [m(SMALL), m(SMALL)], { start: 0, end: 2 });
// Grows while rows fit, stops before the one that would overflow.
expectWindow('the window stops before exceeding the cap', [m(SMALL), m(SMALL), m(BIG)], {
  start: 0,
  end: 2,
});
expectWindow('adjacent near-cap rows cannot pair', [m(BIG), m(BIG)], null);
expectWindow('all rows fit -> one window', [m(SMALL), m(SMALL), m(SMALL)], { start: 0, end: 3 });
// The stall guard: an oversized head is skipped, not treated as a blocker.
expectWindow('an oversized head row is skipped', [m(MAX_ROW_BYTES + 1), m(SMALL), m(SMALL)], {
  start: 1,
  end: 3,
});
expectWindow('every row oversized -> saturated', [m(MAX_ROW_BYTES + 1), m(MAX_ROW_BYTES + 1)], null);
// Never guess at an unknown size.
expectWindow('a row with no known size is not merged', [m(SMALL), m(undefined), m(SMALL)], null);
expectWindow('an unknown head is skipped like an oversized one', [m(undefined), m(SMALL), m(SMALL)], {
  start: 1,
  end: 3,
});

// --- YDocRoomManager flush coverage -------------------------------------------
// Live editor edits sit in the room manager's memory for a short flush window.
// `server/entry.ts` flushes them before any RPC into a module that reads the
// Yjs log; a reader module missing from that list would read stale content.
// Scheduled-only modules (compaction, sweeps) run in-process and are exempt.
const FLUSH_EXEMPT = new Set(['yjsCompaction', 'yjsLogSweep']);
const entrySource = fs.readFileSync(path.join(REPO_ROOT, 'server/entry.ts'), 'utf8');
const readerSetMatch = /YJS_LOG_READER_MODULES[^=]*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(entrySource);
const flushListed = new Set(
  readerSetMatch ? [...readerSetMatch[1]!.matchAll(/'([^']+)'/g)].map((mm) => mm[1]!) : [],
);
const flushProblems: string[] = [];
if (!readerSetMatch) {
  flushProblems.push('server/entry.ts no longer declares YJS_LOG_READER_MODULES');
}
for (const file of walk(CONVEX_DIR)) {
  const rel = path.relative(CONVEX_DIR, file);
  if (rel.includes(path.sep) || isAllowed(rel)) continue; // top-level modules only
  const mod = rel.replace(/\.ts$/, '');
  if (FLUSH_EXEMPT.has(mod)) continue;
  const src = fs.readFileSync(file, 'utf8');
  if (/from '\.\/lib\/(yjsLog|yjsRunReads)'/.test(src) && !flushListed.has(mod)) {
    flushProblems.push(
      `convex/${rel} reads the Yjs log but is missing from YJS_LOG_READER_MODULES in server/entry.ts`,
    );
  }
}

if (
  findings.length === 0 &&
  helperProblems.length === 0 &&
  windowProblems.length === 0 &&
  flushProblems.length === 0
) {
  console.log(
    'check-yjs-log-guard: ok — the yjs log tables are only touched through convex/lib/yjsLog.ts, ' +
      'findMergeWindow holds, and every log reader flushes live room edits first',
  );
  process.exit(0);
}

for (const p of helperProblems) console.error(`✗ ${p}`);
for (const p of windowProblems) console.error(`✗ ${p}`);
for (const p of flushProblems) console.error(`✗ ${p}`);
for (const f of findings) {
  console.error(`✗ convex/${f.file}:${f.line}\n    ${f.text}\n    ${f.why}`);
}
console.error(
  `\n${findings.length + helperProblems.length + windowProblems.length + flushProblems.length} problem(s). ` +
    'Route it through convex/lib/yjsLog.ts, or add the file to ALLOWED in scripts/check-yjs-log-guard.ts if it genuinely owns the raw rows.',
);
process.exit(1);
