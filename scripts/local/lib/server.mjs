// Serves the prebuilt editor and canvas.
//
// The canvas runs user code in a cross-origin iframe and the bridge checks
// `event.origin` both ways (src/bridge/origins.ts), so the editor and canvas
// are always two origins:
//
//   one machine   http://editor.localhost:6310 (with the play viewer on
//                 http://play.localhost:6310) and http://canvas.localhost:6311,
//                 one loopback server per port (`startStaticServer`)
//   team server   two origins (`editor.<domain>` and `canvas.<domain>`, or
//                 `STATECRAFT_EDITOR_URL` and `STATECRAFT_CANVAS_URL`), all on
//                 one port, routed by Host header (`startRouter`). The editor
//                 origin also proxies Backend HTTP actions, the Backend API +
//                 sync WebSocket and the `/relay` WebSocket; the canvas origin
//                 also serves unauthenticated `/p/<shareSlug>/s/<stateId>`
//                 share links.
//
// Every page server:
//
// - injects `window.__STATECRAFT_CONFIG__` into the HTML it serves (see
//   src/lib/runtimeConfig.ts), and serves the public part as `/config.json`
//   so the CLI can find a team server's backend from its editor URL. Only a
//   local editor's injected copy carries the sign-in secret: not the canvas,
//   and not the play viewer, which renders shared design-system and state
//   code in same-origin srcdoc frames.
// - proxies `/api/ds-assets/*` to the backend's HTTP actions, so code-split
//   design-system bundles load same-origin.
// - refuses any Host header it does not serve. Without that, a site using
//   DNS rebinding could point its own hostname at 127.0.0.1 and read the
//   editor page, secret included, as same-origin.
import { createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

// Which of `hostnames` a request is for, or null if none. Bare loopback
// names answer as the first.
function siteFor(hostHeader, port, hostnames) {
  if (!hostHeader) return null;
  const host = hostHeader.toLowerCase();
  const named = hostnames.find((h) => host === `${h}:${port}`);
  if (named) return named;
  return ['localhost', '127.0.0.1', '[::1]'].some((h) => host === `${h}:${port}`) ? hostnames[0] : null;
}

// What `/config.json` returns: everything a client needs to find the backend,
// and nothing secret.
const PUBLIC_CONFIG_KEYS = ['backendUrl', 'backendSiteUrl', 'editorOrigin', 'canvasOrigin', 'playOrigin', 'version'];

function publicConfigJson(config) {
  return JSON.stringify(
    Object.fromEntries(PUBLIC_CONFIG_KEYS.filter((k) => config[k] != null).map((k) => [k, config[k]])),
  );
}

function injectConfig(html, config) {
  // `<` is escaped so no config value can close the script element.
  const json = JSON.stringify(config).replace(/</g, '\\u003c');
  const tag = `<script>window.__STATECRAFT_CONFIG__=${json};</script>`;
  return html.includes('<head>') ? html.replace('<head>', `<head>${tag}`) : tag + html;
}

// Routes handled by Backend HTTP actions (`backend/http.ts` and
// `server/auth`'s `auth.addHttpRoutes`) on `--site-proxy-port`. On a
// two-origin team server these share the editor origin alongside the Backend
// query/mutation/storage/sync endpoints (`/api/*`, `/version`).
const BACKEND_SITE_PREFIXES = [
  '/.well-known/',
  '/oauth/',
  '/api/auth/',
  '/api/agent-docs/',
  '/api/pr-reviews/',
  '/api/folder-relay/',
  '/api/github/',
  '/api/figma/',
  '/api/gitlab/',
  '/api/editor-agent/',
  '/api/ds-assets/',
];

export function isBackendSitePath(pathname) {
  return (
    pathname === '/api/unsubscribe' ||
    pathname.startsWith('/api/unsubscribe/') ||
    BACKEND_SITE_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

// Public URLs for a team server. STATECRAFT_DOMAIN=acme.com gives
// editor.acme.com and canvas.acme.com; either can be set directly with
// STATECRAFT_EDITOR_URL and STATECRAFT_CANVAS_URL when the two hosts do not
// share a parent domain (for example, two platform-assigned container URLs).
// On Fly.io (FLY_APP_NAME) or a two-service Railway project (`statecraft` +
// `canvas`, via RAILWAY_PUBLIC_DOMAIN and RAILWAY_SERVICE_CANVAS_URL), both
// URLs derive automatically when unset.
export function resolveServerUrls(env) {
  const scheme = env.STATECRAFT_SCHEME || 'https';
  const domain = env.STATECRAFT_DOMAIN?.trim();
  if (domain && /(^|\.)example\.(com|org|net)$/i.test(domain)) {
    throw new Error(
      `STATECRAFT_DOMAIN is ${domain}, the example value. Set it to your own domain, such as statecraft.yourcompany.com.`,
    );
  }
  const hasExplicit = Boolean(
    domain || env.STATECRAFT_EDITOR_URL?.trim() || env.STATECRAFT_CANVAS_URL?.trim(),
  );
  const flyApp = !hasExplicit ? env.FLY_APP_NAME?.trim() : '';
  const railwayEditor = !hasExplicit ? env.RAILWAY_PUBLIC_DOMAIN?.trim() : '';
  const railwayCanvas = !hasExplicit ? env.RAILWAY_SERVICE_CANVAS_URL?.trim() : '';
  const platformDefault = (role) => {
    if (flyApp) {
      return role === 'editor' ? `https://${flyApp}.fly.dev` : `https://${flyApp}.fly.dev:8443`;
    }
    if (railwayEditor && railwayCanvas) {
      return role === 'editor' ? `https://${railwayEditor}` : `https://${railwayCanvas}`;
    }
    return '';
  };
  const pick = (role, name) => {
    const v = env[name]?.trim() || (domain ? `${scheme}://${role}.${domain}` : platformDefault(role));
    if (!v) return null;
    try {
      return new URL(v).origin;
    } catch {
      throw new Error(`${name} is not a URL: ${v}`);
    }
  };
  const urls = {
    editor: pick('editor', 'STATECRAFT_EDITOR_URL'),
    canvas: pick('canvas', 'STATECRAFT_CANVAS_URL'),
  };
  const unset = Object.entries(urls)
    .filter(([, v]) => !v)
    .map(([k]) => `STATECRAFT_${k.toUpperCase()}_URL`);
  if (unset.length) {
    throw new Error(`Set STATECRAFT_DOMAIN, or both of: ${unset.join(', ')}.`);
  }
  if (new URL(urls.editor).host.toLowerCase() === new URL(urls.canvas).host.toLowerCase()) {
    throw new Error('The editor and canvas URLs must have distinct hosts.');
  }
  return urls;
}

// Single-file cap on `/api/storage/upload` when proxied through the team
// server's router. Every `record` mutation enforces a tighter per-feature cap
// (2 MB-30 MB), and `backend/storageSweep.ts` reaps blobs whose `record` never
// arrives; this stops a single unrecorded upload from writing gigabytes to disk
// before the sweep runs.
export const MAX_STORAGE_UPLOAD_BYTES = 32 * 1024 * 1024;

// Host is rewritten to the upstream's. The Backend backend builds absolute URLs
// (storage, auth redirects) from its `--backend-origin` / `--backend-site` flags,
// not from Host, so nothing depends on the public one surviving.
function proxy(req, res, upstreamOrigin, { maxUploadBytes = 0, targetPath } = {}) {
  const target = new URL(targetPath ?? req.url, upstreamOrigin);
  const cap = maxUploadBytes > 0 && target.pathname.startsWith('/api/storage/upload') ? maxUploadBytes : 0;
  if (cap > 0) {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > cap) {
      res.on('finish', () => req.destroy());
      res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' });
      res.end('Upload exceeds maximum size');
      return;
    }
  }
  const upstream = http.request(
    target,
    { method: req.method, headers: { ...req.headers, host: target.host } },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502);
    res.end('Backend unavailable');
  });
  if (cap > 0) {
    let seen = 0;
    let over = false;
    req.on('data', (chunk) => {
      if (over) return;
      seen += chunk.length;
      if (seen > cap) {
        over = true;
        req.pause();
        upstream.destroy();
        res.on('finish', () => req.destroy());
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' });
        }
        res.end('Upload exceeds maximum size');
        return;
      }
      if (!upstream.write(chunk)) req.pause();
    });
    upstream.on('drain', () => {
      if (!over) req.resume();
    });
    req.on('end', () => {
      if (!over) upstream.end();
    });
    req.on('error', () => upstream.destroy());
    return;
  }
  req.pipe(upstream);
}

// WebSocket (and any other Upgrade) pass-through: replay the request head to
// the upstream and splice the two sockets together.
function proxyUpgrade(req, socket, head, upstreamOrigin) {
  const target = new URL(upstreamOrigin);
  const upstream = net.connect(Number(target.port || 80), target.hostname, () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = name.toLowerCase() === 'host' ? target.host : req.rawHeaders[i + 1];
      lines.push(`${name}: ${value}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head?.length) upstream.write(head);
    socket.pipe(upstream).pipe(socket);
  });
  const close = () => {
    socket.destroy();
    upstream.destroy();
  };
  upstream.on('error', close);
  socket.on('error', close);
}

function portError(err, port) {
  if (err?.code === 'EADDRINUSE') {
    return new Error(`Port ${port} is already in use. Stop whatever is using it, or pass a different port.`);
  }
  return err;
}

function safeDecodePath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function resolveFileInRoot(rootAbs, rel) {
  const file = path.resolve(rootAbs, '.' + rel);
  if (file !== rootAbs && !file.startsWith(rootAbs + path.sep)) return null;
  try {
    return fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function serveConfigJson(req, res, publicConfig) {
  res.writeHead(200, {
    'Content-Type': MIME['.json'],
    'Cache-Control': 'no-cache',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(req.method === 'HEAD' ? undefined : publicConfig);
}

function serveHtml(req, res, html, headers) {
  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache', ...headers });
  res.end(req.method === 'HEAD' ? undefined : html);
}

function serveStaticFile(req, res, file, rel, config, htmlHeaders) {
  const ext = path.extname(file).toLowerCase();
  const isHtml = ext === '.html';
  res.writeHead(200, {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    // Vite fingerprints everything under assets/, so it can be cached hard.
    'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    ...(isHtml ? htmlHeaders : { 'X-Content-Type-Options': 'nosniff' }),
  });
  if (req.method === 'HEAD') {
    res.end();
  } else if (isHtml) {
    res.end(injectConfig(fs.readFileSync(file, 'utf8'), config));
  } else {
    fs.createReadStream(file).pipe(res);
  }
}

/**
 * A request handler for one page origin (editor, play or canvas).
 *
 * @param {object} opts
 * @param {string} opts.root        directory to serve
 * @param {string} opts.indexFile   HTML entry served for `/` and unknown routes
 * @param {object} opts.config      injected as window.__STATECRAFT_CONFIG__
 * @param {string} opts.siteUrl     backend HTTP actions origin, for the proxy
 * @param {object} [opts.headers]   extra headers on every HTML response
 */
export function createStaticHandler({ root, indexFile, config, siteUrl, headers = {} }) {
  const rootAbs = path.resolve(root);
  const indexAbs = path.join(rootAbs, indexFile);
  const indexHtml = injectConfig(fs.readFileSync(indexAbs, 'utf8'), config);
  const publicConfig = publicConfigJson(config);

  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname.startsWith('/api/ds-assets/')) {
      proxy(req, res, siteUrl);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === '/config.json') {
      serveConfigJson(req, res, publicConfig);
      return;
    }
    const rel = safeDecodePath(url.pathname);
    if (rel === null) {
      res.writeHead(400).end('Bad request');
      return;
    }
    const file = resolveFileInRoot(rootAbs, rel);
    const servesIndex = !file || file === indexAbs;
    if (servesIndex) {
      // Unknown paths are client-side routes. A path that looks like a file
      // (has an extension) and is missing is a real 404, so a broken asset
      // reference does not come back as HTML with a 200.
      if (!file && path.extname(rel) && rel !== '/') {
        res.writeHead(404).end('Not found');
        return;
      }
      serveHtml(req, res, indexHtml, headers);
      return;
    }
    serveStaticFile(req, res, file, rel, config, headers);
  };
}

/**
 * Team-server handler for the `editor` origin. Serves the editor SPA while
 * path-routing Backend HTTP actions (`isBackendSitePath`), the Backend API +
 * reactive WebSocket (`/api/*`, `/version`), and the folder relay (`/relay`).
 */
export function createServerEditorRoute({ editorRoot, config, headers = {}, backendUrl, siteUrl, relayUrl }) {
  const staticEditor = createStaticHandler({
    root: editorRoot,
    indexFile: 'index.html',
    config,
    siteUrl,
    headers,
  });

  return {
    handle(req, res) {
      const url = new URL(req.url ?? '/', 'http://local');
      if (url.pathname === '/relay/healthz' && (req.method === 'GET' || req.method === 'HEAD')) {
        proxy(req, res, relayUrl, { targetPath: '/healthz' });
        return;
      }
      if (isBackendSitePath(url.pathname)) {
        proxy(req, res, siteUrl);
        return;
      }
      if (url.pathname === '/version' || url.pathname.startsWith('/api/')) {
        proxy(req, res, backendUrl, { maxUploadBytes: MAX_STORAGE_UPLOAD_BYTES });
        return;
      }
      staticEditor(req, res);
    },
    upgrade(req, socket, head) {
      const url = new URL(req.url ?? '/', 'http://local');
      if (url.pathname === '/relay' || url.pathname.startsWith('/relay/')) {
        proxyUpgrade(req, socket, head, relayUrl);
        return;
      }
      if (url.pathname.startsWith('/api/')) {
        proxyUpgrade(req, socket, head, backendUrl);
        return;
      }
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
    },
  };
}

/**
 * The loopback origin of the dev server a `/dev/...` path points at, or `null`
 * when the path's signature does not check out. Backend signs these paths for
 * workspace members only; see `backend/lib/devServerAccess.ts` for the format.
 * Checking here means a request can reach no loopback port but a dev server's.
 */
export function devServerTarget(pathname, secret) {
  if (!secret) return null;
  const m = /^\/dev\/([a-z0-9]+)\/(\d{4,5})\/([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\//.exec(pathname);
  if (!m) return null;
  const [, designSystemId, port, nonce, sig] = m;
  const expected = createHmac('sha256', secret).update(`${designSystemId}:${port}:${nonce}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const n = Number(port);
  if (n < 1024 || n > 65535) return null;
  return `http://127.0.0.1:${n}`;
}

/**
 * Team-server handler for the `canvas` origin. Serves both the framed
 * cross-origin `canvas.html` sandbox (`/?projectId=…`, `/?surface=…`,
 * `/canvas.html`) and top-level public Play links (`/p/<shareSlug>/s/<stateId>`),
 * which hold no editor auth session.
 */
export function createServerCanvasRoute({
  canvasRoot,
  editorRoot,
  config,
  canvasHeaders = {},
  playHeaders = {},
  siteUrl,
  devServerSecret,
}) {
  const canvasRootAbs = path.resolve(canvasRoot);
  const editorRootAbs = path.resolve(editorRoot);
  const canvasIndexAbs = path.join(canvasRootAbs, 'canvas.html');
  const editorIndexAbs = path.join(editorRootAbs, 'index.html');
  const canvasIndexHtml = injectConfig(fs.readFileSync(canvasIndexAbs, 'utf8'), config);
  const playIndexHtml = injectConfig(fs.readFileSync(editorIndexAbs, 'utf8'), config);
  const publicConfig = publicConfigJson(config);

  // Design systems' dev servers, run by the worker. Hot updates use a
  // websocket on the same path, hence `upgrade`.
  const handle = (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (url.pathname.startsWith('/api/ds-assets/')) {
      proxy(req, res, siteUrl);
      return;
    }
    if (url.pathname.startsWith('/dev/')) {
      const target = devServerTarget(url.pathname, devServerSecret);
      if (!target) {
        res.writeHead(404).end('Not found');
        return;
      }
      proxy(req, res, target);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === '/config.json') {
      serveConfigJson(req, res, publicConfig);
      return;
    }
    const rel = safeDecodePath(url.pathname);
    if (rel === null) {
      res.writeHead(400).end('Bad request');
      return;
    }
    const isPlayNavigation =
      url.pathname === '/p' ||
      url.pathname.startsWith('/p/') ||
      (url.pathname === '/' && url.search === '' && req.headers['sec-fetch-dest'] === 'document');
    if (isPlayNavigation) {
      serveHtml(req, res, playIndexHtml, playHeaders);
      return;
    }
    const canvasFile = resolveFileInRoot(canvasRootAbs, rel);
    const editorFile = canvasFile ? null : resolveFileInRoot(editorRootAbs, rel);
    const file = canvasFile ?? (editorFile && editorFile !== editorIndexAbs ? editorFile : null);
    if (!file || file === canvasIndexAbs) {
      if (!file && path.extname(rel) && rel !== '/') {
        res.writeHead(404).end('Not found');
        return;
      }
      serveHtml(req, res, canvasIndexHtml, canvasHeaders);
      return;
    }
    serveStaticFile(req, res, file, rel, config, canvasHeaders);
  };
  const upgrade = (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const target = url.pathname.startsWith('/dev/') ? devServerTarget(url.pathname, devServerSecret) : null;
    if (!target) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    proxyUpgrade(req, socket, head, target);
  };
  return { handle, upgrade };
}

/**
 * One loopback server, as the one-machine stack runs it. It can answer for
 * several host names, each with its own page handler: the editor and the play
 * viewer share a port but are two origins, and only the editor's page may
 * carry the sign-in secret.
 *
 * @param {object} opts
 * @param {number} opts.port
 * @param {Record<string, object>} opts.sites  hostname -> `createStaticHandler`
 *        options. The first also answers `localhost`, `127.0.0.1` and `[::1]`.
 * @param {(req, res) => boolean} [opts.api]  for the first site only, tried
 *        after the Host check; returns true if it handled the request
 *        (`localApi.mjs`)
 */
export function startStaticServer({ port, sites, api }) {
  const hostnames = Object.keys(sites);
  const serve = new Map(hostnames.map((h) => [h, createStaticHandler(sites[h])]));
  const handler = (req, res) => {
    const site = siteFor(req.headers.host, port, hostnames);
    if (!site) {
      res.writeHead(421, { 'Content-Type': 'text/plain' }).end('Misdirected request');
      return;
    }
    if (site === hostnames[0] && api?.(req, res)) return;
    serve.get(site)(req, res);
  };

  // Listen on both loopback families: browsers resolve `*.localhost` to ::1
  // or 127.0.0.1 depending on platform, and never to anything else.
  const servers = [];
  const listen = (address) =>
    new Promise((resolve, reject) => {
      const server = http.createServer(handler);
      server.once('error', reject);
      server.listen(port, address, () => {
        servers.push(server);
        resolve();
      });
    });
  return (async () => {
    await listen('127.0.0.1').catch((err) => {
      throw portError(err, port);
    });
    try {
      await listen('::1');
    } catch (err) {
      // No IPv6 loopback on this machine: 127.0.0.1 is enough. But if ::1 is
      // simply taken, another server would answer every browser that resolves
      // `*.localhost` to ::1, which is most of them. That happened during
      // development (a stray Vite dev server on the same port), and the
      // editor silently loaded the wrong app. So that case is fatal.
      if (err?.code !== 'EADDRNOTAVAIL' && err?.code !== 'EAFNOSUPPORT') {
        await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
        throw portError(err, port);
      }
    }
    return {
      url: `http://${hostnames[0]}:${port}`,
      close: () => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))),
    };
  })();
}

const escapeHtml = (v) =>
  String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// What someone sees when they open the server at an address it does not serve,
// such as a platform's default URL, a raw IP or a mistyped domain.
export function misdirectedPage(host, expectedOrigins) {
  const [editor] = expectedOrigins;
  const list = expectedOrigins.length
    ? `<p>This Statecraft server answers at:</p><ul>${expectedOrigins
        .map((o) => `<li><code>${escapeHtml(o)}</code></li>`)
        .join('')}</ul>`
    : '';
  const open = editor ? `<p>To use Statecraft, open <a href="${escapeHtml(editor)}">${escapeHtml(editor)}</a>.</p>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Wrong address for this server</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;color:#1a1a1a}code{background:#f2f2f2;padding:0 .25rem}</style>
</head><body><h1>Wrong address for this server</h1>
<p>You opened <code>${escapeHtml(host || 'this server')}</code>.</p>
${list}${open}
<p>If you run this server and these addresses are wrong, change <code>STATECRAFT_DOMAIN</code>, or <code>STATECRAFT_EDITOR_URL</code> and <code>STATECRAFT_CANVAS_URL</code>, and restart it.</p>
</body></html>`;
}

/**
 * The team server's single front door: one port, routed by Host header.
 *
 * @param {object} opts
 * @param {number} opts.port
 * @param {string} opts.address   interface to bind, usually 0.0.0.0
 * @param {Record<string, ((req, res) => void) | { handle: (req, res) => void, upgrade?: (req, socket, head) => void } | { upstream: string }>} opts.routes
 *        host (with or without `:port`) -> handler, `{ handle, upgrade }`, or
 *        `{ upstream }`
 * @param {string[]} [opts.expectedOrigins] public origins, named on the page a
 *        request for any other host gets
 * @param {() => Promise<Record<string, boolean>>} [opts.deepHealth] each
 *        part's state, for `/healthz?deep=1`
 */
export function startRouter({ port, address, routes, expectedOrigins = [], deepHealth }) {
  const table = new Map(Object.entries(routes).map(([h, r]) => [h.toLowerCase(), r]));
  const hasPortRoutes = [...table.keys()].some((k) => k.includes(':'));
  const lookup = (req) => {
    let rawHost = (req.headers.host ?? '').toLowerCase();
    const flyPort = String(req.headers['fly-forwarded-port'] ?? '').trim();
    if (flyPort && flyPort !== '80' && flyPort !== '443' && rawHost && !rawHost.includes(':')) {
      rawHost = `${rawHost}:${flyPort}`;
    }
    const stripped = hasPortRoutes ? rawHost.replace(/:(80|443)$/, '') : rawHost.replace(/:\d+$/, '');
    return table.get(rawHost) ?? table.get(stripped);
  };
  const server = http.createServer((req, res) => {
    if ((req.method === 'GET' || req.method === 'HEAD') && (req.url === '/healthz' || req.url?.startsWith('/healthz?'))) {
      const deep = deepHealth && new URLSearchParams(req.url.split('?')[1] ?? '').get('deep') === '1';
      if (!deep) {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : 'ok');
        return;
      }
      deepHealth()
        .catch(() => ({ router: true }))
        .then((parts) => {
          const ok = Object.values(parts).every(Boolean);
          res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : JSON.stringify({ ok, ...parts }));
        });
      return;
    }
    const route = lookup(req);
    if (!route) {
      res.writeHead(421, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(misdirectedPage(req.headers.host ?? '', expectedOrigins));
    } else if (typeof route === 'function') {
      route(req, res);
    } else if (typeof route.handle === 'function') {
      route.handle(req, res);
    } else {
      proxy(req, res, route.upstream, { maxUploadBytes: MAX_STORAGE_UPLOAD_BYTES });
    }
  });
  server.on('upgrade', (req, socket, head) => {
    const route = lookup(req);
    if (!route || typeof route === 'function') {
      socket.end('HTTP/1.1 421 Misdirected Request\r\n\r\n');
    } else if (typeof route.upgrade === 'function') {
      route.upgrade(req, socket, head);
    } else if (route.upstream) {
      proxyUpgrade(req, socket, head, route.upstream);
    } else {
      socket.end('HTTP/1.1 421 Misdirected Request\r\n\r\n');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', (err) => reject(portError(err, port)));
    const onListening = () =>
      resolve({
        port: server.address()?.port ?? port,
        close: () => new Promise((r) => server.close(r)),
      });
    if (address) server.listen(port, address, onListening);
    else server.listen(port, onListening);
  });
}
