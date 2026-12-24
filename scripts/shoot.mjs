#!/usr/bin/env node
// Screenshot one page to PNG, for the Vue manifest fidelity sweep.
//
// Two verbs, one for each half of the comparison:
//
//   node scripts/shoot.mjs app   <url> <out.png>            the repo's own dev server
//   node scripts/shoot.mjs frame <shareSlug> <stateId> <out.png>
//                                                           the Statecraft frame,
//                                                           via the play viewer
//
// Both accept `--click <selector>` (repeatable) and `--settle <ms>`. A library
// whose whole UI is behind a click — a datepicker, a menu, a dialog — shows
// nothing worth comparing until it is opened, and the component IS the screen.
//
// Both also accept `--clip <selector>`, which shoots that ELEMENT rather than the
// viewport. That is what makes a per-component comparison possible: the two halves
// of a pair are the same snippet rendered by two toolchains, and a full-viewport
// shot buries it in whatever page happens to be around it. The selector is
// resolved through every frame, exactly as `--click` is, because on the play side
// the state renders inside the frame-host iframe. A selector that matches nothing
// is a reported problem and falls back to the viewport shot rather than exiting
// empty-handed — a picture of the wrong thing is still evidence; no picture is not.
//
// The frame verb targets `play.localhost:4200/p/<shareSlug>/s/<stateId>` — the
// public play bundle is unauthenticated (`BackendProvider`, not
// `BackendAuthProvider`), so there is no login to script, and it is the real
// frame host rather than a harness of our own. `.localhost` is already covered
// by the wildcard in `vite.config.ts`.
//
// Playwright is a dependency of `services/journey-worker`, not of the root, so
// it is imported by path exactly as `scripts/check-external-link-guard.mjs`
// does. Viewport and wait strategy match `trace/capture.ts` so the two halves of
// a comparison are shot the same way.

import { fileURLToPath } from 'node:url'
import path from 'node:path'
import fs from 'node:fs/promises'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

let chromium
try {
  ;({ chromium } = await import(
    path.join(ROOT, 'services/journey-worker/node_modules/playwright/index.mjs')
  ))
} catch {
  console.error(
    'playwright not found — run: npm --prefix services/journey-worker install',
  )
  process.exit(1)
}

const VIEWPORT = { width: 1280, height: 1600 }
const PLAY_ORIGIN = process.env.SHOOT_PLAY_ORIGIN ?? 'http://play.localhost:4200'

const argv = process.argv.slice(2)
const clicks = []
let settleMs = 0
let clip = null
for (let i = argv.length - 2; i >= 0; i--) {
  if (argv[i] === '--click') clicks.unshift(...argv.splice(i, 2).slice(1))
  else if (argv[i] === '--settle') settleMs = Number(argv.splice(i, 2)[1]) || 0
  else if (argv[i] === '--clip') clip = argv.splice(i, 2)[1]
}

const [verb, ...rest] = argv

function usage(msg) {
  console.error(msg)
  console.error('usage: shoot.mjs app <url> <out.png>')
  console.error('       shoot.mjs frame <shareSlug> <stateId> <out.png>')
  console.error('       [--click <sel>]... [--settle <ms>] [--clip <sel>]')
  process.exit(2)
}

let url, out
if (verb === 'app') {
  if (rest.length !== 2) usage('app takes <url> <out.png>')
  ;[url, out] = rest
} else if (verb === 'frame') {
  if (rest.length !== 3) usage('frame takes <shareSlug> <stateId> <out.png>')
  const [shareSlug, stateId, dest] = rest
  url = `${PLAY_ORIGIN}/p/${shareSlug}/s/${stateId}`
  out = dest
} else {
  usage(`unknown verb: ${verb ?? '(none)'}`)
}

await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true })

const browser = await chromium.launch({ headless: true })
let code = 0
try {
  // `ignoreHTTPSErrors`: some repos serve dev over HTTPS with a self-signed cert
  // (@vitejs/plugin-basic-ssl — modoboa does this), and without it every
  // navigation fails on ERR_CERT_AUTHORITY_INVALID.
  const context = await browser.newContext({ viewport: VIEWPORT, ignoreHTTPSErrors: true })
  const page = await context.newPage()

  // Console + page errors are the whole point on the `frame` side: a blank
  // frame with a clean exit code is the failure this sweep exists to catch.
  const problems = []
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`))
  page.on('console', (m) => {
    if (m.type() === 'error') problems.push(`console.error: ${m.text()}`)
  })

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45_000 })
  } catch (e) {
    // networkidle never settles on apps that poll or hold a websocket open.
    // Fall back rather than failing: a screenshot of a live app is still the
    // artefact we came for.
    problems.push(`goto(networkidle): ${e.message}`)
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
    await page.waitForTimeout(4_000)
  }

  // The play viewer mounts the state inside an iframe and holds a loading
  // overlay over it until the frame reports a mount. The overlay unmounts when
  // it lifts, so its absence is the ready signal — wait for that rather than
  // guessing a duration. The timeout is a backstop, not the normal path.
  if (verb === 'frame') {
    await page
      .waitForSelector('[data-sc="loading-overlay"]', { state: 'detached', timeout: 30_000 })
      .catch((e) => problems.push(`overlay never lifted: ${e.message}`))
    await page.waitForTimeout(500)
  }

  // Clicks are resolved through frames as well as the top document, because on
  // the play side the state renders inside the frame-host iframe.
  for (const sel of clicks) {
    let clicked = false
    for (const f of page.frames()) {
      const el = await f.$(sel)
      if (!el) continue
      await el.click({ timeout: 5_000 }).catch((e) =>
        problems.push(`click(${sel}): ${e.message}`),
      )
      clicked = true
      break
    }
    if (!clicked) problems.push(`click(${sel}): no match in any frame`)
    await page.waitForTimeout(600)
  }
  if (settleMs) await page.waitForTimeout(settleMs)

  // `--clip` shoots one element. The frame walk is the same one `--click` uses:
  // the element usually lives inside the frame-host iframe, not the top document.
  let target = null
  if (clip) {
    for (const f of page.frames()) {
      const el = await f.$(clip)
      if (el) { target = el; break }
    }
    if (!target) problems.push(`clip(${clip}): no match in any frame — shot the viewport instead`)
  }
  if (target) {
    await target.screenshot({ path: path.resolve(out), type: 'png' })
  } else {
    await page.screenshot({ path: path.resolve(out), type: 'png', fullPage: false })
  }
  console.log(`wrote ${out} <- ${url}${target ? ` [${clip}]` : ''}`)
  if (problems.length) {
    console.log(`--- ${problems.length} page problem(s) ---`)
    for (const p of problems.slice(0, 20)) console.log(`  ${p}`)
  }
} catch (e) {
  console.error(`failed: ${e.message}`)
  code = 1
} finally {
  await browser.close()
}
process.exit(code)
