import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { securityHeaders } from '../lib/csp.mjs';
import {
  createServerCanvasRoute,
  createServerEditorRoute,
  devServerTarget,
  isBackendSitePath,
  resolveMaxStorageUploadBytes,
  resolveServerUrls,
  startRouter,
} from '../lib/server.mjs';

test('resolveMaxStorageUploadBytes derives upload ceiling from STATECRAFT_BUNDLE_*_MAX_MB', () => {
  const MB = 1024 * 1024;
  assert.equal(resolveMaxStorageUploadBytes({}), 40 * MB);
  assert.equal(resolveMaxStorageUploadBytes({ STATECRAFT_BUNDLE_JS_MAX_MB: '100' }), 100 * MB);
  assert.equal(resolveMaxStorageUploadBytes({ STATECRAFT_BUNDLE_CSS_MAX_MB: '64' }), 64 * MB);
  assert.equal(resolveMaxStorageUploadBytes({ STATECRAFT_BUNDLE_TOTAL_MAX_MB: '120' }), 120 * MB);
  assert.equal(
    resolveMaxStorageUploadBytes({
      STATECRAFT_BUNDLE_JS_MAX_MB: '10',
      STATECRAFT_BUNDLE_CSS_MAX_MB: '5',
      STATECRAFT_BUNDLE_TOTAL_MAX_MB: '25',
    }),
    25 * MB,
  );
  // Invalid or non-positive values fall back to defaults.
  assert.equal(
    resolveMaxStorageUploadBytes({
      STATECRAFT_BUNDLE_JS_MAX_MB: '0',
      STATECRAFT_BUNDLE_TOTAL_MAX_MB: 'not-a-number',
    }),
    40 * MB,
  );
});

test('resolveServerUrls derives two origins from STATECRAFT_DOMAIN or explicit URLs', () => {
  assert.deepEqual(resolveServerUrls({ STATECRAFT_DOMAIN: 'statecraft.acme.com' }), {
    editor: 'https://editor.statecraft.acme.com',
    canvas: 'https://canvas.statecraft.acme.com',
  });

  assert.deepEqual(
    resolveServerUrls({
      STATECRAFT_DOMAIN: 'local.test',
      STATECRAFT_SCHEME: 'http',
    }),
    {
      editor: 'http://editor.local.test',
      canvas: 'http://canvas.local.test',
    },
  );

  assert.deepEqual(
    resolveServerUrls({
      STATECRAFT_EDITOR_URL: 'https://statecraft-editor.up.railway.app/some/path',
      STATECRAFT_CANVAS_URL: 'https://statecraft-canvas.up.railway.app',
    }),
    {
      editor: 'https://statecraft-editor.up.railway.app',
      canvas: 'https://statecraft-canvas.up.railway.app',
    },
  );

  assert.deepEqual(
    resolveServerUrls({
      STATECRAFT_EDITOR_URL: 'https://box.tail.ts.net:8443',
      STATECRAFT_CANVAS_URL: 'https://box.tail.ts.net:8444',
    }),
    {
      editor: 'https://box.tail.ts.net:8443',
      canvas: 'https://box.tail.ts.net:8444',
    },
  );

  // Fly.io automatic zero-DNS derivation from FLY_APP_NAME.
  assert.deepEqual(resolveServerUrls({ FLY_APP_NAME: 'acme-statecraft' }), {
    editor: 'https://acme-statecraft.fly.dev',
    canvas: 'https://acme-statecraft.fly.dev:8443',
  });
  // Explicit STATECRAFT_DOMAIN overrides FLY_APP_NAME when a custom domain is added.
  assert.deepEqual(
    resolveServerUrls({ FLY_APP_NAME: 'acme-statecraft', STATECRAFT_DOMAIN: 'sc.acme.com' }),
    {
      editor: 'https://editor.sc.acme.com',
      canvas: 'https://canvas.sc.acme.com',
    },
  );

  // Railway automatic derivation from RAILWAY_PUBLIC_DOMAIN + RAILWAY_SERVICE_CANVAS_URL.
  assert.deepEqual(
    resolveServerUrls({
      RAILWAY_PUBLIC_DOMAIN: 'statecraft-prod.up.railway.app',
      RAILWAY_SERVICE_CANVAS_URL: 'canvas-prod.up.railway.app',
    }),
    {
      editor: 'https://statecraft-prod.up.railway.app',
      canvas: 'https://canvas-prod.up.railway.app',
    },
  );

  assert.throws(() => resolveServerUrls({}), /Set STATECRAFT_DOMAIN/);
  // The value in .env.example's comments, left unchanged.
  assert.throws(() => resolveServerUrls({ STATECRAFT_DOMAIN: 'statecraft.example.com' }), /the example value/);
  assert.throws(
    () =>
      resolveServerUrls({
        STATECRAFT_EDITOR_URL: 'https://same.example.com',
        STATECRAFT_CANVAS_URL: 'https://same.example.com',
      }),
    /distinct hosts/,
  );
});

test('isBackendSitePath separates Backend HTTP actions from Backend API and editor routes', () => {
  const sitePaths = [
    '/.well-known/openid-configuration',
    '/.well-known/jwks.json',
    '/oauth/authorize',
    '/api/auth/signin/github',
    '/api/auth/callback/google',
    '/api/unsubscribe',
    '/api/agent-docs/sync-root',
    '/api/pr-reviews/run',
    '/api/pr-reviews/mint-ephemeral-publish-token',
    '/api/folder-relay/verify',
    '/api/github/webhook',
    '/api/github/oauth-callback',
    '/api/figma/oauth-callback',
    '/api/gitlab/oauth-callback',
    '/api/editor-agent/stream',
    '/api/ds-assets/ds_1/hash_1/entry.js',
  ];
  for (const p of sitePaths) {
    assert.equal(isBackendSitePath(p), true, `expected ${p} to route to Backend HTTP actions`);
  }

  const nonSitePaths = [
    '/',
    '/w/ws_123',
    '/p/proj_123',
    '/account/integrations',
    '/version',
    '/api/query',
    '/api/query_ts',
    '/api/mutation',
    '/api/action',
    '/api/function',
    '/api/debug_event',
    '/api/storage/upload',
    '/api/storage/018f-blob',
    '/api/1.39.1/sync',
    '/relay',
  ];
  for (const p of nonSitePaths) {
    assert.equal(isBackendSitePath(p), false, `expected ${p} NOT to route to Backend HTTP actions`);
  }
});

test('the canvas route proxies signed /dev/ paths to dev servers, and nothing else', async (t) => {
  const secret = 'test-dev-server-secret';
  process.env.DEV_SERVER_ACCESS_SECRET = secret;
  const { signedDevServerPath } = await import('../../../backend/lib/devServerAccess.ts');
  t.after(() => {
    delete process.env.DEV_SERVER_ACCESS_SECRET;
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-dev-proxy-test-'));
  fs.mkdirSync(path.join(tmp, 'editor'));
  fs.mkdirSync(path.join(tmp, 'canvas'));
  fs.writeFileSync(path.join(tmp, 'editor', 'index.html'), '<!doctype html><head></head><body>EDITOR</body>');
  fs.writeFileSync(path.join(tmp, 'canvas', 'canvas.html'), '<!doctype html><head></head><body>CANVAS</body>');
  const dev = await startMockUpstream('dev');
  const other = await startMockUpstream('other');
  const devPort = Number(new URL(dev.url).port);
  const otherPort = Number(new URL(other.url).port);
  const router = await startRouter({
    port: 0,
    address: '127.0.0.1',
    routes: {
      'canvas.example.com': createServerCanvasRoute({
        canvasRoot: path.join(tmp, 'canvas'),
        editorRoot: path.join(tmp, 'editor'),
        config: { version: 'test' },
        siteUrl: other.url,
        devServerSecret: secret,
      }),
    },
  });
  t.after(async () => {
    await router.close();
    await Promise.all([dev.close(), other.close()]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const base = await signedDevServerPath('k97dsid', devPort);
  assert.match(base, /^\/dev\/k97dsid\/\d+\/[\w-]+\.[\w-]+\/$/);
  assert.equal(devServerTarget(base, secret), dev.url);

  // Module requests and frame posts reach the dev server with the path intact.
  const get = await requestHttp(router.port, { host: 'canvas.example.com', path: `${base}@vite/client` });
  assert.equal(get.status, 200);
  assert.deepEqual(JSON.parse(get.text), { upstream: 'dev', method: 'GET', url: `${base}@vite/client`, bytes: 0 });
  const post = await requestHttp(router.port, {
    host: 'canvas.example.com',
    method: 'POST',
    path: `${base}__statecraft/frame?id=f1`,
    body: '<Button />',
  });
  assert.equal(JSON.parse(post.text).bytes, 10);

  // Hot updates: the websocket upgrade is proxied too.
  const upgraded = await requestUpgrade(router.port, { host: 'canvas.example.com', path: base });
  assert.match(upgraded, /101 Switching Protocols/);
  assert.match(upgraded, /X-Upstream: dev/);

  // A changed port, design system or signature is refused, so no other
  // loopback port can be reached.
  const otherPortPath = base.replace(`/${devPort}/`, `/${otherPort}/`);
  const otherDsPath = base.replace('/k97dsid/', '/k97other/');
  const badSig = base.replace(/\.[\w-]+\/$/, '.AAAA/');
  for (const p of [otherPortPath, otherDsPath, badSig, '/dev/k97dsid/']) {
    const res = await requestHttp(router.port, { host: 'canvas.example.com', path: `${p}x.js` });
    assert.equal(res.status, 404, p);
    const up = await requestUpgrade(router.port, { host: 'canvas.example.com', path: p });
    assert.match(up, /404 Not Found/, p);
  }
  assert.equal(devServerTarget(base, 'another-secret'), null);
  assert.equal(devServerTarget(base, undefined), null);
});

function startMockUpstream(label) {
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c) => {
      bytes += c.length;
    });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ upstream: label, method: req.method, url: req.url, bytes }));
    });
  });
  server.on('upgrade', (req, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `X-Upstream: ${label}\r\n` +
        `X-Upgrade-Url: ${req.url}\r\n\r\n`,
    );
    socket.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

function requestHttp(port, { host, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: {
          ...(host ? { Host: host } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function requestUpgrade(port, { host, path: reqPath }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${reqPath} HTTP/1.1\r\n` +
          `Host: ${host}\r\n` +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n\r\n',
      );
    });
    const chunks = [];
    socket.on('data', (c) => chunks.push(c));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

test('two-origin server router multiplexes editor, canvas, play, backend, site and relay', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-router-test-'));
  const editorRoot = path.join(tmp, 'editor');
  const canvasRoot = path.join(tmp, 'canvas');
  fs.mkdirSync(path.join(editorRoot, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(canvasRoot, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(editorRoot, 'index.html'), '<!doctype html><head></head><body>EDITOR_APP</body>');
  fs.writeFileSync(path.join(editorRoot, 'assets', 'index-123.js'), 'console.log("editor");');
  fs.writeFileSync(path.join(canvasRoot, 'canvas.html'), '<!doctype html><head></head><body>CANVAS_APP</body>');
  fs.writeFileSync(path.join(canvasRoot, 'assets', 'canvas-456.js'), 'console.log("canvas");');

  const backend = await startMockUpstream('backend');
  const site = await startMockUpstream('site');
  const relay = await startMockUpstream('relay');

  const origins = {
    backendUrl: 'https://editor.example.com',
    backendSiteUrl: 'https://editor.example.com',
    editorOrigin: 'https://editor.example.com',
    canvasOrigin: 'https://canvas.example.com',
    playOrigin: 'https://canvas.example.com',
    localMode: false,
  };
  const shared = { ...origins, version: '1.0.0-test' };

  const router = await startRouter({
    port: 0,
    address: '127.0.0.1',
    routes: {
      'editor.example.com': createServerEditorRoute({
        editorRoot,
        config: shared,
        headers: securityHeaders('editor', origins),
        backendUrl: backend.url,
        siteUrl: site.url,
        relayUrl: relay.url,
      }),
      'canvas.example.com': createServerCanvasRoute({
        canvasRoot,
        editorRoot,
        config: shared,
        canvasHeaders: securityHeaders('canvas', origins),
        playHeaders: securityHeaders('play', origins),
        siteUrl: site.url,
      }),
    },
  });

  t.after(async () => {
    await router.close();
    await Promise.all([backend.close(), site.close(), relay.close()]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Container healthcheck works regardless of Host header.
  const health = await requestHttp(router.port, { host: '127.0.0.1:8080', path: '/healthz' });
  assert.equal(health.status, 200);
  assert.equal(health.text, 'ok');

  // Unknown Host is rejected on every other route.
  const misdirected = await requestHttp(router.port, { host: 'unknown.example.com', path: '/' });
  assert.equal(misdirected.status, 421);

  // Editor SPA + /config.json.
  const editorHome = await requestHttp(router.port, { host: 'editor.example.com', path: '/w/ws_1' });
  assert.equal(editorHome.status, 200);
  assert.match(editorHome.text, /EDITOR_APP/);
  assert.match(editorHome.text, /window\.__STATECRAFT_CONFIG__=/);
  assert.match(editorHome.headers['content-security-policy'], /frame-ancestors 'none'/);

  const cfg = await requestHttp(router.port, { host: 'editor.example.com:443', path: '/config.json' });
  assert.equal(cfg.status, 200);
  assert.deepEqual(JSON.parse(cfg.text), {
    backendUrl: 'https://editor.example.com',
    backendSiteUrl: 'https://editor.example.com',
    editorOrigin: 'https://editor.example.com',
    canvasOrigin: 'https://canvas.example.com',
    playOrigin: 'https://canvas.example.com',
    version: '1.0.0-test',
  });

  // Backend HTTP actions on editor origin.
  const oidc = await requestHttp(router.port, {
    host: 'editor.example.com',
    path: '/.well-known/openid-configuration',
  });
  assert.equal(JSON.parse(oidc.text).upstream, 'site');

  const agentStream = await requestHttp(router.port, {
    host: 'editor.example.com',
    method: 'POST',
    path: '/api/editor-agent/stream',
    body: '{}',
  });
  assert.equal(JSON.parse(agentStream.text).upstream, 'site');

  // Backend core API on editor origin.
  const query = await requestHttp(router.port, {
    host: 'editor.example.com',
    method: 'POST',
    path: '/api/query',
    body: '{}',
  });
  assert.equal(JSON.parse(query.text).upstream, 'backend');

  const ver = await requestHttp(router.port, { host: 'editor.example.com', path: '/version' });
  assert.equal(JSON.parse(ver.text).upstream, 'backend');

  // Relay healthz rewrite on editor origin.
  const relayHealth = await requestHttp(router.port, { host: 'editor.example.com', path: '/relay/healthz' });
  assert.deepEqual(JSON.parse(relayHealth.text), {
    upstream: 'relay',
    method: 'GET',
    url: '/healthz',
    bytes: 0,
  });

  // WebSocket upgrades on editor origin: /api/* -> backend, /relay -> relay.
  const syncWs = await requestUpgrade(router.port, {
    host: 'editor.example.com',
    path: '/api/1.39.1/sync',
  });
  assert.match(syncWs, /101 Switching Protocols/);
  assert.match(syncWs, /X-Upstream: backend/);

  const relayWs = await requestUpgrade(router.port, {
    host: 'editor.example.com',
    path: '/relay',
  });
  assert.match(relayWs, /101 Switching Protocols/);
  assert.match(relayWs, /X-Upstream: relay/);
  assert.match(relayWs, /X-Upgrade-Url: \/relay/);

  const unknownWs = await requestUpgrade(router.port, {
    host: 'editor.example.com',
    path: '/not-a-socket',
  });
  assert.match(unknownWs, /404 Not Found/);

  // Canvas origin: iframe requests get canvas.html + frame-ancestors editor.
  const canvasFrame = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/?projectId=proj_1',
    headers: { 'Sec-Fetch-Dest': 'iframe' },
  });
  assert.equal(canvasFrame.status, 200);
  assert.match(canvasFrame.text, /CANVAS_APP/);
  assert.match(canvasFrame.headers['content-security-policy'], /frame-ancestors https:\/\/editor\.example\.com/);

  // Canvas origin: /p/<shareSlug>/s/<stateId> gets editor/index.html + frame-ancestors 'none',
  // even when stateId contains a dot.
  const playShare = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/p/slug_abc/s/step.1',
  });
  assert.equal(playShare.status, 200);
  assert.match(playShare.text, /EDITOR_APP/);
  assert.match(playShare.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(playShare.headers['referrer-policy'], 'no-referrer');

  // Canvas origin: top-level browser tab visit to bare `/` shows PublicPlayHome rather than blank canvas.
  const topLevelCanvasRoot = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/',
    headers: { 'Sec-Fetch-Dest': 'document' },
  });
  assert.equal(topLevelCanvasRoot.status, 200);
  assert.match(topLevelCanvasRoot.text, /EDITOR_APP/);

  // Canvas origin: serves assets from both canvasRoot and editorRoot, and proxies /api/ds-assets/*.
  const canvasJs = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/assets/canvas-456.js',
  });
  assert.equal(canvasJs.status, 200);
  assert.match(canvasJs.text, /canvas/);

  const editorJsOnCanvas = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/assets/index-123.js',
  });
  assert.equal(editorJsOnCanvas.status, 200);
  assert.match(editorJsOnCanvas.text, /editor/);

  const dsAsset = await requestHttp(router.port, {
    host: 'canvas.example.com',
    path: '/api/ds-assets/ds_1/hash_1/worker.js',
  });
  assert.equal(JSON.parse(dsAsset.text).upstream, 'site');
});

test('startRouter distinguishes port-qualified hosts on a shared hostname', async (t) => {
  const router = await startRouter({
    port: 0,
    address: '127.0.0.1',
    routes: {
      'box.tail.ts.net:8443': (_req, res) => res.writeHead(200).end('editor-port'),
      'box.tail.ts.net:8444': (_req, res) => res.writeHead(200).end('canvas-port'),
    },
  });
  t.after(() => router.close());

  const r1 = await requestHttp(router.port, { host: 'box.tail.ts.net:8443', path: '/' });
  assert.equal(r1.status, 200);
  assert.equal(r1.text, 'editor-port');

  const r2 = await requestHttp(router.port, { host: 'box.tail.ts.net:8444', path: '/' });
  assert.equal(r2.status, 200);
  assert.equal(r2.text, 'canvas-port');

  const bare = await requestHttp(router.port, { host: 'box.tail.ts.net', path: '/' });
  assert.equal(bare.status, 421);
});

test('startRouter routes Fly.io port 443 and 8443 via Host or Fly-Forwarded-Port', async (t) => {
  const router = await startRouter({
    port: 0,
    routes: {
      'acme-statecraft.fly.dev': (_req, res) => res.writeHead(200).end('fly-editor'),
      'acme-statecraft.fly.dev:8443': (_req, res) => res.writeHead(200).end('fly-canvas'),
    },
  });
  t.after(() => router.close());

  const editor443 = await requestHttp(router.port, {
    host: 'acme-statecraft.fly.dev',
    headers: { 'Fly-Forwarded-Port': '443' },
    path: '/',
  });
  assert.equal(editor443.status, 200);
  assert.equal(editor443.text, 'fly-editor');

  const canvasExplicitHost = await requestHttp(router.port, {
    host: 'acme-statecraft.fly.dev:8443',
    headers: { 'Fly-Forwarded-Port': '8443' },
    path: '/',
  });
  assert.equal(canvasExplicitHost.status, 200);
  assert.equal(canvasExplicitHost.text, 'fly-canvas');

  const canvasForwardedPortOnly = await requestHttp(router.port, {
    host: 'acme-statecraft.fly.dev',
    headers: { 'Fly-Forwarded-Port': '8443' },
    path: '/',
  });
  assert.equal(canvasForwardedPortOnly.status, 200);
  assert.equal(canvasForwardedPortOnly.text, 'fly-canvas');

  const unmappedPort = await requestHttp(router.port, {
    host: 'acme-statecraft.fly.dev:9443',
    path: '/',
  });
  assert.equal(unmappedPort.status, 421);
});

test('startRouter names the expected addresses when a request uses another host', async (t) => {
  const router = await startRouter({
    port: 0,
    address: '127.0.0.1',
    routes: { 'editor.acme.com': (_req, res) => res.writeHead(200).end('editor') },
    expectedOrigins: ['https://editor.acme.com', 'https://canvas.acme.com'],
  });
  t.after(() => router.close());

  const wrong = await requestHttp(router.port, { host: '<b>203.0.113.9</b>', path: '/' });
  assert.equal(wrong.status, 421);
  assert.match(wrong.text, /Wrong address for this server/);
  assert.match(wrong.text, /https:\/\/editor\.acme\.com/);
  assert.match(wrong.text, /https:\/\/canvas\.acme\.com/);
  assert.match(wrong.text, /&lt;b&gt;203\.0\.113\.9/);
  assert.doesNotMatch(wrong.text, /<b>203/);
});

test('startRouter reports each part on /healthz?deep=1', async (t) => {
  let workerUp = true;
  const router = await startRouter({
    port: 0,
    address: '127.0.0.1',
    routes: {},
    deepHealth: async () => ({ backend: true, worker: workerUp }),
  });
  t.after(() => router.close());

  const shallow = await requestHttp(router.port, { host: 'any', path: '/healthz' });
  assert.equal(shallow.status, 200);
  assert.equal(shallow.text, 'ok');

  const healthy = await requestHttp(router.port, { host: 'any', path: '/healthz?deep=1' });
  assert.equal(healthy.status, 200);
  assert.deepEqual(JSON.parse(healthy.text), { ok: true, backend: true, worker: true });

  workerUp = false;
  const sick = await requestHttp(router.port, { host: 'any', path: '/healthz?deep=1' });
  assert.equal(sick.status, 503);
  assert.deepEqual(JSON.parse(sick.text), { ok: false, backend: true, worker: false });
});
