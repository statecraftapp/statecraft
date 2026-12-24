// Assert the self-referential-token detector (issue #301) both ways, and that
// it fires on no real design system on disk.
//
// Why this exists: `tokensCssFromYaml` names each custom property
// `<prefix><key>`, so a `tokens:` entry whose value reads that same property
// emits `--color-stuck-red: var(--color-stuck-red)`. That is invalid at
// computed-value time AND, because the overlay is emitted at `:root` after the
// design system's own stylesheet, it overrides the real declaration. "Pass this
// token through" becomes "delete this token", with every signal green — on
// `mondaycom/vibe` it killed `--color-stuck-red`, `--space-8` and
// `--font-size-h1` at once.
//
// Two halves, because a detector that only ever says no proves nothing:
//   1. The shapes it must catch, and the near-misses it must not. Aliasing a
//      DIFFERENT property is legitimate and common, and refusing it would break
//      manifests that work.
//   2. Every `statecraft.yaml` reachable on this machine. Expect zero: the
//      authors who hit this already worked around it by hand, so this is a
//      regression guard rather than a positive control, and it is what catches
//      the rule being loosened later.

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

let build, YAML
try {
  ;({ build } = require('esbuild'))
  YAML = require('yaml')
} catch (err) {
  console.error(`check-token-self-reference needs esbuild + yaml. ${err.message}`)
  process.exit(1)
}

const bundled = await build({
  entryPoints: [path.join(ROOT, 'src/adapters/tokenCssPrefixes.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  logLevel: 'silent',
})
const { findSelfReferentialTokens, isSelfReferentialTokenValue } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)

const failures = []
const fail = (m) => failures.push(m)

// --- 1. The rule itself. -----------------------------------------------------

// Must catch. The third is the same defect wearing a fallback: a self-reference
// with a fallback is invalid for exactly the same reason.
for (const [prop, value] of [
  ['--color-stuck-red', 'var(--color-stuck-red)'],
  ['--space-8', ' var( --space-8 )'],
  ['--font-size-h1', 'var(--font-size-h1, 32px)'],
]) {
  if (!isSelfReferentialTokenValue(prop, value)) fail(`missed: ${prop} = ${value}`)
}

// Must NOT catch. Aliasing another property is the legitimate, common use of a
// `var()` token value, and `--space-80` must not match `--space-8`.
for (const [prop, value] of [
  ['--color-primary', 'var(--primary-color)'],
  ['--color-brand', 'var(--color-brand-600)'],
  ['--space-8', 'var(--space-80)'],
  ['--color-stuck-red', '#df2f4a'],
  ['--color-x', 'calc(var(--color-x) * 1)'],
]) {
  if (isSelfReferentialTokenValue(prop, value)) fail(`false positive: ${prop} = ${value}`)
}

// The prefix map has to be applied, or the check is about the wrong name.
// `colorsDark` borrows the colour prefix, the way the resolver emits it.
const found = findSelfReferentialTokens(
  {
    colors: { 'stuck-red': 'var(--color-stuck-red)', primary: 'var(--primary-color)' },
    colorsDark: { 'stuck-red': 'var(--color-stuck-red)' },
    spacing: { 8: 'var(--space-8)' },
    fontSizes: { h1: '32px' },
  },
  { light: { background: 'var(--background)' }, dark: { '--foreground': '#fff' } },
)
const paths = found.map((f) => f.path).sort()
const expected = [
  'shadcnTheme.light.background',
  'tokens.colors.stuck-red',
  'tokens.colorsDark.stuck-red',
  'tokens.spacing.8',
].sort()
if (JSON.stringify(paths) !== JSON.stringify(expected)) {
  fail(`wrong set: got ${JSON.stringify(paths)}, want ${JSON.stringify(expected)}`)
}

// --- 1b. The emitter, on the one shape the detector alone cannot answer. -----

// `colors` and `colorsDark` share the `--color-` prefix by design, so a drop
// keyed on the emitted property NAME cannot tell them apart: one
// self-referential dark entry deleted the healthy light declaration of the same
// name, and the token disappeared from `:root` — the exact failure the drop
// exists to prevent. Only the emitter can be asked this.
const resolverBundle = await build({
  entryPoints: [path.join(ROOT, 'src/adapters/resolver.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  logLevel: 'silent',
  // No externals: the module is imported from a `data:` URL, which cannot
  // resolve a bare specifier, so everything resolver.ts reaches has to be in
  // the bundle.
  jsx: 'automatic',
})
const { tokensCssFromYaml } = await import(
  `data:text/javascript;base64,${Buffer.from(resolverBundle.outputFiles[0].text).toString('base64')}`
)

const css = tokensCssFromYaml({
  colors: { background: '#fff', brand: 'var(--color-brand)' },
  colorsDark: { background: 'var(--color-background)', brand: '#111' },
}) ?? ''
// Kept: a real value in either mode, even when its counterpart self-references.
if (!/:root \{[^}]*--color-background: #fff;/.test(css)) {
  fail(`light --color-background dropped by a self-referential colorsDark entry:\n${css}`)
}
if (!/\[data-theme="dark"\] \{[^}]*--color-brand: #111;/.test(css)) {
  fail(`dark --color-brand dropped by a self-referential colors entry:\n${css}`)
}
// Dropped: the self-referential entries themselves, each in its own block.
if (/:root \{[^}]*--color-brand: var\(/.test(css)) fail(`emitted a self-referential light entry:\n${css}`)
if (/\[data-theme="dark"\] \{[^}]*--color-background: var\(/.test(css)) {
  fail(`emitted a self-referential dark entry:\n${css}`)
}

// --- 2. Every real manifest on disk. ----------------------------------------

const CORPORA = [
  path.join(ROOT, 'daemon/core/tests/fixtures/manifest_corpus'),
  path.join(os.homedir(), 'statecraft-demos'),
]
let checked = 0
for (const base of CORPORA) {
  if (!existsSync(base)) continue
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const file = entry.isDirectory()
      ? path.join(base, entry.name, 'statecraft.yaml')
      : entry.name.endsWith('.yaml')
        ? path.join(base, entry.name)
        : null
    if (!file || !existsSync(file)) continue
    let doc
    try {
      doc = YAML.parse(readFileSync(file, 'utf8'))
    } catch {
      continue // not our problem here; the schema check owns malformed YAML
    }
    if (!doc || typeof doc !== 'object') continue
    checked += 1
    const hits = findSelfReferentialTokens(doc.tokens, doc.shadcnTheme)
    for (const h of hits) fail(`${file}: ${h.path} declares and reads ${h.property}`)
  }
}
if (checked < 40) fail(`expected the manifest corpora, only read ${checked} manifests`)

if (failures.length > 0) {
  console.error('check-token-self-reference FAILED:\n')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log(`check-token-self-reference: rule OK, ${checked} real manifests clean`)
