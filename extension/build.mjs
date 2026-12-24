// Build the Statecraft Trace extension for Chrome and/or Firefox.
//
//   node build.mjs                 → both targets → dist/chrome, dist/firefox
//   node build.mjs --target=chrome → just Chrome
//   node build.mjs --zip           → also dist/statecraft-trace-<target>-<version>.zip
//   node build.mjs --source-zip    → also the source archive AMO review requires
//
// Config (host URLs) is injected at build time via esbuild `define`, defaulting
// to the one-machine stack (`npm run local`). Point at another server with:
//   STATECRAFT_BACKEND_URL=https://api.statecraft.example.com \
//   STATECRAFT_SITE_URL=https://editor.statecraft.example.com node build.mjs
//
// No prebuilt binaries in the repo: the icons are generated here.
//
// vendor/ holds the two build inputs that originate outside this folder: the
// app's token CSS and the webfont files. See VENDOR_DIR below for why they are
// committed rather than resolved live.

import { build } from 'esbuild'
import { deflateSync, deflateRawSync } from 'node:zlib'
import { mkdir, rm, writeFile, copyFile, readFile, readdir, access, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join, basename, relative, sep } from 'node:path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(__dirname, '..')

// Everything the bundle needs that isn't authored in extension/src. Committed,
// because AMO review turns on a reviewer re-running this build from a source
// archive and diffing the result against what we uploaded (a byte of drift is a
// rejection), so reading the CSS from the repo root is ruled out.
//
// The Switzer files are the exception: they are fetched from Fontshare into
// vendor/fonts on the first build and are not committed, because the ITF Free
// Font License does not allow the font files in a public repository. The
// source archive sent for store review is made after that fetch, so it carries
// them. See vendor/fonts/README.md.
//
// The icons stay generated (see makeIcon). They are derived from geometry in
// this file, so they carry no such risk.
const VENDOR_DIR = join(__dirname, 'vendor')
const VENDOR_STYLES = join(VENDOR_DIR, 'styles')
const VENDOR_FONTS = join(VENDOR_DIR, 'fonts')

const PKG = JSON.parse(await readFile(join(__dirname, 'package.json'), 'utf8'))
// One source of truth for the version. It reaches the manifests and the
// Backend-Client header from here; nothing downstream hardcodes it.
const VERSION = PKG.version

const DEFAULT_BACKEND_URL = 'http://127.0.0.1:3290'
const DEFAULT_SITE_URL = 'http://editor.localhost:6310'

const BACKEND_URL = (process.env.STATECRAFT_BACKEND_URL ?? DEFAULT_BACKEND_URL).replace(/\/$/, '')
const SITE_URL = (process.env.STATECRAFT_SITE_URL ?? DEFAULT_SITE_URL).replace(/\/$/, '')

// Store-build guard: a release build is for one named server, so it must say
// which. Refuse to fall back to the local-stack defaults.
const IS_RELEASE =
  process.argv.includes('--release') || process.env.STATECRAFT_EXTENSION_RELEASE === '1'
if (IS_RELEASE && (!process.env.STATECRAFT_BACKEND_URL || !process.env.STATECRAFT_SITE_URL)) {
  throw new Error(
    'A --release build needs STATECRAFT_BACKEND_URL and STATECRAFT_SITE_URL set to the server it is for.',
  )
}

const arg = process.argv.find((a) => a.startsWith('--target='))
const targets = arg ? [arg.split('=')[1]] : ['chrome', 'firefox']

const WANT_ZIP = process.argv.includes('--zip')
const WANT_SOURCE_ZIP = process.argv.includes('--source-zip')

// The extension only ever talks to the one backend it was built for, so the
// host permission names that origin rather than a wildcard. Chrome routes a
// broad host permission into in-depth review.
// No port in the pattern: a match pattern without one matches every port.
const BACKEND_HOST_PERMISSION = `${new URL(BACKEND_URL).protocol}//${new URL(BACKEND_URL).hostname}/*`

// ---- styling inputs ---------------------------------------------------------
// NOTE: everything the top-level await below reaches must be declared above it.
// Module consts further down are still in the temporal dead zone by then. That
// is the same trap crc32() documents at the foot of this file.
//
// The extension is styled from the token files the editor uses, inlined at
// build time. Hand-copying the palette let the first version drift into
// Tailwind's default indigo while the app ran on International Klein Blue.
// With the tokens inlined, var(--accent) here resolves to whatever the app says
// it is, and a rebrand reaches the extension for free.
//
// Order matters: chalk-chrome.css overrides --text-2/--text-3 from
// chalk-tokens.css, exactly as src/ui/Root/global.css sequences them.
//
// Paths are relative to the repo root. When we can see the repo (i.e. a normal
// build here, not a reviewer's build from the source archive) the root file is
// authoritative and gets re-copied into vendor/styles on every build, so the
// committed copy cannot drift from the app's tokens. The build itself performs
// that sync. From the archive, vendor/styles is all there is.
const TOKEN_FILES = ['src/ui/Root/chalk-tokens.css', 'src/ui/Root/chalk-chrome.css']

// Switzer + JetBrains Mono, from the same CDNs src/ui/Root/global.css links, then shipped
// inside the bundle. A popup is on screen for a couple of seconds, so a network
// round-trip would mean it renders in the system fallback most times it is
// opened; the content script has it worse, since it can rely on neither the host
// page's connectivity nor its CSP.
//
// JetBrains Mono is committed under vendor/fonts. Switzer is fetched below on
// the first build (see VENDOR_DIR); later builds reuse the downloaded copy.
const FONT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const FONTSHARE_CSS = 'https://api.fontshare.com/v2/css?f%5B%5D=switzer@400,500,600&display=swap'
const GOOGLE_CSS = 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500&display=swap'

// Only the weights the extension actually uses: --fw-regular/-medium/-semibold
// for Switzer, and --fw-medium for the mono eyebrows + the overlay's tag chip.
const WANTED_FONTS = [
  { file: 'switzer-400.woff2', family: 'Switzer', weight: 400, css: FONTSHARE_CSS },
  { file: 'switzer-500.woff2', family: 'Switzer', weight: 500, css: FONTSHARE_CSS },
  { file: 'switzer-600.woff2', family: 'Switzer', weight: 600, css: FONTSHARE_CSS },
  { file: 'jetbrains-mono-500.woff2', family: 'JetBrains Mono', weight: 500, css: GOOGLE_CSS },
]

// Resolved once and shared by every target: the app's own design tokens and the
// woff2 files for its typefaces. See "styling" below.
const TOKENS_CSS = await readTokens()
const FONTS = await ensureFonts()
const FONT_FACE_CSS = fontFaceCss(FONTS)

for (const target of targets) {
  if (target !== 'chrome' && target !== 'firefox') {
    throw new Error(`Unknown target "${target}" (expected chrome|firefox)`)
  }
  await buildTarget(target)
}

if (WANT_SOURCE_ZIP) await writeSourceZip()

// AMO review requires the source when the submitted files came out of a bundler,
// and the reviewer's pass is: unpack this, follow REVIEWERS.md, diff the result
// against what we uploaded. So the archive has to be self-contained (hence
// vendor/) and has to pin the toolchain (hence package-lock.json; a reviewer on
// a different esbuild patch release produces different bytes).
async function writeSourceZip() {
  const entries = []
  for (const rel of ['src', 'vendor']) {
    for (const file of await collectFiles(join(__dirname, rel))) {
      entries.push({ name: `${rel}/${file.name}`, data: file.data })
    }
  }
  for (const rel of [
    'build.mjs',
    'manifest.chrome.json',
    'manifest.firefox.json',
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'REVIEWERS.md',
  ]) {
    entries.push({ name: rel, data: await readFile(join(__dirname, rel)) })
  }

  const zipPath = join(__dirname, 'dist', `statecraft-trace-source-${VERSION}.zip`)
  await writeZip(zipPath, entries)
  console.log(`✓ source → ${zipPath}`)
}

// -- zip ----------------------------------------------------------------------
// Hand-rolled for the same reason the PNG encoder below is: this file's only
// dependency is esbuild, and shelling out to `zip` would make the build
// platform-dependent (the release workflow runs on ubuntu, we build on macOS).

async function collectFiles(dir) {
  const out = []
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const abs = join(entry.parentPath ?? entry.path, entry.name)
    if (!(await stat(abs)).isFile()) continue
    // Zip paths are always forward-slashed, whatever the host separator.
    out.push({ name: relative(dir, abs).split(sep).join('/'), data: await readFile(abs) })
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : 1))
}

// Store-format headers with deflated payloads. Timestamps are pinned to a fixed
// date rather than "now" so the same inputs produce the same archive. A
// reviewer diffing our upload against their rebuild should see no difference
// that a clock introduced.
function writeZip(zipPath, entries) {
  const DOS_TIME = 0x0000 // 00:00:00
  const DOS_DATE = 0x2821 // 2020-01-01
  const locals = []
  const centrals = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const data = Buffer.from(entry.data)
    const deflated = deflateRawSync(data, { level: 9 })
    // Deflate can inflate incompressible input (woff2 is already compressed).
    const useDeflate = deflated.length < data.length
    const payload = useDeflate ? deflated : data
    const crc = crc32(data) >>> 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0x0800, 6) // UTF-8 filename flag
    local.writeUInt16LE(useDeflate ? 8 : 0, 8)
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, payload)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(useDeflate ? 8 : 0, 10)
    central.writeUInt16LE(DOS_TIME, 12)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    // Unix mode in the high word. `>>> 0` because `<< 16` overflows into a
    // negative signed 32-bit int, which writeUInt32LE rejects.
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + payload.length
  }

  const centralBuf = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuf.length, 12)
  end.writeUInt32LE(offset, 16)

  return writeFile(zipPath, Buffer.concat([...locals, centralBuf, end]))
}

async function buildTarget(target) {
  const outdir = join(__dirname, 'dist', target)
  await rm(outdir, { recursive: true, force: true })
  await mkdir(join(outdir, 'icons'), { recursive: true })
  await mkdir(join(outdir, 'fonts'), { recursive: true })

  await build({
    entryPoints: {
      background: join(__dirname, 'src/background.ts'),
      content: join(__dirname, 'src/content.ts'),
      popup: join(__dirname, 'src/popup.ts'),
    },
    outdir,
    bundle: true,
    format: 'iife',
    target: ['chrome110', 'firefox121'],
    define: {
      __BACKEND_URL__: JSON.stringify(BACKEND_URL),
      __SITE_URL__: JSON.stringify(SITE_URL),
      __CLIENT_HEADER__: JSON.stringify(`extension-statecraft-${VERSION}`),
      // The content script builds its overlay inside a shadow root, so it needs
      // the tokens as a string to inject rather than as a linked stylesheet.
      __TOKENS_CSS__: JSON.stringify(TOKENS_CSS),
      // These are not @font-face text; the content script registers them
      // through the FontFace API instead (see content.ts). JSON.stringify of an
      // array of plain objects is itself a valid JS array literal, which is
      // what a `define` substitution has to be.
      __FONT_LIST__: JSON.stringify(
        FONTS.map(({ file, family, weight }) => ({ file, family, weight })),
      ),
    },
    legalComments: 'none',
    logLevel: 'info',
  })

  // popup.html is a template rather than a static file: the token block and the
  // @font-face rules are substituted in here so there is exactly one source for
  // both (see readTokens/ensureFonts).
  const popupHtml = (await readFile(join(__dirname, 'src/popup.html'), 'utf8'))
    .replace('/*__TOKENS__*/', () => TOKENS_CSS)
    // Relative to popup.html, which sits at the bundle root alongside fonts/.
    .replace('/*__FONTS__*/', () => FONT_FACE_CSS.replaceAll('__FONT_BASE__', 'fonts/'))
  if (popupHtml.includes('__TOKENS__') || popupHtml.includes('__FONTS__')) {
    throw new Error('popup.html still contains an unsubstituted style placeholder')
  }
  await writeFile(join(outdir, 'popup.html'), popupHtml)

  // The manifests are templates too: version and the Backend host permission are
  // stamped here so neither is hand-maintained in two files (see VERSION and
  // BACKEND_HOST_PERMISSION).
  const manifest = JSON.parse(await readFile(join(__dirname, `manifest.${target}.json`), 'utf8'))
  manifest.version = VERSION
  manifest.host_permissions = [BACKEND_HOST_PERMISSION]

  // `key` pins the Chrome extension ID: Chrome derives the ID from a SHA-256 of
  // this public key, so an unpacked dev build gets the same id as the published
  // item instead of one derived from its filesystem path. That lets a local
  // build complete the `/auth/extension` handoff, which pins the exact id
  // (VITE_EXTENSION_REDIRECT_IDS) and fails closed in prod.
  //
  // Dropped from store builds. The Web Store assigns its own key and ignores
  // this field, but reports differ on whether an uploaded package containing it
  // is rejected outright, and review is not the place to find out. Firefox has
  // no equivalent: its id is pinned in the manifest.
  if (IS_RELEASE) delete manifest.key

  await writeFile(join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

  for (const size of [16, 32, 48, 128]) {
    await writeFile(join(outdir, 'icons', `icon${size}.png`), makeIcon(size))
  }
  for (const font of FONTS) {
    await copyFile(join(VENDOR_FONTS, font.file), join(outdir, 'fonts', font.file))
  }

  console.log(`✓ ${target} → ${outdir}  (BACKEND_URL=${BACKEND_URL}, SITE_URL=${SITE_URL})`)

  if (WANT_ZIP) {
    // Store uploads want the bundle's contents at the archive root rather than
    // a wrapping folder; a nested manifest.json is rejected as "no manifest".
    const zipPath = join(__dirname, 'dist', `statecraft-trace-${target}-${VERSION}.zip`)
    await writeZip(zipPath, await collectFiles(outdir))
    console.log(`✓ ${target} → ${zipPath}`)
  }
}

async function readTokens() {
  await mkdir(VENDOR_STYLES, { recursive: true })

  const parts = []
  for (const rel of TOKEN_FILES) {
    const source = join(REPO_ROOT, rel)
    const vendored = join(VENDOR_STYLES, basename(rel))

    let css
    if (await exists(source)) {
      css = await readFile(source, 'utf8')
      await writeFile(vendored, css)
    } else if (await exists(vendored)) {
      css = await readFile(vendored, 'utf8')
    } else {
      throw new Error(
        `Missing token CSS: neither ${source} nor ${vendored} exists. Building outside the ` +
          `repo requires the committed vendor/styles copies.`,
      )
    }

    // Drop the webfont @imports. We bundle those files locally instead (a
    // popup that waits on a CDN would paint in the fallback stack first), and a
    // stray @import after other rules is invalid CSS anyway.
    parts.push(`/* ${rel} */\n${css.replace(/^\s*@import\s+[^;]+;\s*$/gm, '')}`)
  }
  return parts.join('\n')
}

async function ensureFonts() {
  await mkdir(VENDOR_FONTS, { recursive: true })

  const missing = []
  for (const font of WANTED_FONTS) {
    if (!(await exists(join(VENDOR_FONTS, font.file)))) missing.push(font)
  }
  if (missing.length === 0) return WANTED_FONTS

  // Reached on a fresh checkout (Switzer is not committed) or to refresh a
  // weight. A reviewer building from the source archive has all four.
  console.log(`· fetching ${missing.length} font file(s) into ${VENDOR_FONTS}`)
  // One CSS fetch per stylesheet, however many weights we want from it.
  const sheets = new Map()
  for (const font of missing) {
    if (!sheets.has(font.css)) sheets.set(font.css, parseFontFaces(await fetchText(font.css)))
  }

  for (const font of missing) {
    const faces = sheets.get(font.css)
    const face = faces.find((f) => f.weight === font.weight)
    if (!face) {
      throw new Error(
        `Could not find ${font.family} ${font.weight} in ${font.css}. The CDN's response ` +
          `shape may have changed — check WANTED_FONTS / parseFontFaces in build.mjs.`,
      )
    }
    await writeFile(join(VENDOR_FONTS, font.file), Buffer.from(await fetchBinary(face.url)))
  }
  return WANTED_FONTS
}

// Pull (weight, woff2 url) out of a provider stylesheet. Deliberately tolerant:
// Fontshare emits one @font-face per weight with woff2/woff/ttf fallbacks, while
// Google splits each weight across unicode-range subsets. We keep the first
// woff2 for a given weight, and for Google that is the subset ordered first, so
// restrict to the `latin` block, which covers ASCII plus the ↑ ↓ · glyphs the
// overlay hint bar uses.
function parseFontFaces(css) {
  const faces = []
  for (const block of css.split('@font-face').slice(1)) {
    const weight = Number(block.match(/font-weight:\s*(\d+)/)?.[1])
    const url = block.match(/url\(\s*['"]?([^'")]+\.woff2)['"]?\s*\)/)?.[1]
    if (!weight || !url) continue

    // Skip non-latin subsets (Google only; Fontshare declares no range).
    const range = block.match(/unicode-range:\s*([^;]+);/)?.[1]
    if (range && !/U\+0000-00FF/i.test(range)) continue

    if (faces.some((f) => f.weight === weight)) continue
    faces.push({ weight, url: url.startsWith('//') ? `https:${url}` : url })
  }
  return faces
}

// `__FONT_BASE__` is substituted per surface: the popup resolves fonts relative
// to the bundle root, while the content script must use an absolute
// runtime.getURL() (its stylesheet is injected into someone else's page).
function fontFaceCss(fonts) {
  return fonts
    .map(
      (f) =>
        `@font-face{font-family:'${f.family}';src:url('__FONT_BASE__${f.file}') format('woff2');` +
        `font-weight:${f.weight};font-style:normal;font-display:block;}`,
    )
    .join('\n')
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { 'user-agent': FONT_UA } })
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`)
  return res.text()
}

async function fetchBinary(url) {
  const res = await fetch(url, { headers: { 'user-agent': FONT_UA } })
  if (!res.ok) throw new Error(`GET ${url} → ${res.status}`)
  return res.arrayBuffer()
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

// -- icon generation ----------------------------------------------------------
// The real Statecraft mark, rasterized here rather than shipped as a binary.
// This file stays dependency-free (esbuild + zlib), so there is no SVG renderer
// to call. The geometry below is the same path as `public/favicon.svg`:
//
//   M8 4.8 A3.2 3.2 0 0 0 11.2 8 H16 V16 H8 V11.2 A3.2 3.2 0 0 0 4.8 8 H0 V0 H8 Z
//
// on a 16×16 grid: two offset squares joined through a waist, with a pair of
// quarter-circle cutouts (r=3.2, centred on 8,8) forming the interlock.
//
// The mark is the brand near-black, as the app ships it, sampled from
// public/icon-192.png, which is #121316 on a fully transparent field (it only
// looks white because viewers composite transparency onto white).
//
// That transparency becomes an explicit white field here. A toolbar icon cannot
// adapt to the browser's theme the way an SVG favicon does, so leaving it
// transparent would put a near-black mark on dark browser chrome and lose it.
// Painting the white in keeps the logo's own black-on-white reading intact on
// both light and dark chrome.

// Flatten the path (lines + two quarter arcs) into a single polygon ring.
function markPolygon() {
  const pts = []
  const arc = (cx, cy, r, fromDeg, toDeg, steps = 24) => {
    for (let i = 0; i <= steps; i++) {
      const a = ((fromDeg + ((toDeg - fromDeg) * i) / steps) * Math.PI) / 180
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
  }
  // Both arcs have sweep-flag 0. Of the two circles that fit each pair of
  // endpoints, that picks the one centred outside the waist, so the curves cut
  // inward and round the inner corners. Centring them on (8,8) instead (the
  // other solution) fits the endpoints just as well but bulges outward, which
  // renders as a disc sitting in the middle of the mark.
  pts.push([8, 4.8])
  arc(11.2, 4.8, 3.2, 180, 90) // (8,4.8) → (11.2,8)
  pts.push([16, 8], [16, 16], [8, 16], [8, 11.2])
  arc(4.8, 11.2, 3.2, 0, -90) // (8,11.2) → (4.8,8)
  pts.push([0, 8], [0, 0], [8, 0])
  return pts
}

function pointInPolygon(px, py, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function makeIcon(size) {
  // Declared here rather than at module scope: the build runs in a top-level
  // `await` above, so module consts below it are still in the temporal dead
  // zone.
  const MARK_PATH_VIEWBOX = 16
  // Padding matches favicon.svg's outer viewBox (-2.67 … 21.33), so the mark
  // keeps the same breathing room rather than bleeding to the icon's edge.
  const MARK_PADDING = 2.67

  const field = [255, 255, 255] // white
  const mark = [18, 19, 22] // #121316 — brand near-black, as the app ships it
  const rgba = new Uint8Array(size * size * 4)

  const poly = markPolygon()
  const span = MARK_PATH_VIEWBOX + MARK_PADDING * 2
  const scale = size / span
  // Rounded field corners, scaled with the icon (~18%, as the app's surfaces do).
  const radius = size * 0.18
  const SS = 4 // supersampling per axis — these are 16–128px, so AA matters

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let inField = 0
      let inMark = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const px = x + (sx + 0.5) / SS
          const py = y + (sy + 0.5) / SS

          // Rounded-rect coverage.
          const dx = Math.max(radius - px, px - (size - radius), 0)
          const dy = Math.max(radius - py, py - (size - radius), 0)
          if (dx * dx + dy * dy <= radius * radius) inField++

          // Mark coverage, in path space.
          const mx = px / scale - MARK_PADDING
          const my = py / scale - MARK_PADDING
          if (pointInPolygon(mx, my, poly)) inMark++
        }
      }
      const total = SS * SS
      const fieldA = inField / total
      const markA = inMark / total
      if (fieldA === 0) continue

      // Composite mark over field, then the whole thing over transparency.
      const i = (y * size + x) * 4
      for (let c = 0; c < 3; c++) {
        rgba[i + c] = Math.round(field[c] * (1 - markA) + mark[c] * markA)
      }
      rgba[i + 3] = Math.round(255 * fieldA)
    }
  }

  return encodePng(size, size, rgba)
}

// Minimal RGBA (color type 6, 8-bit) PNG encoder.
function encodePng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  // 10..12 = compression/filter/interlace = 0

  // Raw scanlines with a leading filter byte (0 = none) per row.
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0
    Buffer.from(rgba.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  const idat = deflateSync(raw)

  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))])
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function buildCrcTable() {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
}

function crc32(buf) {
  // Memoize on the (hoisted) function so it's safe to call from the top-level
  // await above without a `let` TDZ.
  const table = (crc32.table ??= buildCrcTable())
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return crc ^ 0xffffffff
}
