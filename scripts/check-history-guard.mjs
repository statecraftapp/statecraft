// Assert the frame's History guard does exactly what it claims, in a REAL
// browser, in a REAL `about:srcdoc` document.
//
// Why this exists: `src/components/frameHost/historyGuard.ts` exists because
// `about:srcdoc` rejects `history.pushState` / `replaceState` with a
// `SecurityError` for any page at all, and a brownfield app routinely builds
// its router in a module body — so the throw lands at bundle load and takes
// the whole design system down (issue #257, `youlaitech/vue3-element-admin`).
//
// Every part of that is browser behaviour. jsdom's `history` does not throw,
// so the render harness cannot see this failure or its fix; a unit test would
// only be testing a mock. So this loads the REAL guard source into a REAL
// srcdoc frame and checks both directions:
//
//   1. The premise still holds — WITHOUT the guard, `replaceState` throws
//      `SecurityError` in srcdoc. If a browser ever stops throwing, the guard
//      is dead weight and this is how we find out.
//   2. WITH the guard, it doesn't throw.
//   3. The guard swallows ONLY `SecurityError` — a `TypeError` from a bad
//      call still propagates. A guard that eats everything hides real bugs.
//   4. Where the History API works, the guard is inert: over http, a guarded
//      `replaceState` still changes the URL. Swallowing is not the same as
//      not calling through.
//
// Run in Chromium and WebKit. WebKit because that is the browser this project
// is actually used in.
//
// NOT in `npm run check`: it needs Playwright via the worker
// (`npm --prefix services/journey-worker install`). Run it when touching the
// guard. Mirrors the `check-external-link-guard` arrangement.

import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

let build, chromium, webkit
try {
  ;({ build } = require('esbuild'))
  ;({ chromium, webkit } = await import(
    path.join(ROOT, 'services/journey-worker/node_modules/playwright/index.mjs')
  ))
} catch (err) {
  console.error(
    'check-history-guard needs esbuild (root) + Playwright (worker).\n' +
      'Run: npm --prefix services/journey-worker install\n' +
      `Underlying error: ${err.message}`,
  )
  process.exit(1)
}

// Take the guard from the real module, not a copy. `historyGuard.ts` exports
// one string and imports nothing, so bundling it is just a way to evaluate the
// TS as JS.
const bundled = await build({
  entryPoints: [path.join(ROOT, 'src/components/frameHost/historyGuard.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  logLevel: 'silent',
})
const { HISTORY_SECURITY_ERROR_GUARD: GUARD } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)
if (typeof GUARD !== 'string' || !GUARD.includes('pushState') || !GUARD.includes('replaceState')) {
  console.error('check-history-guard: the guard source did not load as expected')
  process.exit(1)
}

const failures = []
const fail = (msg) => failures.push(msg)

/**
 * Report what happened when a frame ran `body`, as `{ name, message }` of the
 * thrown error or `null`. Errors are reported rather than thrown so an
 * assertion can be about the error's TYPE, not merely its presence.
 */
const probe = (body) => `<script>
  window.__result = null;
  try { ${body} } catch (e) { window.__result = { name: e && e.name, message: String(e && e.message) }; }
</script>`

async function runInSrcdoc(page, { guarded, body }) {
  return page.evaluate(
    async ({ html }) => {
      const frame = document.createElement('iframe')
      frame.srcdoc = html
      const done = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }))
      document.body.appendChild(frame)
      await done
      const w = frame.contentWindow
      return { url: w.location.href, result: w.__result }
    },
    { html: `<!doctype html>${guarded ? GUARD : ''}${probe(body)}` },
  )
}

// A real origin for assertion 4 — `about:srcdoc` and `about:blank` are both
// opaque, so "the guard calls through" can only be shown over http.
const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end(`<!doctype html><title>guard</title>${GUARD}`)
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

for (const [name, browserType] of [
  ['chromium', chromium],
  ['webkit', webkit],
]) {
  const browser = await browserType.launch()
  const page = await browser.newPage()
  await page.goto(`${origin}/host`)

  // 1. The premise.
  const bare = await runInSrcdoc(page, {
    guarded: false,
    body: "history.replaceState({}, '', '#/');",
  })
  if (bare.url !== 'about:srcdoc') {
    fail(`${name}: expected the frame's URL to be about:srcdoc, got ${bare.url}`)
  }
  if (bare.result?.name !== 'SecurityError') {
    fail(
      `${name}: WITHOUT the guard, replaceState in srcdoc must throw SecurityError — the whole ` +
        `reason the guard exists. Got ${JSON.stringify(bare.result)}`,
    )
  }

  // 2. Guarded, both methods, the way a router calls them.
  const guarded = await runInSrcdoc(page, {
    guarded: true,
    body: "history.replaceState({}, '', '#/'); history.pushState({}, '', '#/next');",
  })
  if (guarded.result !== null) {
    fail(
      `${name}: WITH the guard, a module-scope router's history calls must not throw. Got ` +
        JSON.stringify(guarded.result),
    )
  }

  // 3. Only SecurityError is swallowed.
  const badCall = await runInSrcdoc(page, { guarded: true, body: 'history.replaceState();' })
  if (badCall.result?.name !== 'TypeError') {
    fail(
      `${name}: the guard must swallow ONLY SecurityError — a bad call has to keep throwing, or ` +
        `it hides real bugs. Got ${JSON.stringify(badCall.result)}`,
    )
  }

  // 4. Inert where history works: the guard calls through.
  const passthrough = await page.evaluate(() => {
    const before = location.href
    history.replaceState({}, '', '#/guarded')
    return { before, after: location.href }
  })
  if (!passthrough.after.endsWith('#/guarded')) {
    fail(
      `${name}: over http the guard must CALL THROUGH, not just swallow. URL went ` +
        `${passthrough.before} → ${passthrough.after}`,
    )
  }

  await browser.close()
}

server.close()

if (failures.length > 0) {
  console.error('check-history-guard FAILED:\n')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('check-history-guard: 8 assertions OK (chromium + webkit)')
