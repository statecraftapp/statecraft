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

// Vendored build inputs for reproducible AMO source-archive builds (reviewers
// rebuild from the archive without access to the parent repo). Switzer fonts
// are fetched into vendor/fonts on first build and omitted from git due to the
// ITF Free Font License; the source archive includes them (see vendor/fonts/README.md).
const VENDOR_DIR = join(__dirname, 'vendor')
const VENDOR_STYLES = join(VENDOR_DIR, 'styles')
const VENDOR_FONTS = join(VENDOR_DIR, 'fonts')

const PKG = JSON.parse(await readFile(join(__dirname, 'package.json'), 'utf8'))
const VERSION = PKG.version

const DEFAULT_BACKEND_URL = 'http://127.0.0.1:3290'
const DEFAULT_SITE_URL = 'http://editor.localhost:6310'

const BACKEND_URL = (process.env.STATECRAFT_BACKEND_URL ?? DEFAULT_BACKEND_URL).replace(/\/$/, '')
const SITE_URL = (process.env.STATECRAFT_SITE_URL ?? DEFAULT_SITE_URL).replace(/\/$/, '')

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

// Restrict host_permissions to the configured backend origin to avoid broad-permission store review.
// Omit the port so the match pattern covers any port.
const BACKEND_HOST_PERMISSION = `${new URL(BACKEND_URL).protocol}//${new URL(BACKEND_URL).hostname}/*`

// ---- styling inputs ---------------------------------------------------------
// Keep declarations reachable from the top-level awaits below above them (TDZ).
// Order matters: chalk-chrome.css overrides --text-2/--text-3 from chalk-tokens.css.
// Repo-root files are synced into vendor/styles on normal builds; source-archive
// builds fall back to vendor/styles.
const TOKEN_FILES = ['src/ui/Root/chalk-tokens.css', 'src/ui/Root/chalk-chrome.css']

// Bundle Switzer and JetBrains Mono locally so popups avoid CDN latency and the
// content script is unaffected by host page CSPs.
const FONT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const FONTSHARE_CSS = 'https://api.fontshare.com/v2/css?f%5B%5D=switzer@400,500,600&display=swap'
const GOOGLE_CSS = 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@500&display=swap'

// Only bundle weights used by the extension.
const WANTED_FONTS = [
  { file: 'switzer-400.woff2', family: 'Switzer', weight: 400, css: FONTSHARE_CSS },
  { file: 'switzer-500.woff2', family: 'Switzer', weight: 500, css: FONTSHARE_CSS },
  { file: 'switzer-600.woff2', family: 'Switzer', weight: 600, css: FONTSHARE_CSS },
  { file: 'jetbrains-mono-500.woff2', family: 'JetBrains Mono', weight: 500, css: GOOGLE_CSS },
]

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

// Self-contained source archive for AMO review, including vendor/ and
// package-lock.json to pin the esbuild version for byte-identical rebuilds.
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
// Pure-JS zip writer to avoid external dependencies or platform-specific `zip` binaries.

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

// Write a deterministic zip archive with fixed timestamps so rebuilds are byte-identical.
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
    // Unix mode in the high word; `>>> 0` converts the signed shift result to uint32.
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
      // Inlined as a string for injection into the content script's shadow root.
      __TOKENS_CSS__: JSON.stringify(TOKENS_CSS),
      // Passed as a JS array literal for FontFace registration in content.ts.
      __FONT_LIST__: JSON.stringify(
        FONTS.map(({ file, family, weight }) => ({ file, family, weight })),
      ),
    },
    legalComments: 'none',
    logLevel: 'info',
  })

  const popupHtml = (await readFile(join(__dirname, 'src/popup.html'), 'utf8'))
    .replace('/*__TOKENS__*/', () => TOKENS_CSS)
    .replace('/*__FONTS__*/', () => FONT_FACE_CSS.replaceAll('__FONT_BASE__', 'fonts/'))
  if (popupHtml.includes('__TOKENS__') || popupHtml.includes('__FONTS__')) {
    throw new Error('popup.html still contains an unsubstituted style placeholder')
  }
  await writeFile(join(outdir, 'popup.html'), popupHtml)

  const manifest = JSON.parse(await readFile(join(__dirname, `manifest.${target}.json`), 'utf8'))
  manifest.version = VERSION
  manifest.host_permissions = [BACKEND_HOST_PERMISSION]

  // `key` pins the Chrome extension ID for unpacked dev builds so they match
  // VITE_EXTENSION_REDIRECT_IDS during `/auth/extension`. Strip it from Chrome
  // Web Store release builds, where the store assigns its own key.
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
    // Archive contents must sit at the zip root (no wrapping folder) for store uploads.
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

    // Strip remote webfont @imports; fonts are bundled locally and mid-sheet @import is invalid CSS.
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

  // Fetch missing fonts (e.g. uncommitted Switzer on a fresh checkout).
  console.log(`· fetching ${missing.length} font file(s) into ${VENDOR_FONTS}`)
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

// Extract (weight, woff2 url) pairs from a provider stylesheet.
// Restricts Google Fonts to the latin unicode-range (ASCII + ↑ ↓ ·) and takes the first woff2 per weight.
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

// `__FONT_BASE__` is substituted with the target's base URL (e.g. 'fonts/' in popup.html).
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
// Rasterizes the Statecraft mark from `public/favicon.svg` without an SVG dependency:
//   M8 4.8 A3.2 3.2 0 0 0 11.2 8 H16 V16 H8 V11.2 A3.2 3.2 0 0 0 4.8 8 H0 V0 H8 Z
// Uses an explicit white rounded background behind the #121316 mark so the
// toolbar icon remains visible on dark browser chrome.

// Flatten the path (lines + two quarter arcs) into a single polygon ring.
function markPolygon() {
  const pts = []
  const arc = (cx, cy, r, fromDeg, toDeg, steps = 24) => {
    for (let i = 0; i <= steps; i++) {
      const a = ((fromDeg + ((toDeg - fromDeg) * i) / steps) * Math.PI) / 180
      pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)])
    }
  }
  // Both SVG arcs have sweep-flag 0, so their centers sit outside the waist to
  // curve inward rather than bulging around (8, 8).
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
  // Declared inside the function so top-level awaits above do not hit module TDZ.
  const MARK_PATH_VIEWBOX = 16
  // Matches favicon.svg's outer viewBox (-2.67..21.33).
  const MARK_PADDING = 2.67

  const field = [255, 255, 255] // white
  const mark = [18, 19, 22] // #121316
  const rgba = new Uint8Array(size * size * 4)

  const poly = markPolygon()
  const span = MARK_PATH_VIEWBOX + MARK_PADDING * 2
  const scale = size / span
  const radius = size * 0.18
  const SS = 4 // 4x4 supersampling for anti-aliasing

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
  // Memoize on the hoisted function to avoid a module-level TDZ during top-level await.
  const table = (crc32.table ??= buildCrcTable())
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  return crc ^ 0xffffffff
}
