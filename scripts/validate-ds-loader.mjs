// Node ESM loader hook that makes `import('https://esm.sh/...')` work.
//
// Node doesn't resolve HTTPS specifiers natively (well, Node 22+ has a flag,
// but the behaviour is unstable and Node 18 is our floor). This file uses
// the stable `resolve` / `load` loader API — invoked via
// `node --experimental-loader=./validate-ds-loader.mjs` — to:
//
//   1. Pass HTTPS specifiers through unchanged on resolve (Node normally
//      rejects them).
//   2. Resolve relative / bare specifiers encountered inside an already-
//      fetched HTTPS module against that module's URL — so nested imports
//      (esm.sh's `/v135/@radix-ui/react-slot@...` submodules, etc.) work
//      the same way they do in a browser.
//   3. Fetch HTTPS module bodies on load, cache them in-process, and hand
//      them back as ES-module source.
//
// Bounded by a conservative fetch timeout per URL. If esm.sh stalls, the
// validator's outer 60s deadline wins.
//
// The daemon ships this file alongside the validator bundle; see
// `daemon/core/src/validator.rs` for the spawn logic.

const SOURCE_CACHE = new Map();

const FETCH_TIMEOUT_MS = 20_000;

function isHttp(url) {
  return typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'));
}

async function fetchWithTimeout(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Fetching ${url} failed: HTTP ${res.status}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// --- resolve hook -----------------------------------------------------------

export async function resolve(specifier, context, nextResolve) {
  if (isHttp(specifier)) {
    return { url: specifier, shortCircuit: true, format: 'module' };
  }

  // A module fetched from esm.sh imports its transitive deps by bare or
  // root-relative specifiers (`/v135/react@18.3.1`, `react`, etc.). Those
  // need to resolve against the parent URL, not Node's local module graph.
  if (context.parentURL && isHttp(context.parentURL)) {
    // Absolute URLs get through the first branch above. Here we handle
    // relative/root-relative — resolved against the parent URL — and bare
    // specifiers — treated as esm.sh-relative since esm.sh is the only
    // registry we expect to see in this context.
    if (specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../')) {
      const resolved = new URL(specifier, context.parentURL).href;
      return { url: resolved, shortCircuit: true, format: 'module' };
    }
    // Bare specifier inside a fetched module. esm.sh will have rewritten
    // most of these at bundle time, but a few (like peer `react`) survive.
    // Resolve against the parent's origin as a bare-specifier lookup.
    const parentUrl = new URL(context.parentURL);
    const resolved = `${parentUrl.origin}/${specifier}`;
    return { url: resolved, shortCircuit: true, format: 'module' };
  }

  return nextResolve(specifier, context);
}

// --- load hook --------------------------------------------------------------

export async function load(url, context, nextLoad) {
  if (isHttp(url)) {
    const cached = SOURCE_CACHE.get(url);
    if (cached !== undefined) {
      return { source: cached, format: 'module', shortCircuit: true };
    }
    let source;
    try {
      source = await fetchWithTimeout(url);
    } catch (err) {
      // Re-throw with a prefix the validator's ResolveError matchers
      // (formatResolveErrorHint) can recognise.
      const msg = err && err.message ? err.message : String(err);
      throw new Error(`Failed to fetch ${url}: ${msg}`);
    }
    SOURCE_CACHE.set(url, source);
    return { source, format: 'module', shortCircuit: true };
  }
  return nextLoad(url, context);
}
