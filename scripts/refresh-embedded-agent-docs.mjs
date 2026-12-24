#!/usr/bin/env node
// Refresh the offline-fallback `sync-root-agents.md` compiled into the tray
// binary from the canonical template literal in `backend/agentDocs.ts`.
//
// Background: the daemon fetches the sync-root AGENTS.md from
// `/api/agent-docs/sync-root` on startup and falls back to an embedded copy
// only when the fetch fails. The canonical content lives in TS (serves
// over HTTP); the Rust crate ships an embedded copy for offline/first-run.
// Without this script they drift every time the TS is edited. Drift is
// invisible while fetches succeed, but we want the binary shipping in a
// new release to contain a current fallback — so run this before building.
//
// Usage: `node scripts/refresh-embedded-agent-docs.mjs` — no args. Safe to
// run repeatedly; rewrites the .md file unconditionally.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TS_PATH = resolve(REPO_ROOT, 'backend/agentDocs.ts');
const MD_PATH = resolve(
  REPO_ROOT,
  'daemon/core/src/agent_docs_embedded/sync-root-agents.md',
);

// The TS file defines a single template literal that holds the markdown
// body. Find the start marker, then read char-by-char until the matching
// unescaped closing backtick, un-escaping backslash-escapes on the way.
const START_MARKER = 'const SYNC_ROOT_AGENTS_MD_BODY = `';

const src = readFileSync(TS_PATH, 'utf8');
const start = src.indexOf(START_MARKER);
if (start < 0) {
  console.error(
    `error: couldn't find "${START_MARKER}" in ${TS_PATH}. ` +
      `Did the const get renamed? Update this script to match.`,
  );
  process.exit(1);
}

let i = start + START_MARKER.length;
let out = '';
while (i < src.length) {
  const c = src[i];
  if (c === '\\' && i + 1 < src.length) {
    const next = src[i + 1];
    // Only the three escapes this template literal actually uses. Anything
    // else is preserved verbatim so we notice weird escapes in review.
    if (next === '`' || next === '$' || next === '\\') {
      out += next;
      i += 2;
      continue;
    }
    out += c;
    i++;
    continue;
  }
  if (c === '`') break; // unescaped — end of template literal
  out += c;
  i++;
}
if (i >= src.length) {
  console.error(
    `error: reached EOF before finding closing backtick for ` +
      `SYNC_ROOT_AGENTS_MD_BODY in ${TS_PATH}. File likely malformed.`,
  );
  process.exit(1);
}

// An unescaped `${` in the extracted body means someone added a template
// interpolation to the TS source — the remote serves it interpolated, but
// this script would leave it literal. Fail loudly so the mismatch doesn't
// silently ship.
if (out.includes('${')) {
  console.error(
    `error: extracted body contains an unescaped "\${" — template ` +
      `interpolations aren't supported here. Escape the "$" in ${TS_PATH} ` +
      `or refactor this script to evaluate the TS module.`,
  );
  process.exit(1);
}

writeFileSync(MD_PATH, out);
console.log(`refreshed ${MD_PATH} (${out.length} bytes)`);
