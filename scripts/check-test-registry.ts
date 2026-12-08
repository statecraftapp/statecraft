/**
 * Drift guard for TEST_REGISTRY.md's own arithmetic.
 *
 * The registry is a worklist, and people have to be able to trust it. Its
 * section headings used to carry adjectives such as "none of this has been run
 * against a deployment", which were true when written and silently stopped
 * being true as rows went green. §2.1 carried that sentence above fifteen ✅
 * rows.
 *
 * So the headings and the "Where it stands" table now carry numbers, and this
 * script recomputes them from the row tables. There is no way to share a
 * constant between a markdown heading and the table below it, so a drift check
 * is the right tool here.
 *
 * It also enforces the shape the file was restructured into (2026-07-22),
 * because that shape is what keeps it readable:
 *
 *   - Row tables carry only the worklist columns. Evidence prose lives in the
 *     section's "— row notes" block. Before this split there were 48,072
 *     characters of prose inside table cells and the longest single cell was
 *     2,912 characters, which renders as one unreadable line.
 *   - Every row that links to a note has one, and every note has a row.
 *   - Statuses come from the documented vocabulary and nothing else.
 *
 * Run `npm run check-test-registry`. Part of `npm run check`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const registryPath = path.resolve(__dirname, '..', 'TEST_REGISTRY.md');
if (!fs.existsSync(registryPath)) {
  process.exit(0);
}
const src = fs.readFileSync(registryPath, 'utf8');
const lines = src.split('\n');

const STATUSES = ['✅', '◐', '⏳', '⛔'] as const;
type Status = (typeof STATUSES)[number];

/** Max characters allowed in a row table's cells — the readability budget. */
const MAX_CELL = 120;

const failures: string[] = [];
const fail = (msg: string) => failures.push(msg);

type Row = { id: string; status: Status; linked: boolean; line: number };
const sections = new Map<string, Row[]>();
const noteIds = new Map<string, Set<string>>();
const headingCounts = new Map<string, Partial<Record<Status, number>> & { total?: number }>();

const SECTION_RE = /^### (2\.\d+[a-z]?) (.*)$/;
const NOTES_RE = /^### (2\.\d+[a-z]?) — row notes\s*$/;
const ROW_RE = /^\|\s*(?:\[([A-Z]\d+[a-z]?)\]\(#[a-z0-9]+\)|([A-Z]\d+[a-z]?))\s*\|/;
const NOTE_HEAD_RE = /^#### ([A-Z]\d+[a-z]?) — /;

let section: string | null = null;
let inNotes = false;

lines.forEach((line, i) => {
  const notes = NOTES_RE.exec(line);
  if (notes) {
    section = notes[1];
    inNotes = true;
    noteIds.set(section, new Set());
    return;
  }
  const sec = SECTION_RE.exec(line);
  if (sec) {
    section = sec[1];
    inNotes = false;
    if (!sections.has(section)) sections.set(section, []);

    // Parse the counts the heading claims, e.g.
    // "— **42 rows: ✅ 15 · ◐ 4 · ⏳ 21 · ⛔ 2**"
    const claim: Partial<Record<Status, number>> & { total?: number } = {};
    const total = /\*\*(\d+) rows:/.exec(sec[2]);
    if (total) claim.total = Number(total[1]);
    for (const s of STATUSES) {
      const m = new RegExp(`${s}\\s*(\\d+)`).exec(sec[2]);
      if (m) claim[s] = Number(m[1]);
    }
    // Whether a count is required can only be decided once we know the
    // section has rows. §2.0 (prerequisites) and §2.5 (pre-existing surfaces)
    // are different table shapes and legitimately have none.
    headingCounts.set(section, claim);
    return;
  }
  if (line.startsWith('## ')) {
    section = null;
    inNotes = false;
    return;
  }
  if (!section) return;

  if (inNotes) {
    const nh = NOTE_HEAD_RE.exec(line);
    if (nh) noteIds.get(section)!.add(nh[1]);
    return;
  }

  const row = ROW_RE.exec(line);
  if (!row) return;
  const id = row[1] ?? row[2];
  const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  if (cells.length !== 5) {
    fail(
      `§${section} ${id} (line ${i + 1}): row has ${cells.length} columns, expected 5 ` +
        `(# | What | Status | Driver | Blocked on). Evidence belongs in the row-notes block.`,
    );
    return;
  }
  const status = STATUSES.find((s) => cells[2].includes(s));
  if (!status) {
    fail(`§${section} ${id} (line ${i + 1}): status "${cells[2]}" is not one of ${STATUSES.join(' ')}.`);
    return;
  }
  for (const [n, cell] of cells.entries()) {
    if (cell.length > MAX_CELL) {
      fail(
        `§${section} ${id} (line ${i + 1}): column ${n + 1} is ${cell.length} chars (max ${MAX_CELL}). ` +
          `That is prose — move it to "### ${section} — row notes".`,
      );
    }
  }
  sections.get(section)!.push({ id, status, linked: Boolean(row[1]), line: i + 1 });
});

// 1. Heading counts must match the tables beneath them.
for (const [sec, rows] of sections) {
  if (!rows.length) continue;
  const claim = headingCounts.get(sec);
  if (!claim || claim.total === undefined) {
    fail(`§${sec}: ${rows.length} rows but the heading carries no count. Use "— **N rows: ✅ a · ◐ b · ⏳ c · ⛔ d**".`);
    continue;
  }
  if (claim.total !== rows.length) {
    fail(`§${sec}: heading says ${claim.total} rows, tables have ${rows.length}.`);
  }
  for (const s of STATUSES) {
    const actual = rows.filter((r) => r.status === s).length;
    const claimed = claim[s] ?? 0;
    if (claimed !== actual) fail(`§${sec}: heading says ${s} ${claimed}, tables have ${actual}.`);
  }
}

// 2. Every linked row has a note, and every note has a row.
for (const [sec, rows] of sections) {
  const notes = noteIds.get(sec) ?? new Set<string>();
  for (const r of rows) {
    if (r.linked && !notes.has(r.id)) {
      fail(`§${sec} ${r.id} (line ${r.line}): links to a note that doesn't exist.`);
    }
    if (!r.linked && notes.has(r.id)) {
      fail(`§${sec} ${r.id} (line ${r.line}): has a note but the table doesn't link to it.`);
    }
  }
  for (const id of notes) {
    if (!rows.some((r) => r.id === id)) fail(`§${sec}: note for ${id} has no row in any table.`);
  }
}

// 3. The "Where it stands" summary must match the sum of every section.
const summary = /\| \*\*Total\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \| \*\*(\d+)\*\* \|/.exec(src);
const allRows = [...sections.values()].flat();
if (!summary) {
  fail('The "Where it stands" table has no **Total** row to check against.');
} else {
  const [, total, ok, half, todo, blocked] = summary.map(Number);
  const expect: [string, number, number][] = [
    ['total', total, allRows.length],
    ['✅', ok, allRows.filter((r) => r.status === '✅').length],
    ['◐', half, allRows.filter((r) => r.status === '◐').length],
    ['⏳', todo, allRows.filter((r) => r.status === '⏳').length],
    ['⛔', blocked, allRows.filter((r) => r.status === '⛔').length],
  ];
  for (const [label, claimed, actual] of expect) {
    if (claimed !== actual) fail(`"Where it stands" says ${label} ${claimed}, the tables have ${actual}.`);
  }
}

// 4. Row ids are unique across the whole file, because they are anchors.
const seen = new Map<string, number>();
for (const r of allRows) {
  if (seen.has(r.id)) fail(`Row id ${r.id} appears twice (lines ${seen.get(r.id)} and ${r.line}).`);
  else seen.set(r.id, r.line);
}

if (failures.length) {
  console.error('check-test-registry: FAILED\n');
  for (const f of failures) console.error(`  ✗ ${f}`);
  console.error(`\n${failures.length} problem(s) in TEST_REGISTRY.md.`);
  process.exit(1);
}

console.log(
  `check-test-registry: ok (${allRows.length} rows across ${sections.size} sections, ` +
    `${[...noteIds.values()].reduce((n, s) => n + s.size, 0)} row notes)`,
);
