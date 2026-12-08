// Ratchet for the move onto src/ui (see .claude/docs/ui-library.md).
//
// Outside src/ui, code composes components: it does not import CSS, write
// class names, write inline styles or hardcode colours. Thousands of call sites
// predate that, so this does not ban them outright. It holds a per-file count
// in scripts/ui-style-baseline.json and fails when any count rises, or when a
// count has fallen and the baseline was not lowered to match. The baseline only
// moves down.
//
// Inside src/ui the rule is narrower: a component imports its own
// `*.module.css`, and Root.tsx alone imports the document stylesheet.
//
//   npx tsx scripts/check-ui-styles.ts            # check
//   npx tsx scripts/check-ui-styles.ts --update   # lower the baseline after a migration

import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BASELINE = path.join(ROOT, 'scripts/ui-style-baseline.json')
const update = process.argv.includes('--update')
const allowIncrease = process.argv.includes('--allow-increase')

// Out of scope: the shadcn bundle is a design system we ship to users, the
// local-fixture projects are user content, and frame-realm code renders inside
// a user design system's own document, where our tokens and CSS Modules do not
// exist (.claude/docs/ui-library.md, "Out of scope").
const SKIP = [
  /^src\/components\/shadcn-ui\//,
  /^src\/projects\//,
  /^src\/components\/frameHost\//,
  /IframeStateFrame\.tsx$/,
  /^src\/components\/DebouncedLiveError\.tsx$/,
]

type Counts = { cssImports: number; className: number; style: number; colour: number }
const KEYS: Array<keyof Counts> = ['cssImports', 'className', 'style', 'colour']

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`
    if (e.isDirectory()) walk(rel, out)
    else if (/\.(tsx?|mts)$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(rel)
  }
  return out
}

const CSS_IMPORT = /^\s*import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]([^'"]+\.css)(?:\?[^'"]*)?['"]/gm
// A hex colour: 3/4/6/8 hex digits containing at least one letter (so issue
// refs like #164 do not count), or an rgb()/rgba() call.
const COLOUR = /#(?=[0-9a-fA-F]*[a-fA-F])(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\brgba?\(/g

function count(src: string): Counts {
  return {
    cssImports: [...src.matchAll(CSS_IMPORT)].length,
    className: (src.match(/\bclassName\s*=/g) ?? []).length,
    style: (src.match(/\bstyle\s*=\s*\{/g) ?? []).length,
    colour: (src.match(COLOUR) ?? []).length,
  }
}

const failures: string[] = []
const current: Record<string, Counts> = {}

for (const file of walk('src')) {
  if (SKIP.some((re) => re.test(file))) continue
  const src = readFileSync(path.join(ROOT, file), 'utf8')
  if (file.startsWith('src/ui/')) {
    for (const m of src.matchAll(CSS_IMPORT)) {
      const spec = m[1]
      const ok = spec.endsWith('.module.css') || (file === 'src/ui/Root/Root.tsx' && spec === './global.css')
      if (!ok) failures.push(`${file}: imports ${spec}. A src/ui component imports only its own *.module.css.`)
    }
    continue
  }
  const c = count(src)
  if (KEYS.some((k) => c[k] > 0)) current[file] = c
}

let baseline: Record<string, Counts> = {}
try { baseline = JSON.parse(readFileSync(BASELINE, 'utf8')) } catch { /* first run */ }

const zero: Counts = { cssImports: 0, className: 0, style: 0, colour: 0 }
const rises: string[] = []
const falls: string[] = []
for (const file of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
  const now = current[file] ?? zero
  const was = baseline[file] ?? zero
  for (const k of KEYS) {
    if (now[k] > was[k]) rises.push(`${file}: ${k} ${was[k]} → ${now[k]}`)
    else if (now[k] < was[k]) falls.push(`${file}: ${k} ${was[k]} → ${now[k]}`)
  }
}

const describe: Record<keyof Counts, string> = {
  cssImports: 'import a component from src/ui instead of a stylesheet',
  className: 'compose src/ui components instead of class names',
  style: 'use component props instead of inline styles (inline style is for runtime geometry only, inside src/ui)',
  colour: 'use a token through a component instead of a colour literal',
}

if (update) {
  if (rises.length && !allowIncrease) {
    for (const r of rises) console.error(`check-ui-styles: refusing to raise the baseline: ${r}`)
    console.error('The baseline only moves down. Pass --allow-increase if this is deliberate.')
    process.exit(1)
  }
  const sorted = Object.fromEntries(Object.keys(current).sort().map((f) => [f, current[f]]))
  writeFileSync(BASELINE, JSON.stringify(sorted, null, 2) + '\n')
  console.log(`check-ui-styles: baseline written (${Object.keys(sorted).length} files)`)
} else {
  for (const r of rises) {
    const key = r.split(': ')[1].split(' ')[0] as keyof Counts
    failures.push(`${r}. ${describe[key]}.`)
  }
  if (falls.length) failures.push(`${falls.length} count(s) fell — lower the baseline: npx tsx scripts/check-ui-styles.ts --update`)
}

if (failures.length) {
  for (const f of failures) console.error(`check-ui-styles: ${f}`)
  process.exit(1)
}
if (!update) {
  const total = Object.values(current).reduce((acc, c) => { for (const k of KEYS) acc[k] += c[k]; return acc }, { ...zero })
  console.log(`check-ui-styles: ok — remaining outside src/ui: ${total.cssImports} CSS imports, ${total.className} className, ${total.style} style, ${total.colour} colour literals`)
}
