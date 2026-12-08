// Assert the desktop external-link guard intercepts exactly the clicks it
// should — and nothing else.
//
// Why this exists: `src/lib/externalLinkGuard.ts` fixes a bug whose entire
// failure mode was "sixteen links nobody had clicked in the desktop shell".
// A guard that silently stops matching (a target check that drifts, a
// `stopPropagation` added in haste) fails exactly as invisibly as the bug did.
// So this bundles the REAL source, loads it in a REAL browser, dispatches REAL
// click events, and checks both directions: it acts in the desktop shell, and
// it is completely inert everywhere else.
//
// NOT in `npm run check`: it needs Chromium via the worker's Playwright
// (`npm --prefix services/journey-worker install`). Run it when touching the
// guard. Mirrors the `check-ssrf-dns` arrangement.

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

let build, chromium
try {
  ;({ build } = require('esbuild'))
  ;({ chromium } = await import(
    path.join(ROOT, 'services/journey-worker/node_modules/playwright/index.mjs')
  ))
} catch (err) {
  console.error(
    'check-external-link-guard needs esbuild (root) + Playwright (worker).\n' +
      'Run: npm --prefix services/journey-worker install\n' +
      `Underlying error: ${err.message}`,
  )
  process.exit(1)
}

// Bundle the guard. `desktopBridge` is stubbed: it dynamically imports
// `@tauri-apps/api` (absent outside the shell) and the guard's DOM-side job
// must not depend on that import resolving.
const bundled = await build({
  entryPoints: [path.join(ROOT, 'src/lib/externalLinkGuard.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  plugins: [
    {
      name: 'stub-bridge',
      setup(b) {
        b.onResolve({ filter: /desktopBridge$/ }, () => ({
          path: 'bridge-stub',
          namespace: 'stub',
        }))
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          loader: 'js',
          contents:
            'export function openExternalUrl(url){ (window.__opened ||= []).push(url); return Promise.resolve() }',
        }))
      },
    },
  ],
})
const bundle = bundled.outputFiles[0].text

const FIXTURE = `<body>
  <a id="blank"  href="https://github.com/o/r/pull/1" target="_blank">PR</a>
  <a id="plain"  href="https://github.com/o/r/pull/2">PR, no target</a>
  <a id="self"   href="https://github.com/o/r/pull/3" target="_self">PR, _self</a>
  <a id="rel"    href="/terms" target="_blank">Terms</a>
  <a id="mailto" href="mailto:support@example.com" target="_blank">Mail</a>
  <div id="card"><a id="badge" href="https://github.com/o/r/pull/9" target="_blank">badge</a></div>
</body>`

const IDS = ['blank', 'plain', 'self', 'rel', 'mailto', 'badge']

const browser = await chromium.launch()

async function run(desktop) {
  // A fresh context per pass: the guard marks `window` and swaps `window.open`,
  // and both legitimately survive a document replacement — so reusing one page
  // would leak the desktop pass's shim into the browser pass.
  //
  // Served from a real https origin rather than `about:blank`, because the
  // relative-href case (`/terms`) needs a base to resolve against — and because
  // that is what the editor actually is.
  const context = await browser.newContext()
  const page = await context.newPage()
  await page.route('**/*', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html', body: FIXTURE }),
  )
  await page.goto('https://editor.statecraft.example.com/', {
    waitUntil: 'domcontentloaded',
  })
  const out = await page.evaluate(
    async ({ bundle, desktop, IDS }) => {
      if (desktop) window.__TAURI_INTERNALS__ = {}
      else delete window.__TAURI_INTERNALS__
      window.__opened = []

      const mod = await import(
        URL.createObjectURL(new Blob([bundle], { type: 'text/javascript' }))
      )
      mod.installExternalLinkGuard()

      // The guard must never stopPropagation — Home's PR badge relies on its
      // own onClick to stop the bubble to the surrounding project card.
      let cardSaw = false
      document.getElementById('card').addEventListener('click', () => {
        cardSaw = true
      })

      // These are real anchors in a real browser, so the ones the guard
      // (correctly) leaves alone would actually navigate and destroy the page
      // mid-run. Record the guard's verdict in a LAST-to-run bubble listener —
      // the capture-phase guard has already had its say by then — and only
      // afterwards cancel the navigation.
      const prevented = {}
      let current = null
      document.addEventListener('click', (e) => {
        prevented[current] = e.defaultPrevented
        e.preventDefault()
      })

      for (const id of IDS) {
        current = id
        document
          .getElementById(id)
          .dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      }

      const openReturn = window.open('https://example.com/x')
      if (openReturn) openReturn.close() // real popup in the browser pass
      await new Promise((r) => setTimeout(r, 20))
      return {
        prevented,
        opened: window.__opened,
        cardSaw,
        openReturnedNull: openReturn === null,
      }
    },
    { bundle, desktop, IDS },
  )
  await context.close()
  return out
}

const failures = []
const expect = (cond, msg) => {
  if (!cond) failures.push(msg)
}

const d = await run(true)
expect(d.prevented.blank, 'desktop: target="_blank" was NOT intercepted')
expect(!d.prevented.plain, 'desktop: a plain link (no target) was wrongly intercepted — nav_guard owns those')
expect(!d.prevented.self, 'desktop: target="_self" was wrongly intercepted')
expect(d.prevented.rel, 'desktop: same-origin _blank (/terms) was NOT intercepted')
expect(!d.prevented.mailto, 'desktop: mailto _blank was intercepted — nav_guard owns that scheme')
expect(d.prevented.badge, 'desktop: a nested link was NOT intercepted')
expect(d.cardSaw, 'desktop: the guard swallowed propagation to the surrounding card')
expect(d.opened.includes('https://github.com/o/r/pull/1'), 'desktop: the url never reached the bridge')
expect(d.opened.some((u) => u.endsWith('/terms')), 'desktop: relative href was not resolved to an absolute url')
expect(d.opened.includes('https://example.com/x'), 'desktop: window.open was not forwarded')
expect(d.openReturnedNull, 'desktop: the window.open shim did not return null')

const b = await run(false)
expect(
  Object.values(b.prevented).every((v) => !v),
  'browser: the guard intercepted a click when it must be inert',
)
expect(b.opened.length === 0, 'browser: the guard called the bridge when it must be inert')

await browser.close()

if (failures.length) {
  console.error(`check-external-link-guard: ${failures.length} failure(s)`)
  for (const f of failures) console.error('  ✗ ' + f)
  process.exit(1)
}
console.log(`check-external-link-guard: ok (${IDS.length * 2 + 4} assertions)`)
