// Verifies `src/components/frameHost/opaqueOriginGuard.ts` in real Chromium and
// WebKit `about:srcdoc` frames (jsdom assigns a real URL and cannot exercise
// opaque origins). Checks:
//   1. Unguarded `new URL(x, location.origin)` throws `TypeError` in srcdoc.
//   2. `location.origin` is unforgeable (why the guard patches `URL`).
//   3. Guarded calls resolve against the parent `baseURI`.
//   4. Valid bases, `instanceof URL`, and `URL` statics are unaffected.
//   5. Genuinely bad URLs and `null` bases still throw.
// Not in `npm run check` (requires Playwright from `services/journey-worker`).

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
    'check-opaque-origin-guard needs esbuild (root) + Playwright (worker).\n' +
      'Run: npm --prefix services/journey-worker install\n' +
      `Underlying error: ${err.message}`,
  )
  process.exit(1)
}

// Take the guard from the real module, not a copy.
const bundled = await build({
  entryPoints: [path.join(ROOT, 'src/components/frameHost/opaqueOriginGuard.ts')],
  bundle: true,
  format: 'esm',
  write: false,
  logLevel: 'silent',
})
const { OPAQUE_ORIGIN_URL_GUARD: GUARD } = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`
)
if (typeof GUARD !== 'string' || !GUARD.includes('baseURI')) {
  console.error('check-opaque-origin-guard: the guard source did not load as expected')
  process.exit(1)
}

const failures = []
const fail = (msg) => failures.push(msg)

/** Report `body`'s value, or the error it threw, as data. */
const probe = (body) => `<script>
  window.__result = null;
  try { window.__result = { ok: (function () { ${body} })() }; }
  catch (e) { window.__result = { err: { name: e && e.name, message: String(e && e.message) } }; }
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
      return { url: w.location.href, origin: w.location.origin, result: w.__result }
    },
    { html: `<!doctype html>${guarded ? GUARD : ''}${probe(body)}` },
  )
}

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' })
  res.end('<!doctype html><title>guard</title>')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`
const HOST = `${origin}/host`

for (const [name, browserType] of [
  ['chromium', chromium],
  ['webkit', webkit],
]) {
  const browser = await browserType.launch()
  const page = await browser.newPage()
  await page.goto(HOST)

  // 1. The premise. This is Wonder Blocks' `link-core.tsx`, verbatim in shape.
  const bare = await runInSrcdoc(page, {
    guarded: false,
    body: "return new URL('/about', window.location.origin).href;",
  })
  if (bare.url !== 'about:srcdoc') {
    fail(`${name}: expected the frame's URL to be about:srcdoc, got ${bare.url}`)
  }
  if (bare.origin !== 'null') {
    fail(`${name}: expected an opaque origin (the string "null"), got ${JSON.stringify(bare.origin)}`)
  }
  if (bare.result?.err?.name !== 'TypeError') {
    fail(
      `${name}: WITHOUT the guard, new URL(x, location.origin) in srcdoc must throw TypeError — ` +
        `the whole reason the guard exists. Got ${JSON.stringify(bare.result)}`,
    )
  }

  // 2. Why the guard patches URL and not Location.
  const unforgeable = await runInSrcdoc(page, {
    guarded: false,
    body:
      "Object.defineProperty(window.location, 'origin', { value: 'http://x', configurable: true });" +
      'return window.location.origin;',
  })
  if (unforgeable.result?.err?.name !== 'TypeError') {
    fail(
      `${name}: location.origin is expected to be unforgeable, which is why this guard patches ` +
        `URL instead of repairing the origin (issue #299 preferred the latter). If this now ` +
        `succeeds, the simpler fix has become available. Got ${JSON.stringify(unforgeable.result)}`,
    )
  }

  // 3. Guarded: the same call resolves against the parent's URL.
  const guarded = await runInSrcdoc(page, {
    guarded: true,
    body: "return new URL('/about', window.location.origin).href;",
  })
  if (guarded.result?.ok !== `${origin}/about`) {
    fail(
      `${name}: WITH the guard, new URL(x, location.origin) must resolve against the parent's ` +
        `base URL. Expected ${origin}/about, got ${JSON.stringify(guarded.result)}`,
    )
  }
  // `location.href` is `about:srcdoc`, equally unusable as a base, and equally
  // ours to repair.
  const viaHref = await runInSrcdoc(page, {
    guarded: true,
    body: "return new URL('/about', window.location.href).href;",
  })
  if (viaHref.result?.ok !== `${origin}/about`) {
    fail(`${name}: a base of about:srcdoc must be repaired too. Got ${JSON.stringify(viaHref.result)}`)
  }

  // 4. Inert where the base already works, and still a URL.
  const inert = await runInSrcdoc(page, {
    guarded: true,
    body:
      "const u = new URL('/a', 'https://example.com');" +
      "if (u.href !== 'https://example.com/a') return 'rebased a usable base: ' + u.href;" +
      "if (!(u instanceof URL)) return 'lost instanceof URL';" +
      "if (new URL('https://example.com/b').href !== 'https://example.com/b') return 'one-arg form broken';" +
      "if (typeof URL.createObjectURL !== 'function') return 'lost URL.createObjectURL';" +
      "return 'inert';",
  })
  if (inert.result?.ok !== 'inert') {
    fail(`${name}: the guard must not change a call that already works. Got ${JSON.stringify(inert.result)}`)
  }

  // 5. A genuinely bad call still throws.
  const stillThrows = await runInSrcdoc(page, {
    guarded: true,
    body: "return new URL('not a url', 'also not a url').href;",
  })
  if (stillThrows.result?.err?.name !== 'TypeError') {
    fail(
      `${name}: the guard must repair only an opaque base — a genuinely bad URL has to keep ` +
        `throwing, or it hides real bugs. Got ${JSON.stringify(stillThrows.result)}`,
    )
  }

  // 5b. A null base is the caller's bug, not ours. `String(null)` is the
  // string "null" — the same value an opaque origin produces — so a guard that
  // converts before testing swallows it and resolves against the editor's URL.
  const nullBase = await runInSrcdoc(page, {
    guarded: true,
    body: "return new URL('/a', null).href;",
  })
  if (nullBase.result?.err?.name !== 'TypeError') {
    fail(
      `${name}: new URL(x, null) must still throw — String(null) is "null", which is not an ` +
        `opaque origin. Got ${JSON.stringify(nullBase.result)}`,
    )
  }

  await browser.close()
}

server.close()

if (failures.length > 0) {
  console.error('check-opaque-origin-guard FAILED:\n')
  for (const f of failures) console.error(`  - ${f}`)
  process.exit(1)
}
console.log('check-opaque-origin-guard: 14 assertions OK (chromium + webkit)')
